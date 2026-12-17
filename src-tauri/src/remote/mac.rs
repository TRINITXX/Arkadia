//! Where Claude's finishes and questions ring while the Mac client is used
//! (choices of 13/12, 14/12 and 15/12/2026): the Mac shell tells its page
//! whether Alexis is in front of it (window open, lid open, screen unlocked,
//! awake), and the page tells this PC (`presence` message, client devices
//! only). While the Mac is there, the iPhone stays quiet and the Mac page
//! shows the notification, the PC ringing as before. Otherwise today's rule
//! holds: the Livebox and the panes driven from the iPhone decide (`phone`,
//! `presence`).
//!
//! The unified app of the Mac says the same over its peer link
//! (`peer_client`, `presence` and the listen of `NOTIFICATION_EVENT`), shows
//! the notification as its own popup and says it took it (`peerNotified`,
//! by the notification's `id`). Only that word silences the PC: without it
//! within `ACK_WAIT` (a link half dead keeps counting present until
//! `PRESENCE_TTL`), the PC rings and today's rule asks the iPhone, as if the
//! Mac were away (`decide`). Both apps may be open at once: each socket
//! keeps its own report, and any one that takes it is enough to tell the
//! Mac (`MacPresence::takes`).
//!
//! The shell repeats its state every 60 s: without news for `PRESENCE_TTL`,
//! or once the client socket closes, the Mac counts as gone. So does a page
//! that does not hear `NOTIFICATION_EVENT` (still loading, opened elsewhere,
//! its view torn down): presence comes from the shell, the listen from the
//! view. A lost Mac must never silence the iPhone.
//!
//! Since 17/12, the unified Mac also says since when its keyboard, mouse or
//! trackpad is idle (`idle`): with Alexis at both machines, the one touched
//! last rings (`touch::who_rings`, pc1's own idle from `pc1_presence`), so
//! the Mac open beside pc1 no longer takes pc1's notifications while he
//! types on pc1. The thin client, which does not say it, takes them as
//! before.

