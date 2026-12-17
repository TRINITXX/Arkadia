//! Where a Mac session's finishes and questions ring while Alexis is at pc1
//! (Alexis, 17/12/2026: the same both ways), the mirror of `mac`. pc1 tells
//! the Mac over the peer link whether Alexis is at it (`pc1Presence`,
//! `pc1_presence`) at each open, on each change and every 60 s. Away from
//! the Mac (`mac_presence`) and at pc1, a Mac session's finish or question
//! goes to pc1 (`peerNotify`), shown there as its own popup with the Mac's
//! logo (`popup::show_remote_signal`), and pc1 says it took it (`notified`,
//! by the notification's `id`). Only that word silences the Mac: without it
//! within `mac::ACK_WAIT` (a link half dead keeps pc1 present until
//! `mac::PRESENCE_TTL`), the Mac rings as before. In front of the Mac, or
//! nobody at pc1, nothing changes: the Mac rings its own.
//!
//! The iPhone keeps today's rule for a Mac session (`phone`, on the Mac),
//! asked only when pc1 did not take it.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::sync::LazyLock;
use std::time::Instant;

use axum::extract::ws::Message;
use parking_lot::Mutex;
use tokio::sync::mpsc;

use super::mac::{self, Acks, MacNotification, Ring, Sent, Verdict, ACK_WAIT, PRESENCE_TTL};
use crate::popup::log_line;

/// `t` of a Mac session's notification for pc1: `{"t":"peerNotify","note":…}`.
pub const NOTIFY: &str = "peerNotify";
/// `t` of pc1's word that its popup took one: `{"t":"notified","id":N}`.
pub const NOTIFIED: &str = "notified";

/// What the Mac knows of pc1: its link and pc1's last report on it.
#[derive(Default)]
pub struct Pc1 {
    /// The link's session and outbox.
    link: Option<(u64, mpsc::Sender<Message>)>,
    /// pc1's last report on that link, and when it came.
    report: Option<(bool, Instant)>,
}

impl Pc1 {
    /// Link `link` opened: an older link's report goes.
    pub fn open(&mut self, link: u64, out: mpsc::Sender<Message>) {
        self.link = Some((link, out));
        self.report = None;
    }

    /// pc1 says on link `link` whether Alexis is at it. Whether that changes
    /// the verdict (for the log).
    pub fn report(&mut self, link: u64, present: bool, now: Instant) -> bool {
        if !self.is_link(link) {
            return false;
        }
        let before = self.is_present(now);
        self.report = Some((present, now));
        before != self.is_present(now)
    }

    /// Link `link` closed: pc1 counts as gone, unless a newer link opened.
    /// Whether pc1 counted as present until now.
    pub fn close(&mut self, link: u64, now: Instant) -> bool {
        if !self.is_link(link) {
            return false;
        }
        let before = self.is_present(now);
        *self = Self::default();
        before
    }

    fn is_link(&self, link: u64) -> bool {
        self.link.as_ref().is_some_and(|(open, _)| *open == link)
    }

    /// At pc1 by a fresh report of the open link.
    pub fn is_present(&self, now: Instant) -> bool {
        self.link.is_some()
            && self
                .report
                .is_some_and(|(present, at)| present && now.duration_since(at) < PRESENCE_TTL)
    }

    /// Where a notification for pc1 leaves, when Alexis is at it.
    fn outbox(&self, now: Instant) -> Option<mpsc::Sender<Message>> {
        self.is_present(now)
            .then(|| self.link.as_ref().map(|(_, out)| out.clone()))
            .flatten()
    }
}

static PC1: LazyLock<Mutex<Pc1>> = LazyLock::new(Default::default);
static ACKS: LazyLock<Mutex<Acks>> = LazyLock::new(Default::default);

fn log_change(present: bool) {
    log_line(if present {
        "[pc1] present: the Mac's notifications go to pc1 while the Mac is away"
    } else {
        "[pc1] away: the Mac rings its own"
    });
}

