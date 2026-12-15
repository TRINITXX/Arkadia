//! Where Claude's finishes and questions ring while the Mac client is used
//! (choices of 13/12, 14/12 and 15/12/2026): the Mac shell tells its page
//! whether Alexis is in front of it (window open, lid open, screen unlocked,
//! awake), and the page tells this PC (`presence` message, client devices
//! only). While the Mac is there, the iPhone stays quiet and the Mac page
//! shows the notification. Otherwise today's rule holds: the Livebox and the
//! panes driven from the iPhone decide (`phone`, `presence`).
//!
//! The shell repeats its state every 60 s: without news for `PRESENCE_TTL`,
//! or once the client socket closes, the Mac counts as gone. So does a page
//! that does not hear `NOTIFICATION_EVENT` (still loading, opened elsewhere,
//! its view torn down): presence comes from the shell, the listen from the
//! view. A lost Mac must never silence the iPhone.

use std::sync::LazyLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::popup::log_line;

/// How long a presence report holds: two and a half of the shell's beats.
pub const PRESENCE_TTL: Duration = Duration::from_secs(150);

/// The event the Mac page hears (`client::EVENTS`).
pub const NOTIFICATION_EVENT: &str = "mac-notification";

/// The last presence report, which client socket sent it, and which socket's
/// page hears `NOTIFICATION_EVENT`.
#[derive(Default)]
pub struct MacPresence {
    report: Option<Report>,
    listener: Option<u64>,
}

struct Report {
    client: u64,
    present: bool,
    at: Instant,
}

impl MacPresence {
    /// The page of `client` says whether Alexis is in front of the Mac.
    /// Whether that changes the verdict (for the log).
    pub fn report(&mut self, client: u64, present: bool, now: Instant) -> bool {
        let before = self.is_present(now);
        self.report = Some(Report {
            client,
            present,
            at: now,
        });
        before != self.is_present(now)
    }

    /// The page of `client` starts or stops hearing `NOTIFICATION_EVENT`.
    /// Whether that changes the verdict (for the log).
    pub fn listening(&mut self, client: u64, on: bool, now: Instant) -> bool {
        let before = self.is_present(now);
        if on {
            self.listener = Some(client);
        } else if self.listener == Some(client) {
            self.listener = None;
        }
        before != self.is_present(now)
    }

    /// The socket of `client` closed. A newer session's report stays.
    /// Whether the Mac counted as present until now.
    pub fn left(&mut self, client: u64, now: Instant) -> bool {
        let before = self.is_present(now);
        if self.report.as_ref().is_some_and(|r| r.client == client) {
            self.report = None;
        }
        if self.listener == Some(client) {
            self.listener = None;
        }
        before && !self.is_present(now)
    }

    /// In front of the Mac, and its page hears the notification.
    pub fn is_present(&self, now: Instant) -> bool {
        self.report.as_ref().is_some_and(|r| {
            r.present && self.listener == Some(r.client) && now.duration_since(r.at) < PRESENCE_TTL
        })
    }
}

static MAC: LazyLock<Mutex<MacPresence>> = LazyLock::new(Default::default);

/// A new verdict, logged; each account's Claude in Chrome pairing follows
/// it (`chrome_pairing`, lot 9). A report that only expires
/// (`PRESENCE_TTL`) is caught at the account's next Chrome request.
fn log_verdict(present: bool) {
    log_line(if present {
        "[mac] present: notifications go to the Mac"
    } else {
        "[mac] away: today's rule rings the iPhone"
    });
    crate::chrome_pairing::presence_changed();
}

/// A presence report from the client page of socket `client`.
pub fn report(client: u64, present: bool) {
    let mut mac = MAC.lock();
    let now = Instant::now();
    if mac.report(client, present, now) {
        log_verdict(mac.is_present(now));
    }
}

/// The client page of socket `client` starts or stops hearing
/// `NOTIFICATION_EVENT`.
pub fn listening(client: u64, on: bool) {
    let mut mac = MAC.lock();
    let now = Instant::now();
    if mac.listening(client, on, now) {
        log_verdict(mac.is_present(now));
    }
}

/// The client socket `client` closed.
pub fn left(client: u64) {
    if MAC.lock().left(client, Instant::now()) {
        log_line("[mac] client closed: today's rule rings the iPhone");
        crate::chrome_pairing::presence_changed();
    }
}

/// Whether Alexis is in front of the Mac now.
pub fn is_present() -> bool {
    MAC.lock().is_present(Instant::now())
}

/// Where a pane's finish or question rings, besides the PC's own chime.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Ring {
    /// The Mac page shows it; the iPhone stays quiet.
    Mac,
    /// Today's rule chose the iPhone (`phone::notify`).
    Phone,
    Nowhere,
}

/// The Mac first: in front of it, Alexis needs no iPhone ringing.
/// `phone_rings` is today's rule (`PhoneFollow::should_notify`), only asked
/// when the Mac is away.
pub fn route(mac_present: bool, phone_rings: impl FnOnce() -> bool) -> Ring {
    if mac_present {
        Ring::Mac
    } else if phone_rings() {
        Ring::Phone
    } else {
        Ring::Nowhere
    }
}