use std::collections::HashMap;
use std::sync::{mpsc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use super::touch::{self, Rings, Seen};
use crate::popup::log_line;

/// How long a presence report holds: two and a half of the shell's beats.
/// The Mac holds pc1's (`remote::pc1`) as long.
pub const PRESENCE_TTL: Duration = Duration::from_secs(150);

/// How long the PC waits for the unified Mac to say its popup took a
/// notification (`peerNotified`) before ringing itself; the Mac waits as
/// long for pc1's word on its own (`remote::pc1`, `notified`).
pub const ACK_WAIT: Duration = Duration::from_secs(3);

/// The event the Mac page hears (`client::EVENTS`).
pub const NOTIFICATION_EVENT: &str = "mac-notification";

/// What each live Mac socket said: the thin client page's (`client.html`)
/// and the unified app's peer link (`peer_client`) live side by side, each
/// with its own report and listen. A closed socket takes its own with it.
#[derive(Default)]
pub struct MacPresence {
    sockets: HashMap<u64, Socket>,
}

#[derive(Default)]
struct Socket {
    /// The last report, and when it came.
    report: Option<(Seen, Instant)>,
    /// Its page hears `NOTIFICATION_EVENT`.
    listening: bool,
    /// The unified app's peer link, which says it took each notification.
    peer: bool,
}

/// Who, in front of the Mac, hears the PC's notifications now.
#[derive(Debug, Default, PartialEq, Eq, Clone, Copy)]
pub struct Present {
    /// The thin client page (`client.html`, the `mac/` app): it never says
    /// it took one.
    pub thin: bool,
    /// The unified app's peer link: it acknowledges each one.
    pub peer: bool,
}

impl Present {
    pub fn any(self) -> bool {
        self.thin || self.peer
    }
}

impl Socket {
    /// Its fresh report, aged to `now`, when its page hears the
    /// notification.
    fn seen(&self, now: Instant) -> Option<Seen> {
        if !self.listening {
            return None;
        }
        let (seen, at) = self.report?;
        let elapsed = now.duration_since(at);
        (elapsed < PRESENCE_TTL).then(|| seen.aged(elapsed))
    }

    fn is_present(&self, now: Instant) -> bool {
        self.seen(now).is_some_and(|seen| seen.present)
    }
}

impl MacPresence {
    /// The page of `client` says whether Alexis is in front of the Mac.
    /// Whether that changes the verdict (for the log).
    pub fn report(&mut self, client: u64, seen: Seen, now: Instant) -> bool {
        let before = self.is_present(now);
        self.sockets.entry(client).or_default().report = Some((seen, now));
        before != self.is_present(now)
    }

    /// The page of `client` starts or stops hearing `NOTIFICATION_EVENT`.
    /// Whether that changes the verdict (for the log).
    pub fn listening(&mut self, client: u64, on: bool, now: Instant) -> bool {
        let before = self.is_present(now);
        if on {
            self.sockets.entry(client).or_default().listening = true;
        } else if let Some(socket) = self.sockets.get_mut(&client) {
            socket.listening = false;
        }
        before != self.is_present(now)
    }

    /// The socket of `client` closed: its report and listen go, the other
    /// sockets' stay. Whether the Mac counted as present until now.
    pub fn left(&mut self, client: u64, now: Instant) -> bool {
        let before = self.is_present(now);
        self.sockets.remove(&client);
        before && !self.is_present(now)
    }

    /// Socket `client` is the unified app's peer link.
    pub fn link(&mut self, client: u64) {
        self.sockets.entry(client).or_default().peer = true;
    }

    /// In front of the Mac by one live socket's fresh report, whose page
    /// hears the notification.
    pub fn is_present(&self, now: Instant) -> bool {
        self.present(now).any()
    }

    /// `is_present`, told apart by the kind of socket.
    pub fn present(&self, now: Instant) -> Present {
        self.sockets_where(|s| s.is_present(now))
    }

    /// The sockets a pc1 session's finish or question rings on, pc1 being
    /// `pc1` (`touch::who_rings`): present, and touched last when Alexis is
    /// at pc1 too.
    /// The thin client says no idle and would take it anyway: while the
    /// unified app reports, both being the same Mac, the thin page follows
    /// its verdict, or the unified app would hear the event and ring beside
    /// pc1 (its popup shows any `NOTIFICATION_EVENT`).
    pub fn takes(&self, pc1: Seen, now: Instant) -> Present {
        let mut takes =
            self.sockets_where(|s| touch::who_rings(pc1, s.seen(now), true) == Rings::There);
        let unified_reports = self
            .sockets
            .values()
            .any(|s| s.peer && s.seen(now).is_some_and(|seen| seen.present));
        if unified_reports && !takes.peer {
            takes.thin = false;
        }
        takes
    }

    fn sockets_where(&self, keep: impl Fn(&Socket) -> bool) -> Present {
        let mut present = Present::default();
        for socket in self.sockets.values().filter(|s| keep(s)) {
            if socket.peer {
                present.peer = true;
            } else {
                present.thin = true;
            }
        }
        present
    }
}

static MAC: LazyLock<Mutex<MacPresence>> = LazyLock::new(Default::default);

/// Whether Alexis is in front of the Mac now, by any socket (read only):
/// pc1's Chrome is filmed for the Mac only then (`chrome_mirror`).
#[cfg_attr(not(windows), allow(dead_code))] // `chrome_mirror` is Windows only.
pub fn present_now() -> bool {
    MAC.lock().present(Instant::now()).any()
}

/// Applies `change` to socket `client` (`peer`: the peer link's), and logs
/// a new verdict.
fn update(client: u64, peer: bool, change: impl FnOnce(&mut MacPresence, Instant)) {
    let mut mac = MAC.lock();
    let now = Instant::now();
    let before = mac.present(now);
    if peer {
        mac.link(client);
    }
    change(&mut mac, now);
    let after = mac.present(now);
    drop(mac);
    if before.any() != after.any() {
        log_line(if after.any() {
            "[mac] present: notifications go to the Mac"
        } else {
            "[mac] away: today's rule rings the iPhone"
        });
    }
}

/// A presence report from the page of socket `client` (`peer`: the peer
/// link).
pub fn report(client: u64, peer: bool, seen: Seen) {
    update(client, peer, |mac, now| {
        mac.report(client, seen, now);
    });
}

/// The page of socket `client` (`peer`: the peer link) starts or stops
/// hearing `NOTIFICATION_EVENT`.
pub fn listening(client: u64, peer: bool, on: bool) {
    update(client, peer, |mac, now| {
        mac.listening(client, on, now);
    });
}

/// The client socket `client` closed.
pub fn left(client: u64) {
    update(client, false, |mac, now| {
        mac.left(client, now);
    });
}

/// Where a pane's finish or question rings besides the machine it runs on.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Ring {
    /// The Mac tells Alexis; the iPhone stays quiet.
    Mac,
    /// A Mac session's: pc1 told Alexis (`remote::pc1`); the iPhone stays
    /// quiet.
    Pc1,
    /// Today's rule chose the iPhone (`phone::notify`).
    Phone,
    Nowhere,
}