/// The peer link to pc1 opened (`peer_client::session`).
pub fn open(link: u64, out: mpsc::Sender<Message>) {
    PC1.lock().open(link, out);
}

/// pc1's report on link `link`.
pub fn report(link: u64, present: bool) {
    if PC1.lock().report(link, present, Instant::now()) {
        log_change(present);
    }
}

/// The peer link `link` closed.
pub fn close(link: u64) {
    if PC1.lock().close(link, Instant::now()) {
        log_change(false);
    }
}

/// pc1's popup took notification `id` (`notified`).
pub fn taken(id: u64) {
    if !ACKS.lock().taken(id) {
        log_line(&format!("[pc1] pc1 took notification {id} too late"));
    }
}

/// Whether a Mac session's finish or question goes to pc1: Alexis away from
/// the Mac and at pc1. In front of the Mac, the Mac tells him itself.
pub fn tells_pc1(mac_present: bool, pc1_present: bool) -> bool {
    !mac_present && pc1_present
}

/// Once pc1 had its say (`taken`: its popup took it): the Mac stays silent
/// and the iPhone quiet only then. Otherwise the Mac rings and today's rule
/// asks the iPhone, as if pc1 were away.
pub fn decide(taken: bool, phone_rings: impl FnOnce() -> bool) -> Verdict {
    let ring = if taken {
        Ring::Pc1
    } else if phone_rings() {
        Ring::Phone
    } else {
        Ring::Nowhere
    };
    Verdict {
        ring,
        silent: taken,
    }
}

/// Tells pc1 of a Mac session's finish or question when Alexis is at pc1
/// and away from the Mac, and decides where else it rings (`decide`).
/// Blocks up to `ACK_WAIT` when it went to pc1: on the signal's own thread
/// (`popup::show_signal`). Otherwise nothing sent, no wait, today's rule.
pub fn tell(note: &MacNotification<'_>, phone_rings: impl FnOnce() -> bool) -> Verdict {
    let mac_present = super::mac_presence::present_now();
    let out = {
        let pc1 = PC1.lock();
        let now = Instant::now();
        if tells_pc1(mac_present, pc1.is_present(now)) {
            pc1.outbox(now)
        } else {
            None
        }
    };
    let taken = out.is_some_and(|out| send(&out, note));
    decide(taken, phone_rings)
}

/// The message pc1 reads (`ClientMsg::PeerNotify`).
fn message(id: u64, note: &MacNotification<'_>) -> String {
    serde_json::json!({ "t": NOTIFY, "note": Sent { id: Some(id), note } }).to_string()
}

