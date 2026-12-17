//! Whether Alexis is at pc1, for the Mac (`remote::pc1`) and for pc1's own
//! choice of where its sessions ring (`remote::mac`): the counterpart of
//! the Mac's `mac_presence`, sent over the peer link (`server`,
//! `{"t":"pc1Presence"}`) at each open, on each change (a fresh touch
//! included, `touch::worth_telling`) and every `mac_presence::HEARTBEAT`.
//!
//! At pc1 = its session unlocked and its keyboard or mouse used within
//! `touch::IDLE`, the Chrome mirror's own replays of the Mac's input aside
//! (`chrome_mirror::pc1_idle`): they come from Alexis at the Mac. pc1 is a
//! desktop that never closes: the input stands for the Mac's lid. The
//! message's `idle` says since when, for the one-touched-last rule
//! (`touch::who_rings`).

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tokio::sync::watch;

use super::touch::{self, Seen, IDLE};
use crate::popup::log_line;

/// How often pc1's input and lock are read.
const TICK: Duration = Duration::from_secs(2);

static PRESENT: OnceLock<watch::Sender<Seen>> = OnceLock::new();

/// pc1 as it stands, kept fresh by a thread of its own (each tick, the
/// receivers woken only by `touch::worth_telling`), started at the first
/// call (the first peer link: no Mac, no polling).
pub fn watch() -> watch::Receiver<Seen> {
    let mut started = false;
    let sender = PRESENT.get_or_init(|| {
        started = true;
        watch::channel(Seen::default()).0
    });
    if started {
        let _ = std::thread::Builder::new()
            .name("pc1-presence".into())
            .spawn(run);
    }
    sender.subscribe()
}

/// pc1 now (as of the last tick): away before any peer link started the
/// watch.
pub fn now() -> Seen {
    PRESENT
        .get()
        .map(|sender| *sender.borrow())
        .unwrap_or_default()
}

/// Whether Alexis is at pc1 now (`now`).
pub fn present_now() -> bool {
    now().counts()
}

/// pc1 from its idle time (`chrome_mirror::pc1_idle`): `present` keeps its
/// meaning for an older Mac, which reads it alone.
fn seen(idle: Option<Duration>) -> Seen {
    Seen {
        present: idle.is_some_and(|idle| idle < IDLE),
        idle,
    }
}

fn run() {
    let Some(sender) = PRESENT.get() else {
        return;
    };
    let mut told = (*sender.borrow(), Instant::now());
    loop {
        let now = seen(crate::chrome_mirror::pc1_idle());
        let at = Instant::now();
        let tell = touch::worth_telling(told.0, at.duration_since(told.1), now);
        // Stored every tick (the beat reads it fresh), woken only to tell.
        sender.send_if_modified(|was| {
            *was = now;
            tell
        });
        if tell {
            if told.0.counts() != now.counts() {
                log_line(if now.counts() {
                    "[pc1] Alexis at pc1: notifications may ring here"
                } else {
                    "[pc1] nobody at pc1: the Mac rings its own"
                });
            }
            told = (now, at);
        }
        std::thread::sleep(TICK);
    }
}

/// The message the Mac reads (`peer_client::FromPc1::Pc1Presence`): `idle`
/// in whole seconds, absent when unknown.
pub fn message(seen: Seen) -> String {
    let mut msg = serde_json::json!({ "t": "pc1Presence", "present": seen.present });
    if let Some(idle) = seen.idle_secs() {
        msg["idle"] = idle.into();
    }
    msg.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_message_is_the_mac_s_pc1_presence() {
        let sent: serde_json::Value = serde_json::from_str(&message(seen(None))).unwrap();
        assert_eq!(
            sent,
            serde_json::json!({"t": "pc1Presence", "present": false})
        );
        let typing = seen(Some(Duration::from_millis(4_900)));
        let sent: serde_json::Value = serde_json::from_str(&message(typing)).unwrap();
        assert_eq!(
            sent,
            serde_json::json!({"t": "pc1Presence", "present": true, "idle": 4})
        );
    }

    #[test]
    fn pc1_is_present_while_touched_within_ten_minutes() {
        assert!(seen(Some(Duration::from_secs(599))).counts());
        let idle = seen(Some(IDLE));
        assert!(!idle.present, "an older Mac reads `present` alone");
        assert_eq!(idle.idle_secs(), Some(600));
        // Locked, unread, or a replay of the Mac's input last.
        assert!(!seen(None).present);
    }
}
