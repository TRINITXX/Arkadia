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
//! keeps its own report, and any one present is enough to tell the Mac.
//!
//! The shell repeats its state every 60 s: without news for `PRESENCE_TTL`,
//! or once the client socket closes, the Mac counts as gone. So does a page
//! that does not hear `NOTIFICATION_EVENT` (still loading, opened elsewhere,
//! its view torn down): presence comes from the shell, the listen from the
//! view. A lost Mac must never silence the iPhone.

use std::collections::HashMap;
use std::sync::{mpsc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::popup::log_line;

/// How long a presence report holds: two and a half of the shell's beats.
pub const PRESENCE_TTL: Duration = Duration::from_secs(150);

/// How long the PC waits for the unified Mac to say its popup took a
/// notification (`peerNotified`) before ringing itself.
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
    report: Option<(bool, Instant)>,
    /// Its page hears `NOTIFICATION_EVENT`.
    listening: bool,
    /// The unified app's peer link, which says it took each notification.
    peer: bool,
    /// The peer link hears `chrome_pairing::LINK_SETUP_EVENT`: it sets
    /// Claude's Chrome of the Mac up for pc1 (an older unified app never
    /// does, and pairing stays off it).
    chrome: bool,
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

/// Who, in front of the Mac, keeps Claude's Chrome there for pc1
/// (`chrome_pairing`): the thin client page, or the unified app's peer link
/// once it hears `chrome_pairing::LINK_SETUP_EVENT`.
#[derive(Debug, Default, PartialEq, Eq, Clone, Copy)]
pub struct ForChrome {
    pub thin: bool,
    pub link: bool,
}

impl ForChrome {
    pub fn any(self) -> bool {
        self.thin || self.link
    }
}

impl Socket {
    fn is_present(&self, now: Instant) -> bool {
        self.listening
            && self
                .report
                .is_some_and(|(present, at)| present && now.duration_since(at) < PRESENCE_TTL)
    }
}

impl MacPresence {
    /// The page of `client` says whether Alexis is in front of the Mac.
    /// Whether that changes the verdict (for the log).
    pub fn report(&mut self, client: u64, present: bool, now: Instant) -> bool {
        let before = self.is_present(now);
        self.sockets.entry(client).or_default().report = Some((present, now));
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

    /// The peer link `client` starts or stops hearing
    /// `chrome_pairing::LINK_SETUP_EVENT`. A thin client's socket never
    /// counts for it.
    pub fn chrome(&mut self, client: u64, on: bool) {
        if let Some(socket) = self.sockets.get_mut(&client).filter(|s| s.peer) {
            socket.chrome = on;
        }
    }

    /// In front of the Mac by one live socket's fresh report, whose page
    /// hears the notification.
    pub fn is_present(&self, now: Instant) -> bool {
        self.present(now).any()
    }

    /// `is_present`, told apart by the kind of socket.
    pub fn present(&self, now: Instant) -> Present {
        let mut present = Present::default();
        for socket in self.sockets.values().filter(|s| s.is_present(now)) {
            if socket.peer {
                present.peer = true;
            } else {
                present.thin = true;
            }
        }
        present
    }

    /// `present`, for Claude in Chrome's pairing (`ForChrome`).
    pub fn for_chrome(&self, now: Instant) -> ForChrome {
        let mut present = ForChrome::default();
        for socket in self.sockets.values().filter(|s| s.is_present(now)) {
            if !socket.peer {
                present.thin = true;
            } else if socket.chrome {
                present.link = true;
            }
        }
        present
    }
}

static MAC: LazyLock<Mutex<MacPresence>> = LazyLock::new(Default::default);

/// Applies `change` to socket `client` (`peer`: the peer link's), and logs
/// a new verdict. Each account's Claude in Chrome pairing follows
/// `chrome_present` (`chrome_pairing`, lot 9). A report that only expires
/// (`PRESENCE_TTL`) is caught at the account's next Chrome request.
fn update(client: u64, peer: bool, change: impl FnOnce(&mut MacPresence, Instant)) {
    let mut mac = MAC.lock();
    let now = Instant::now();
    let (before, chrome_before) = (mac.present(now), mac.for_chrome(now));
    if peer {
        mac.link(client);
    }
    change(&mut mac, now);
    let (after, chrome_after) = (mac.present(now), mac.for_chrome(now));
    drop(mac);
    if before.any() != after.any() {
        log_line(if after.any() {
            "[mac] present: notifications go to the Mac"
        } else {
            "[mac] away: today's rule rings the iPhone"
        });
    }
    if chrome_before.any() != chrome_after.any() {
        crate::chrome_pairing::presence_changed();
    }
}

/// A presence report from the page of socket `client` (`peer`: the peer
/// link).
pub fn report(client: u64, peer: bool, present: bool) {
    update(client, peer, |mac, now| {
        mac.report(client, present, now);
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

/// The peer link `client` starts or stops hearing
/// `chrome_pairing::LINK_SETUP_EVENT`.
pub fn chrome_listening(client: u64, on: bool) {
    update(client, true, |mac, _| mac.chrome(client, on));
}

/// Whether Alexis is in front of the Mac, for Claude in Chrome pairing
/// (`chrome_pairing`): by the thin client's word, or the unified app's
/// peer link that keeps Claude's Chrome there (`ForChrome`).
pub fn chrome_present() -> ForChrome {
    MAC.lock().for_chrome(Instant::now())
}

/// Where a pane's finish or question rings besides the PC.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Ring {
    /// The Mac tells Alexis; the iPhone stays quiet.
    Mac,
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
/// (`peerNotified`). The thin client page ignores it.
#[derive(Serialize, Clone)]
struct Sent<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<u64>,
    #[serde(flatten)]
    note: &'a MacNotification<'a>,
}

/// The notifications sent to the peer link whose word the PC waits for.
#[derive(Default)]
struct Acks {
    last: u64,
    waiting: HashMap<u64, mpsc::SyncSender<()>>,
}

impl Acks {
    /// A new notification's id, and where its word arrives.
    fn expect(&mut self) -> (u64, mpsc::Receiver<()>) {
        self.last += 1;
        let (tx, rx) = mpsc::sync_channel(1);
        self.waiting.insert(self.last, tx);
        (self.last, rx)
    }

    /// The Mac took `id`. False when nobody waits for it any more (late).
    fn taken(&mut self, id: u64) -> bool {
        self.waiting
            .remove(&id)
            .is_some_and(|tx| tx.try_send(()).is_ok())
    }
}

static ACKS: LazyLock<Mutex<Acks>> = LazyLock::new(Default::default);

/// Waits up to `wait` for the word on `id`, then forgets it either way.
fn wait_taken(acks: &Mutex<Acks>, id: u64, rx: &mpsc::Receiver<()>, wait: Duration) -> bool {
    let taken = rx.recv_timeout(wait).is_ok();
    acks.lock().waiting.remove(&id);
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

/// Tells the Mac of Claude's finish or question, when Alexis is in front of
/// it, and decides where else it rings (`decide`). Blocks up to `ACK_WAIT`
/// while the peer link is present: on the signal's own thread
/// (`popup::show_signal`). No Mac present: nothing sent, no wait, today's
/// rule.
pub fn tell(
    app: &AppHandle,
    note: &MacNotification<'_>,
    phone_rings: impl FnOnce() -> bool,
) -> Verdict {
    let present = MAC.lock().present(Instant::now());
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
            ACKS.lock().waiting.remove(&id);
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
    fn the_thin_client_and_the_peer_link_each_keep_their_report() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        let (thin, link) = (1, 2);
        mac.link(link);
        mac.listening(thin, true, t);
        mac.listening(link, true, t);
        assert!(mac.report(thin, true, t));
        // The link saying away leaves the thin client's present.
        assert!(!mac.report(link, false, t));
        assert!(mac.is_present(t));
        assert_eq!(
            mac.present(t),
            Present {
                thin: true,
                peer: false
            }
        );
        assert!(!mac.report(link, true, t + Duration::from_secs(100)));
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
        mac.report(2, true, t);
        assert!(!mac.is_present(t));
        // An old socket's unlisten leaves the newer page's listen alone.
        mac.listening(2, true, t);
        assert!(!mac.listening(1, false, t));
        assert!(mac.is_present(t));
    }

    #[test]
    fn pairing_follows_the_peer_link_once_it_keeps_the_mac_s_chrome() {
        let mut mac = MacPresence::default();
        let t = Instant::now();
        let (thin, link) = (1, 2);
        mac.link(link);
        mac.listening(link, true, t);
        mac.report(link, true, t);
        // An older unified app: present for notifications, not for Chrome.
        assert!(mac.is_present(t));
        assert_eq!(mac.for_chrome(t), ForChrome::default());
        mac.chrome(link, true);
        assert_eq!(
            mac.for_chrome(t),
            ForChrome {
                thin: false,
                link: true
            }
        );
        // Away at the Mac: neither.
        mac.report(link, false, t);
        assert!(!mac.for_chrome(t).any());
        mac.report(link, true, t);
        // Gone stale, or closed: away.
        assert!(!mac.for_chrome(t + PRESENCE_TTL).any());
        mac.chrome(link, false);
        assert!(!mac.for_chrome(t).any());
        mac.chrome(link, true);
        mac.left(link, t);
        assert!(!mac.for_chrome(t).any());
        // The thin client counts as before; its socket never takes the
        // link's flag.
        mac.listening(thin, true, t);
        mac.report(thin, true, t);
        mac.chrome(thin, true);
        assert_eq!(
            mac.for_chrome(t),
            ForChrome {
                thin: true,
                link: false
            }
        );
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
