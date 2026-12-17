//! Whether Alexis is at pc1, for the Mac (`remote::pc1`): the counterpart of
//! the Mac's `mac_presence`, sent over the peer link (`server`,
//! `{"t":"pc1Presence"}`) at each open, on each change and every
//! `mac_presence::HEARTBEAT`.
//!
//! At pc1 = its session unlocked and its keyboard or mouse used within
//! `IDLE`, the Chrome mirror's own replays of the Mac's input aside
//! (`chrome_mirror::someone_at_pc1`). pc1 is a desktop that never closes:
//! the input stands for the Mac's lid. `IDLE` is long on purpose: a video
//! watched at pc1 leaves its keyboard alone, and pc1 ringing an empty room
//! costs little, the Mac then away too.

use std::sync::OnceLock;
use std::time::Duration;

use tokio::sync::watch;

use crate::popup::log_line;

/// No key nor mouse at pc1 for this long: Alexis is not there.
pub const IDLE: Duration = Duration::from_secs(10 * 60);
/// How often pc1's input and lock are read.
const TICK: Duration = Duration::from_secs(2);

static PRESENT: OnceLock<watch::Sender<bool>> = OnceLock::new();

/// The verdict, kept fresh by a thread of its own, started at the first call
/// (the first peer link: no Mac, no polling).
pub fn watch() -> watch::Receiver<bool> {
    let mut started = false;
    let sender = PRESENT.get_or_init(|| {
        started = true;
        watch::channel(false).0
    });
    if started {
        let _ = std::thread::Builder::new()
            .name("pc1-presence".into())
            .spawn(run);
    }
    sender.subscribe()
}

/// The verdict now: false before any peer link started the watch.
pub fn present_now() -> bool {
    PRESENT.get().is_some_and(|sender| *sender.borrow())
}

fn run() {
    let Some(sender) = PRESENT.get() else {
        return;
    };
    loop {
        let present = crate::chrome_mirror::someone_at_pc1(IDLE);
        if sender.send_if_modified(|was| std::mem::replace(was, present) != present) {
            log_line(if present {
                "[pc1] Alexis at pc1: the Mac's notifications may come here"
            } else {
                "[pc1] nobody at pc1: the Mac rings its own"
            });
        }
        std::thread::sleep(TICK);
    }
}

/// The message the Mac reads (`peer_client::FromPc1::Pc1Presence`).
pub fn message(present: bool) -> String {
    serde_json::json!({ "t": "pc1Presence", "present": present }).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_message_is_the_mac_s_pc1_presence() {
        let sent: serde_json::Value = serde_json::from_str(&message(false)).unwrap();
        assert_eq!(
            sent,
            serde_json::json!({"t": "pc1Presence", "present": false})
        );
    }
}
