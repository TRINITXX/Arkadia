//! Whether Alexis is in front of the Mac, for pc1 (`remote::mac`): the
//! unified app's port of the Mac shell's `presence.rs`
//! (`mac/src-tauri/src/presence.rs`), sent over the peer link
//! (`peer_client`, `{"t":"presence"}`) on each change, every 60 s and at
//! each (re)connection.
//!
//! Present = the main window open past Touch ID, the lid open and the screen
//! unlocked, read every 2 s (IOKit, CGSession). The shell also heard sleep
//! and wake from NSWorkspace; here a Mac asleep sends nothing, so pc1 cuts
//! its silent socket (`watch_pongs`) and drops its report with it, the
//! staleness rule (`mac::PRESENCE_TTL`) behind. This Mac never sleeps
//! anyway (`SleepDisabled`, `docs/portage-mac.md`).

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::sync::OnceLock;
use std::time::Duration;

use tauri::{AppHandle, Manager};
use tokio::sync::watch;

/// How often lid and lock are read.
const TICK: Duration = Duration::from_secs(2);
/// The state goes to pc1 at least this often, changed or not: pc1 holds a
/// report `mac::PRESENCE_TTL` (150 s).
pub const HEARTBEAT: Duration = Duration::from_secs(60);

/// What decides presence.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Signals {
    /// The main window exists and Touch ID unlocked the app: a popup can
    /// show (`popup::show_if_queued`).
    pub window_open: bool,
    pub lid_open: bool,
    pub unlocked: bool,
}

impl Signals {
    pub fn present(&self) -> bool {
        self.window_open && self.lid_open && self.unlocked
    }
}

static PRESENT: OnceLock<watch::Sender<bool>> = OnceLock::new();

/// The verdict, kept fresh by a thread of its own, started at the first call
/// (the link's start: no link, no polling).
pub fn watch(app: &AppHandle) -> watch::Receiver<bool> {
    let mut started = false;
    let sender = PRESENT.get_or_init(|| {
        started = true;
        watch::channel(false).0
    });
    if started {
        let app = app.clone();
        std::thread::spawn(move || run(&app));
    }
    sender.subscribe()
}

/// The verdict now, for a Mac session's finish (`remote::pc1`): false before
/// the link started the watch, when pc1 hears nothing of the Mac anyway.
pub fn present_now() -> bool {
    PRESENT.get().is_some_and(|sender| *sender.borrow())
}

fn run(app: &AppHandle) {
    let Some(sender) = PRESENT.get() else {
        return;
    };
    loop {
        let present = signals(app).present();
        sender.send_if_modified(|was| std::mem::replace(was, present) != present);
        std::thread::sleep(TICK);
    }
}

fn signals(app: &AppHandle) -> Signals {
    #[cfg(target_os = "macos")]
    let past_touch_id = crate::mac_auth::is_unlocked();
    #[cfg(not(target_os = "macos"))]
    let past_touch_id = true;
    Signals {
        window_open: past_touch_id && app.get_webview_window("main").is_some(),
        lid_open: platform::lid_open(),
        unlocked: platform::unlocked(),
    }
}

/// The message pc1 reads (`ClientMsg::Presence`).
pub fn message(present: bool) -> String {
    serde_json::json!({ "t": "presence", "present": present }).to_string()
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::{c_char, c_void, CStr};

    type CFTypeRef = *const c_void;

    const UTF8: u32 = 0x0800_0100;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(
            alloc: CFTypeRef,
            s: *const c_char,
            encoding: u32,
        ) -> CFTypeRef;
        fn CFDictionaryGetValue(dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
        fn CFGetTypeID(cf: CFTypeRef) -> usize;
        fn CFBooleanGetTypeID() -> usize;
        fn CFBooleanGetValue(boolean: CFTypeRef) -> u8;
        fn CFRelease(cf: CFTypeRef);
    }

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOServiceMatching(name: *const c_char) -> *mut c_void;
        fn IOServiceGetMatchingService(main_port: u32, matching: *mut c_void) -> u32;
        fn IORegistryEntryCreateCFProperty(
            entry: u32,
            key: CFTypeRef,
            allocator: CFTypeRef,
            options: u32,
        ) -> CFTypeRef;
        fn IOObjectRelease(object: u32) -> i32;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGSessionCopyCurrentDictionary() -> CFTypeRef;
    }

    /// A CFString for `s`, released when dropped.
    struct Key(CFTypeRef);

    impl Key {
        fn new(s: &CStr) -> Option<Self> {
            // SAFETY: a valid NUL-terminated UTF-8 string.
            let key = unsafe { CFStringCreateWithCString(std::ptr::null(), s.as_ptr(), UTF8) };
            (!key.is_null()).then_some(Self(key))
        }
    }

    impl Drop for Key {
        fn drop(&mut self) {
            // SAFETY: created (owned) by `new`.
            unsafe { CFRelease(self.0) };
        }
    }

    /// `Some(value)` if `value` is a CFBoolean.
    fn as_bool(value: CFTypeRef) -> Option<bool> {
        // SAFETY: `value` is a valid CF object (callers check null).
        unsafe {
            (CFGetTypeID(value) == CFBooleanGetTypeID()).then(|| CFBooleanGetValue(value) != 0)
        }
    }

    /// IOPMrootDomain's `AppleClamshellState` (true: closed). A Mac without
    /// a lid has none: open.
    pub fn lid_open() -> bool {
        let Some(key) = Key::new(c"AppleClamshellState") else {
            return true;
        };
        // SAFETY: plain IOKit calls; the matching dictionary is consumed by
        // `IOServiceGetMatchingService`, the property is released below.
        unsafe {
            let root =
                IOServiceGetMatchingService(0, IOServiceMatching(c"IOPMrootDomain".as_ptr()));
            if root == 0 {
                return true;
            }
            let value = IORegistryEntryCreateCFProperty(root, key.0, std::ptr::null(), 0);
            IOObjectRelease(root);
            if value.is_null() {
                return true;
            }
            let closed = as_bool(value);
            CFRelease(value);
            !closed.unwrap_or(false)
        }
    }

    /// CGSession's `CGSSessionScreenIsLocked`, present (true) while the
    /// screen is locked. No session to read (not in the GUI session):
    /// counted as locked, so that the iPhone keeps ringing.
    pub fn unlocked() -> bool {
        let Some(key) = Key::new(c"CGSSessionScreenIsLocked") else {
            return false;
        };
        // SAFETY: the dictionary is a copy we own and release; the value
        // inside is borrowed from it, read before the release.
        unsafe {
            let session = CGSessionCopyCurrentDictionary();
            if session.is_null() {
                return false;
            }
            let value = CFDictionaryGetValue(session, key.0);
            let locked = !value.is_null() && as_bool(value).unwrap_or(true);
            CFRelease(session);
            !locked
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    pub fn lid_open() -> bool {
        true
    }

    pub fn unlocked() -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: Signals = Signals {
        window_open: true,
        lid_open: true,
        unlocked: true,
    };

    #[test]
    fn present_needs_every_signal() {
        assert!(ALL.present());
        for away in [
            Signals {
                window_open: false,
                ..ALL
            },
            Signals {
                lid_open: false,
                ..ALL
            },
            Signals {
                unlocked: false,
                ..ALL
            },
        ] {
            assert!(!away.present(), "{away:?}");
        }
    }

    #[test]
    fn the_message_is_pc1_s_presence() {
        let sent: serde_json::Value = serde_json::from_str(&message(true)).unwrap();
        assert_eq!(sent, serde_json::json!({"t": "presence", "present": true}));
    }
}