/// Where a finish or question rings besides the PC, and whether the PC
/// stays silent.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub struct Verdict {
    pub ring: Ring,
    pub silent: bool,
}

/// Once the Mac had its say (`present` when it was told, `taken`: the peer
/// link said its popup took it). The PC stays silent only for what the
/// unified Mac took; without its word, the PC rings and the iPhone's rule
/// holds, as if the Mac were away. The thin client never answers: as before
/// the peer link, it quiets the iPhone, never the PC.
pub fn decide(present: Present, taken: bool, phone_rings: impl FnOnce() -> bool) -> Verdict {
    let taken = present.peer && taken;
    Verdict {
        ring: route(taken || present.thin, phone_rings),
        silent: taken,
    }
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

/// What the Mac gets: the thin client page writes the notification as pc1's
/// compact toast does (`formatNotifLines`) and keeps its Dock badge; the
/// unified app shows it as its own popup (`popup::show_remote_signal`).
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MacNotification<'a> {
    pub pane_id: &'a str,
    /// "done" | "question".
    pub kind: &'a str,
    /// A turn Claude restarted on its own: the Mac rings it once per pane.
    pub self_woken: bool,
    /// A chat's ❓ round: a question that arms the once-per-pane rule as an
    /// end does (`popup::told_kind`).
    pub round: bool,
    pub project: &'a str,
    pub tab: &'a str,
}

/// The notification as sent: `id`, when the peer link is to say it took it
/// (`peerNotified`). The thin client page ignores it. The Mac sends pc1 its
/// own the same way (`remote::pc1`).
#[derive(Serialize, Clone)]
pub(super) struct Sent<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<u64>,
    #[serde(flatten)]
    pub note: &'a MacNotification<'a>,
}

/// The notifications sent to the other machine whose word this one waits
/// for (pc1's here, the Mac's in `remote::pc1`).
#[derive(Default)]
pub(super) struct Acks {
    last: u64,
    waiting: HashMap<u64, mpsc::SyncSender<()>>,
}

impl Acks {
    /// A new notification's id, and where its word arrives.
    pub(super) fn expect(&mut self) -> (u64, mpsc::Receiver<()>) {
        self.last += 1;
        let (tx, rx) = mpsc::sync_channel(1);
        self.waiting.insert(self.last, tx);
        (self.last, rx)
    }

    /// The other machine took `id`. False when nobody waits for it any more
    /// (late).
    pub(super) fn taken(&mut self, id: u64) -> bool {
        self.waiting
            .remove(&id)
            .is_some_and(|tx| tx.try_send(()).is_ok())
    }