/// What the Mac page gets: it writes the notification as pc1's compact
/// toast does (`formatNotifLines`) and keeps its Dock badge.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MacNotification<'a> {
    pane_id: &'a str,
    /// "done" | "question".
    kind: &'a str,
    /// A turn Claude restarted on its own: the page rings it once per pane.
    self_woken: bool,
    project: &'a str,
    tab: &'a str,
}

/// Hands Claude's `kind` in `pane` to the Mac page.
pub fn notify(app: &AppHandle, pane: &str, kind: &str, self_woken: bool, project: &str, tab: &str) {
    let payload = MacNotification {
        pane_id: pane,
        kind,
        self_woken,
        project,
        tab,
    };
    match app.emit(NOTIFICATION_EVENT, payload) {
        Ok(()) => log_line(&format!(
            "[mac] {kind} of pane {pane} emitted for the Mac page"
        )),
        Err(e) => log_line(&format!("[mac] notification not sent: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::phone::PhoneFollow;
    use crate::remote::presence::Mode;

    fn route_for(mac_present: bool, mode: Mode) -> Ring {
        let follow = PhoneFollow::default();
        route(mac_present, || follow.should_notify("p", mode))
    }

    #[test]
    fn in_front_of_the_mac_the_mac_rings_and_the_iphone_never() {
        assert_eq!(route_for(true, Mode::Home), Ring::Mac);
        assert_eq!(route_for(true, Mode::Away), Ring::Mac);
        assert_eq!(route_for(true, Mode::Unknown), Ring::Mac);
    }

    #[test]
    fn mac_away_today_s_rule_holds() {
        // Away from home every tab rings the iPhone; at home none does.
        assert_eq!(route_for(false, Mode::Away), Ring::Phone);
        assert_eq!(route_for(false, Mode::Home), Ring::Nowhere);
        // The box can't tell: only a tab driven from the iPhone rings it.
        assert_eq!(route_for(false, Mode::Unknown), Ring::Nowhere);
        let follow = PhoneFollow::default();
        follow.phone_input("p");
        assert_eq!(
            route(false, || follow.should_notify("p", Mode::Unknown)),
            Ring::Phone
        );
    }

    #[test]
    fn a_present_mac_never_asks_today_s_rule() {
        // `should_notify` counts a ring: asking it would spend one.
        let mut asked = false;
        route(true, || {
            asked = true;
            true
        });
        assert!(!asked);
    }

    #[test]
    fn the_mac_counts_as_gone_without_news_for_150_s() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        assert!(!mac.is_present(t));
        assert!(!mac.listening(1, true, t));
        assert!(mac.report(1, true, t));
        assert!(mac.is_present(t + Duration::from_secs(149)));
        assert!(!mac.is_present(t + PRESENCE_TTL));
        // The shell's beat keeps it.
        assert!(!mac.report(1, true, t + Duration::from_secs(60)));
        assert!(mac.is_present(t + Duration::from_secs(200)));
    }

    #[test]
    fn lid_closed_or_screen_locked_is_away() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        mac.listening(1, true, t);
        mac.report(1, true, t);
        assert!(mac.report(1, false, t + Duration::from_secs(1)));
        assert!(!mac.is_present(t + Duration::from_secs(1)));
    }

    #[test]
    fn a_closed_socket_takes_the_mac_away_but_not_a_newer_one_s() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        mac.listening(1, true, t);
        mac.report(1, true, t);
        assert!(mac.left(1, t));
        assert!(!mac.is_present(t));
        // A newer page listened and reported before the old socket closed.
        mac.listening(2, true, t);
        mac.report(2, true, t);
        assert!(!mac.left(1, t));
        assert!(mac.is_present(t));
    }

    #[test]
    fn a_page_that_does_not_hear_the_notification_leaves_the_iphone_ringing() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        // The shell says present before the view listens (first load).
        assert!(!mac.report(1, true, t));
        assert!(!mac.is_present(t));
        assert_eq!(route(mac.is_present(t), || true), Ring::Phone);
        // The view mounts.
        assert!(mac.listening(1, true, t));
        assert_eq!(route(mac.is_present(t), || true), Ring::Mac);
        // Torn down (render error, opened elsewhere): back to today's rule.
        assert!(mac.listening(1, false, t));
        assert_eq!(route(mac.is_present(t), || true), Ring::Phone);
        // Listening again does not revive a report gone stale.
        assert!(!mac.listening(1, true, t + PRESENCE_TTL));
        assert!(!mac.is_present(t + PRESENCE_TTL));
    }

    #[test]
    fn only_the_reporting_page_s_listen_counts() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        mac.listening(1, true, t);
        mac.report(2, true, t);
        assert!(!mac.is_present(t));
        // An old socket's unlisten leaves the newer page's listen alone.
        mac.listening(2, true, t);
        assert!(!mac.listening(1, false, t));
        assert!(mac.is_present(t));
    }
}