/// Sends `note` to pc1 and waits for its word. Whether pc1 took it.
fn send(out: &mpsc::Sender<Message>, note: &MacNotification<'_>) -> bool {
    let (pane, kind) = (note.pane_id, note.kind);
    let (id, rx) = ACKS.lock().expect();
    // Never waits on a full link: the Mac rings instead.
    if let Err(e) = out.try_send(Message::Text(message(id, note).into())) {
        ACKS.lock().forget(id);
        log_line(&format!("[pc1] notification not sent: {e}"));
        return false;
    }
    log_line(&format!("[pc1] {kind} of pane {pane} sent to pc1"));
    let taken = mac::wait_taken(&ACKS, id, &rx, ACK_WAIT);
    if !taken {
        log_line(&format!(
            "[pc1] no word from pc1 on notification {id} in {} s: the Mac rings",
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
    use std::time::Duration;

    fn outbox() -> (mpsc::Sender<Message>, mpsc::Receiver<Message>) {
        mpsc::channel(4)
    }

    #[test]
    fn only_away_from_the_mac_and_at_pc1_goes_to_pc1() {
        assert!(tells_pc1(false, true));
        assert!(!tells_pc1(true, true), "in front of the Mac, the Mac rings");
        assert!(!tells_pc1(false, false), "nobody at pc1");
        assert!(!tells_pc1(true, false));
    }

    #[test]
    fn the_mac_stays_silent_only_for_what_pc1_took() {
        let mut asked = false;
        let verdict = decide(true, || {
            asked = true;
            true
        });
        assert_eq!(
            verdict,
            Verdict {
                ring: Ring::Pc1,
                silent: true
            }
        );
        assert!(!asked, "the iPhone stays quiet");
    }

    #[test]
    fn without_pc1_s_word_the_mac_rings_and_today_s_rule_holds() {
        for (mode, ring) in [
            (Mode::Away, Ring::Phone),
            (Mode::Home, Ring::Nowhere),
            (Mode::Unknown, Ring::Nowhere),
        ] {
            let follow = PhoneFollow::default();
            let verdict = decide(false, || follow.should_notify("p", mode));
            assert_eq!(
                verdict,
                Verdict {
                    ring,
                    silent: false
                },
                "{mode:?}"
            );
        }
    }

    #[test]
    fn pc1_counts_as_gone_without_news_for_150_s() {
        let mut pc1 = Pc1::default();
        let t = Instant::now();
        let (out, _rx) = outbox();
        assert!(!pc1.is_present(t));
        // A report before the link opened is no one's.
        assert!(!pc1.report(1, true, t));
        pc1.open(1, out);
        assert!(!pc1.is_present(t));
        assert!(pc1.report(1, true, t));
        assert!(pc1.is_present(t + Duration::from_secs(149)));
        assert!(pc1.outbox(t).is_some());
        assert!(!pc1.is_present(t + PRESENCE_TTL));
        assert!(pc1.outbox(t + PRESENCE_TTL).is_none());
        // pc1's beat keeps it.
        assert!(!pc1.report(1, true, t + Duration::from_secs(60)));
        assert!(pc1.is_present(t + Duration::from_secs(200)));
        // Nobody at pc1 any more.
        assert!(pc1.report(1, false, t + Duration::from_secs(61)));
        assert!(pc1.outbox(t + Duration::from_secs(61)).is_none());
    }

    #[test]
    fn a_closed_link_takes_pc1_away_but_not_a_newer_one_s() {
        let mut pc1 = Pc1::default();
        let t = Instant::now();
        let (old, _old_rx) = outbox();
        pc1.open(1, old);
        pc1.report(1, true, t);
        assert!(pc1.close(1, t));
        assert!(!pc1.is_present(t));
        // A newer link opened before the old one's end was seen.
        let (new, _new_rx) = outbox();
        pc1.open(2, new);
        assert!(!pc1.is_present(t), "the new link reports afresh");
        pc1.report(2, true, t);
        // The old link's late report and close change nothing.
        assert!(!pc1.report(1, false, t));
        assert!(!pc1.close(1, t));
        assert!(pc1.is_present(t));
    }

    #[test]
    fn the_notification_is_what_pc1_s_popup_reads() {
        let note = MacNotification {
            pane_id: "11111111-1111-4111-8111-111111111111",
            kind: "done",
            self_woken: false,
            round: true,
            project: "Arkadia",
            tab: "Notifs",
        };
        let sent: serde_json::Value = serde_json::from_str(&message(7, &note)).unwrap();
        assert_eq!(
            sent,
            serde_json::json!({
                "t": "peerNotify",
                "note": {
                    "id": 7,
                    "paneId": "11111111-1111-4111-8111-111111111111",
                    "kind": "done",
                    "selfWoken": false,
                    "round": true,
                    "project": "Arkadia",
                    "tab": "Notifs",
                }
            })
        );
    }

    #[test]
    fn a_full_link_rings_the_mac_at_once() {
        let (out, _rx) = mpsc::channel(1);
        out.try_send(Message::Text("busy".into())).unwrap();
        let note = MacNotification {
            pane_id: "p",
            kind: "question",
            self_woken: false,
            round: false,
            project: "",
            tab: "",
        };
        let started = Instant::now();
        assert!(!send(&out, &note));
        assert!(started.elapsed() < ACK_WAIT);
    }
}