    /// `id` never left: nobody waits for its word.
    pub(super) fn forget(&mut self, id: u64) {
        self.waiting.remove(&id);
    }
}

static ACKS: LazyLock<Mutex<Acks>> = LazyLock::new(Default::default);

/// Waits up to `wait` for the word on `id`, then forgets it either way.
pub(super) fn wait_taken(
    acks: &Mutex<Acks>,
    id: u64,
    rx: &mpsc::Receiver<()>,
    wait: Duration,
) -> bool {
    let taken = rx.recv_timeout(wait).is_ok();
    acks.lock().forget(id);
    // A word that landed between the timeout and the removal still counts.
    taken || rx.try_recv().is_ok()
}

/// The peer link says the Mac's popup took notification `id`
/// (`peerNotified`).
pub fn taken(id: u64) {
    if !ACKS.lock().taken(id) {
        log_line(&format!("[mac] the Mac took notification {id} too late"));
    }
}

/// Tells the Mac of Claude's finish or question, when it rings there
/// (`MacPresence::takes`: Alexis in front of it, and away from pc1 or
/// touching the Mac last), and decides where else it rings (`decide`).
/// Blocks up to `ACK_WAIT` while the peer link takes it: on the signal's
/// own thread (`popup::show_signal`). Otherwise nothing sent, no wait,
/// today's rule.
pub fn tell(
    app: &AppHandle,
    note: &MacNotification<'_>,
    phone_rings: impl FnOnce() -> bool,
) -> Verdict {
    let pc1 = super::pc1_presence::now();
    let present = MAC.lock().takes(pc1, Instant::now());
    let taken = present.any() && emit(app, note, present.peer);
    decide(present, taken, phone_rings)
}

