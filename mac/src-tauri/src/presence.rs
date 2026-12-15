//! Tells pc1's page whether Alexis is at the Mac, so that pc1 knows which of
//! the Mac and the iPhone notifies (`docs/portage-mac.md`, lot 8).
//!
//! Present = the window open, the lid open, the screen unlocked and the Mac
//! awake. The page gets `arkadia-mac-state` on every change, every 60 s, and
//! when it loads. Lid and lock are read every 2 s (IOKit, CGSession); sleep
//! and wake come from NSWorkspace at once. Lock and unlock (distributed
//! notifications) make the loop read again at once, but AppKit holds them
//! back while the app is not in front: then the 2 s read does it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::notify::is_pc1;
use crate::MAIN;

/// How often lid and lock are read.
const TICK: Duration = Duration::from_secs(2);
/// The state goes to the page at least this often, changed or not.
const HEARTBEAT: Duration = Duration::from_secs(60);
/// After a page load, the state goes again this much later: the page may
/// listen only once its scripts have run.
const AFTER_LOAD: Duration = Duration::from_secs(2);

/// False between NSWorkspace's will-sleep and did-wake.
static AWAKE: AtomicBool = AtomicBool::new(true);
/// Wakes the loop up early.
static WAKE: OnceLock<Sender<Wake>> = OnceLock::new();

enum Wake {
    /// Something changed: read again now.
    Changed,
    /// pc1's page loaded: it gets the state now and once more soon after.
    PageLoaded,
}

/// What decides presence.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Signals {
    pub window_open: bool,
    pub lid_open: bool,
    pub unlocked: bool,
    pub awake: bool,
}

impl Signals {
    pub fn present(&self) -> bool {
        self.window_open && self.lid_open && self.unlocked && self.awake
    }
}

/// When the state is due to the page.
#[derive(Debug, Default)]
pub struct Beat {
    /// The last state sent, and when.
    last: Option<(bool, Instant)>,
    /// A send asked for later, after a page load.
    again_at: Option<Instant>,
}

impl Beat {
    /// A new page: send now, and once more after `AFTER_LOAD`.
    pub fn reset(&mut self, now: Instant) {
        self.last = None;
        self.again_at = Some(now + AFTER_LOAD);
    }

    /// Whether `present` is due now; if so, it counts as sent.
    pub fn due(&mut self, present: bool, now: Instant) -> bool {
        let again = self.again_at.is_some_and(|at| now >= at);
        let due = again
            || match self.last {
                None => true,
                Some((sent, at)) => sent != present || now.duration_since(at) >= HEARTBEAT,
            };
        if due {
            self.last = Some((present, now));
            if again {
                self.again_at = None;
            }
        }
        due
    }
}

/// The script that gives the page the state.
pub fn state_script(present: bool) -> String {
    format!(
        "window.dispatchEvent(new CustomEvent(\"arkadia-mac-state\", {{ detail: {{ present: {present} }} }}))"
    )
}

/// Watches sleep, wake, lock and unlock, and starts the loop. Call once, in
/// `setup` (on the main thread).
pub fn start(app: &AppHandle) {
    let (tx, rx) = mpsc::channel();
    if WAKE.set(tx).is_err() {
        return;
    }
    platform::observe();
    let app = app.clone();
    std::thread::spawn(move || run(&app, &rx));
}

/// pc1's page has loaded in the main window.
pub fn page_loaded() {
    wake(Wake::PageLoaded);
}

fn wake(what: Wake) {
    if let Some(tx) = WAKE.get() {
        let _ = tx.send(what);
    }
}

fn set_awake(awake: bool) {
    AWAKE.store(awake, Ordering::SeqCst);
    wake(Wake::Changed);
}