/// Emits `note` for the Mac; with `ack`, waits for the peer link's word.
/// Whether the unified Mac took it.
fn emit(app: &AppHandle, note: &MacNotification<'_>, ack: bool) -> bool {
    let (pane, kind) = (note.pane_id, note.kind);
    let expected = ack.then(|| ACKS.lock().expect());
    let sent = Sent {
        id: expected.as_ref().map(|(id, _)| *id),
        note,
    };
    if let Err(e) = app.emit(NOTIFICATION_EVENT, sent) {
        log_line(&format!("[mac] notification not sent: {e}"));
        if let Some((id, _)) = expected {
            ACKS.lock().forget(id);
        }
        return false;
    }
    log_line(&format!("[mac] {kind} of pane {pane} emitted for the Mac"));
    let Some((id, rx)) = expected else {
        return false;
    };
    let taken = wait_taken(&ACKS, id, &rx, ACK_WAIT);
    if !taken {
        log_line(&format!(
            "[mac] no word from the Mac on notification {id} in {} s: the PC rings",
            ACK_WAIT.as_secs()
        ));
    }
    taken
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::phone::PhoneFollow;
    use crate::remote::presence::Mode;

    /// A report as the thin client (or an older Mac) says it: no idle.
    const ON: Seen = Seen {
        present: true,
        idle: None,
    };
    const OFF: Seen = Seen {
        present: false,
        idle: None,
    };

    /// Touched `secs` ago, present.
    fn idle(secs: u64) -> Seen {
        Seen::from_message(true, Some(secs))
    }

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
        assert!(mac.report(1, ON, t));
        assert!(mac.is_present(t + Duration::from_secs(149)));
        assert!(!mac.is_present(t + PRESENCE_TTL));
        // The shell's beat keeps it.
        assert!(!mac.report(1, ON, t + Duration::from_secs(60)));
        assert!(mac.is_present(t + Duration::from_secs(200)));
    }

    #[test]
    fn lid_closed_or_screen_locked_is_away() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        mac.listening(1, true, t);
        mac.report(1, ON, t);
        assert!(mac.report(1, OFF, t + Duration::from_secs(1)));
        assert!(!mac.is_present(t + Duration::from_secs(1)));
    }

    #[test]
    fn a_closed_socket_takes_the_mac_away_but_not_a_newer_one_s() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        mac.listening(1, true, t);
        mac.report(1, ON, t);
        assert!(mac.left(1, t));
        assert!(!mac.is_present(t));
        // A newer page listened and reported before the old socket closed.
        mac.listening(2, true, t);
        mac.report(2, ON, t);
        assert!(!mac.left(1, t));
        assert!(mac.is_present(t));
    }

    #[test]
    fn a_page_that_does_not_hear_the_notification_leaves_the_iphone_ringing() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        // The shell says present before the view listens (first load).
        assert!(!mac.report(1, ON, t));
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
    fn the_thin_client_and_the_peer_link_each_keep_their_report() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        let (thin, link) = (1, 2);
        mac.link(link);
        mac.listening(thin, true, t);
        mac.listening(link, true, t);
        assert!(mac.report(thin, ON, t));
        // The link saying away leaves the thin client's present.
        assert!(!mac.report(link, OFF, t));
        assert!(mac.is_present(t));
        assert_eq!(
            mac.present(t),
            Present {
                thin: true,
                peer: false
            }
        );
        assert!(!mac.report(link, ON, t + Duration::from_secs(100)));
        assert_eq!(
            mac.present(t + Duration::from_secs(100)),
            Present {
                thin: true,
                peer: true
            }
        );
        // The thin client closes: the link's report stays.
        assert!(!mac.left(thin, t + Duration::from_secs(100)));
        assert!(mac.is_present(t + Duration::from_secs(100)));
        assert!(!mac.present(t + Duration::from_secs(100)).thin);
        // Each report goes stale on its own.
        assert!(!mac.is_present(t + Duration::from_secs(100) + PRESENCE_TTL));
        // The link closes too: away, and nothing of it remains.
        assert!(mac.left(link, t + Duration::from_secs(101)));
        assert!(mac.sockets.is_empty());
        assert_eq!(
            route(mac.is_present(t + Duration::from_secs(101)), || true),
            Ring::Phone
        );
    }

    #[test]
    fn only_the_reporting_page_s_listen_counts() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        mac.listening(1, true, t);
        mac.report(2, ON, t);
        assert!(!mac.is_present(t));
        // An old socket's unlisten leaves the newer page's listen alone.
        mac.listening(2, true, t);
        assert!(!mac.listening(1, false, t));
        assert!(mac.is_present(t));
    }

    const PEER: Present = Present {
        thin: false,
        peer: true,
    };
    const THIN: Present = Present {
        thin: true,
        peer: false,
    };

    #[test]
    fn the_pc_stays_silent_only_for_what_the_unified_mac_took() {
        let mut asked = false;
        let verdict = decide(PEER, true, || {
            asked = true;
            true
        });
        assert_eq!(
            verdict,
            Verdict {
                ring: Ring::Mac,
                silent: true
            }
        );
        assert!(!asked, "the iPhone stays quiet");
    }

    #[test]
    fn without_the_mac_s_word_the_pc_rings_and_today_s_rule_holds() {
        // A link half dead, or a popup that refused it: as if away.
        for (mode, ring) in [
            (Mode::Away, Ring::Phone),
            (Mode::Home, Ring::Nowhere),
            (Mode::Unknown, Ring::Nowhere),
        ] {
            let follow = PhoneFollow::default();
            let verdict = decide(PEER, false, || follow.should_notify("p", mode));
            assert_eq!(
                verdict,
                Verdict {
                    ring,
                    silent: false
                },
                "{mode:?}"
            );
            assert_eq!(
                verdict.ring,
                route_for(false, mode),
                "the Mac absent, {mode:?}"
            );
        }
    }

    #[test]
    fn the_thin_client_quiets_the_iphone_never_the_pc() {
        let mut asked = false;
        let mut phone = || {
            asked = true;
            true
        };
        let verdict = decide(THIN, false, &mut phone);
        assert_eq!(
            verdict,
            Verdict {
                ring: Ring::Mac,
                silent: false
            }
        );
        // Only the peer link's word counts.
        assert!(!decide(THIN, true, &mut phone).silent);
        assert!(!asked);
        // Both apps open, the unified one silent: the thin page has it.
        let both = Present {
            thin: true,
            peer: true,
        };
        assert_eq!(
            decide(both, false, || true),
            Verdict {
                ring: Ring::Mac,
                silent: false
            }
        );
    }

    #[test]
    fn no_mac_no_change() {
        for mode in [Mode::Away, Mode::Home, Mode::Unknown] {
            let follow = PhoneFollow::default();
            let verdict = decide(Present::default(), true, || follow.should_notify("p", mode));
            assert_eq!(verdict.ring, route_for(false, mode));
            assert!(!verdict.silent);
        }
    }

    #[test]
    fn the_mac_takes_pc1_s_notes_only_when_touched_last() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        let link = 2;
        mac.link(link);
        mac.listening(link, true, t);
        mac.report(link, idle(180), t);
        // The Mac open beside pc1, Alexis typing on pc1: pc1 keeps it.
        assert_eq!(mac.takes(idle(2), t), Present::default());
        // Still present for pc1's Chrome mirror.
        assert!(mac.is_present(t));
        // He typed on the Mac since (the Mac told it at once).
        mac.report(link, idle(1), t + Duration::from_secs(5));
        let later = t + Duration::from_secs(5);
        assert_eq!(mac.takes(idle(7), later), PEER);
        // Nobody at pc1 (locked, or 10 min untouched): the Mac takes it.
        assert_eq!(mac.takes(OFF, later), PEER);
        // The Mac untouched for 10 min (its report aged): pc1 keeps it.
        mac.report(link, idle(599), later);
        assert_eq!(
            mac.takes(OFF, later + Duration::from_secs(1)),
            Present::default()
        );
    }

    #[test]
    fn beside_the_unified_app_the_thin_client_follows_its_verdict() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        let (thin, link) = (1, 2);
        mac.link(link);
        for socket in [thin, link] {
            mac.listening(socket, true, t);
        }
        mac.report(thin, ON, t);
        mac.report(link, idle(180), t);
        // Alexis types on pc1: neither page hears it, pc1 rings alone.
        assert_eq!(mac.takes(idle(2), t), Present::default());
        // He touches the Mac: both take it.
        mac.report(link, idle(0), t);
        assert_eq!(
            mac.takes(idle(2), t),
            Present {
                thin: true,
                peer: true
            }
        );
        // The unified app away (window closed): the thin page as before.
        mac.report(link, OFF, t);
        assert_eq!(mac.takes(idle(2), t), THIN);
    }

    #[test]
    fn the_thin_client_takes_them_as_before() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        mac.listening(1, true, t);
        mac.report(1, ON, t);
        // No idle said: present is enough, Alexis at pc1 or not.
        assert_eq!(mac.takes(idle(0), t), THIN);
        assert_eq!(mac.takes(OFF, t), THIN);
    }

    #[test]
    fn the_pc_waits_for_the_mac_s_word_then_forgets_it() {
        let acks = std::sync::Arc::new(Mutex::new(Acks::default()));
        // The word arrives from the socket's task.
        let (id, rx) = acks.lock().expect();
        let link = acks.clone();
        let answer = std::thread::spawn(move || link.lock().taken(id));
        assert!(wait_taken(&acks, id, &rx, Duration::from_secs(5)));
        assert!(answer.join().unwrap());
        // No word: the wait ends, and a late one finds nobody.
        let (late, rx) = acks.lock().expect();
        assert_ne!(late, id);
        assert!(!wait_taken(&acks, late, &rx, Duration::from_millis(20)));
        assert!(!acks.lock().taken(late));
        // An id never sent is ignored.
        assert!(!acks.lock().taken(999));
        assert!(acks.lock().waiting.is_empty());
    }
}