fn run(app: &AppHandle, rx: &mpsc::Receiver<Wake>) {
    let mut beat = Beat::default();
    loop {
        match rx.recv_timeout(TICK) {
            Ok(Wake::PageLoaded) => beat.reset(Instant::now()),
            Ok(Wake::Changed) | Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        let window = app.get_webview_window(MAIN);
        let signals = Signals {
            window_open: window.is_some(),
            lid_open: platform::lid_open(),
            unlocked: platform::unlocked(),
            awake: AWAKE.load(Ordering::SeqCst),
        };
        let present = signals.present();
        // Counted as sent even when no pc1 page gets it: a pc1 page that
        // loads later resets `beat` (`page_loaded`).
        if !beat.due(present, Instant::now()) {
            continue;
        }
        let Some(window) = window else { continue };
        // The start page, or a page elsewhere, is not told.
        if !window.url().is_ok_and(|url| is_pc1(&url)) {
            continue;
        }
        if let Err(e) = window.eval(state_script(present)) {
            eprintln!("[arkadia-mac] presence: {e}");
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::{c_char, c_void, CStr};
    use std::ptr::NonNull;

    use block2::RcBlock;
    use objc2_app_kit::{
        NSWorkspace, NSWorkspaceDidWakeNotification, NSWorkspaceWillSleepNotification,
    };
    use objc2_foundation::{NSDistributedNotificationCenter, NSNotification, NSString};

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

    /// Sleep and wake from NSWorkspace; lock and unlock (distributed
    /// notifications) make the loop read the session again at once.
    pub fn observe() {
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        let sleep = RcBlock::new(|_: NonNull<NSNotification>| super::set_awake(false));
        let woke = RcBlock::new(|_: NonNull<NSNotification>| super::set_awake(true));
        let changed = RcBlock::new(|_: NonNull<NSNotification>| super::wake(super::Wake::Changed));
        let distributed = NSDistributedNotificationCenter::defaultCenter();
        // SAFETY: the blocks only touch an atomic and a channel (`Send`),
        // whatever thread they run on. The observers stay registered for the
        // app's life: their tokens are leaked on purpose.
        unsafe {
            for (name, block) in [
                (NSWorkspaceWillSleepNotification, &sleep),
                (NSWorkspaceDidWakeNotification, &woke),
            ] {
                std::mem::forget(center.addObserverForName_object_queue_usingBlock(
                    Some(name),
                    None,
                    None,
                    block,
                ));
            }
            for name in ["com.apple.screenIsLocked", "com.apple.screenIsUnlocked"] {
                std::mem::forget(distributed.addObserverForName_object_queue_usingBlock(
                    Some(&NSString::from_str(name)),
                    None,
                    None,
                    &changed,
                ));
            }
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

    pub fn observe() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: Signals = Signals {
        window_open: true,
        lid_open: true,
        unlocked: true,
        awake: true,
    };

    #[test]
    fn present_needs_every_signal() {
        assert!(ALL.present());
        assert!(!Signals {
            window_open: false,
            ..ALL
        }
        .present());
        assert!(!Signals {
            lid_open: false,
            ..ALL
        }
        .present());
        assert!(!Signals {
            unlocked: false,
            ..ALL
        }
        .present());
        assert!(!Signals {
            awake: false,
            ..ALL
        }
        .present());
    }

    #[test]
    fn sent_on_change_and_every_minute() {
        let t0 = Instant::now();
        let mut beat = Beat::default();
        assert!(beat.due(true, t0), "the first state goes at once");
        assert!(!beat.due(true, t0 + TICK));
        assert!(beat.due(false, t0 + TICK), "a change goes at once");
        assert!(!beat.due(false, t0 + TICK + HEARTBEAT - TICK));
        assert!(beat.due(false, t0 + TICK + HEARTBEAT), "the heartbeat");
    }

    #[test]
    fn sent_twice_after_a_page_load() {
        let t0 = Instant::now();
        let mut beat = Beat::default();
        assert!(beat.due(true, t0));
        beat.reset(t0 + TICK);
        assert!(beat.due(true, t0 + TICK), "the new page gets it at once");
        assert!(!beat.due(true, t0 + TICK + Duration::from_millis(500)));
        assert!(beat.due(true, t0 + TICK + AFTER_LOAD), "and once more");
        assert!(!beat.due(true, t0 + 2 * TICK + AFTER_LOAD));
    }

    #[test]
    fn state_script_dispatches_the_event() {
        assert_eq!(
            state_script(false),
            r#"window.dispatchEvent(new CustomEvent("arkadia-mac-state", { detail: { present: false } }))"#
        );
    }
}
