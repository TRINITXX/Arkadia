//! The popup's macOS side (docs/portage-mac.md, lot 4b): which app is in
//! front, a fullscreen app, the chime, and a popup built and shown without
//! activating Arkadia nor taking the keyboard. Windows does the same in `popup.rs` with Win32. The rules are
//! plain functions, tested on both systems; the AppKit and CoreGraphics
//! calls live in `platform`, compiled on macOS only (as in `mac/src-tauri`).
//!
//! The chime is the Windows one (`NOTIFY_SOUND`), copied by hand into
//! Arkadia's data folder as `chime.wav`: a Windows system sound has no place
//! in this public repo. Without it, the sound the Mac's own hook plays.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::path::{Path, PathBuf};

/// A rect in points, in CoreGraphics' global space (origin at the top-left
/// of the main display): x, y, width, height.
pub(super) type Rect = (f64, f64, f64, f64);

/// One on-screen window, as CoreGraphics lists them, front to back.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct ScreenWindow {
    pub pid: i32,
    /// 0 for app windows. The menu bar, the Dock and floating windows
    /// (Arkadia's popups, a video's picture-in-picture) sit higher.
    pub layer: i64,
    pub bounds: Rect,
    pub alpha: f64,
}

/// File name of the chime in Arkadia's data folder.
const CHIME_FILE: &str = "chime.wav";
/// The sound of the Mac's own hook (`notify-done-mac.mjs`), when the Windows
/// one was not copied over.
const FALLBACK_CHIME: &str = "/System/Library/Sounds/Glass.aiff";

/// The front-most app window: layer 0, visible, with an area. Floating
/// windows are skipped, like the topmost overlays Windows walks past
/// (`main_is_effective_foreground`).
pub(super) fn front_app_window(windows: &[ScreenWindow]) -> Option<&ScreenWindow> {
    windows
        .iter()
        .find(|w| w.layer == 0 && w.alpha > 0.0 && w.bounds.2 > 1.0 && w.bounds.3 > 1.0)
}

/// Arkadia's own window is the front-most app window, a popup or a PiP
/// above it or not.
pub(super) fn own_window_in_front(windows: &[ScreenWindow], own: i32) -> bool {
    front_app_window(windows).is_some_and(|w| w.pid == own)
}

/// Another app is the active one (`front`: its pid, unknown without one).
pub(super) fn other_app_frontmost(front: Option<i32>, own: i32) -> bool {
    front.is_some_and(|pid| pid != own)
}

/// Another app's front-most window covers a whole display: a fullscreen
/// Space, a borderless game. A zoomed window stops at the menu bar.
pub(super) fn fullscreen_in_front(windows: &[ScreenWindow], own: i32, displays: &[Rect]) -> bool {
    front_app_window(windows)
        .is_some_and(|w| w.pid != own && displays.iter().any(|d| covers(w.bounds, *d)))
}

/// `outer` covers `inner`, give or take a point.
fn covers(outer: Rect, inner: Rect) -> bool {
    const SLACK: f64 = 1.0;
    outer.0 <= inner.0 + SLACK
        && outer.1 <= inner.1 + SLACK
        && outer.0 + outer.2 >= inner.0 + inner.2 - SLACK
        && outer.1 + outer.3 >= inner.1 + inner.3 - SLACK
}

/// The chime to play: the Windows sound copied into `data` if there, else
/// the Mac hook's.
pub(super) fn chime_file(data: &Path, exists: impl Fn(&Path) -> bool) -> PathBuf {
    let copied = data.join(CHIME_FILE);
    if exists(&copied) {
        copied
    } else {
        PathBuf::from(FALLBACK_CHIME)
    }
}

/// The cursor in points, for `monitor_from_point` (tao compares it with
/// `CGDisplayBounds`), from Tauri's physical cursor position, which tao
/// scales by the main display's factor.
pub(super) fn cursor_points((x, y): (f64, f64), main_scale: f64) -> (f64, f64) {
    let scale = if main_scale > 0.0 { main_scale } else { 1.0 };
    (x / scale, y / scale)
}

/// A placement in points (`cascade_position`): the work area from the target
/// display's pixels (`monitor_scale`), the window's size from its own
/// display's (`window_scale`), and a scale of 1 for `cascade_xy`.
pub(super) fn in_points(
    area: (i32, i32, i32, i32),
    monitor_scale: f64,
    (w, h): (i32, i32),
    window_scale: f64,
) -> ((i32, i32, i32, i32), f64, (i32, i32)) {
    let pts = |v: i32, scale: f64| {
        let scale = if scale > 0.0 { scale } else { 1.0 };
        (f64::from(v) / scale).round() as i32
    };
    (
        (
            pts(area.0, monitor_scale),
            pts(area.1, monitor_scale),
            pts(area.2, monitor_scale),
            pts(area.3, monitor_scale),
        ),
        1.0,
        (pts(w, window_scale), pts(h, window_scale)),
    )
}

#[cfg(target_os = "macos")]
pub(super) mod platform {
    use std::cell::Cell;
    use std::ffi::c_void;
    use std::path::Path;
    use std::sync::OnceLock;

    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::{sel, MainThreadMarker};
    use objc2_app_kit::{NSWindow, NSWorkspace};
    use tauri::{AppHandle, WebviewWindow};

    use super::{Rect, ScreenWindow};

    type CFTypeRef = *const c_void;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }

    impl CGRect {
        fn rect(self) -> Rect {
            (
                self.origin.x,
                self.origin.y,
                self.size.width,
                self.size.height,
            )
        }
    }

    const ON_SCREEN_ONLY: u32 = 1 << 0;
    const EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
    const NUMBER_SINT64: isize = 4;
    const NUMBER_FLOAT64: isize = 6;
    const MAX_DISPLAYS: u32 = 16;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        static kCGWindowLayer: CFTypeRef;
        static kCGWindowBounds: CFTypeRef;
        static kCGWindowOwnerPID: CFTypeRef;
        static kCGWindowAlpha: CFTypeRef;
        fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFTypeRef;
        fn CGRectMakeWithDictionaryRepresentation(dict: CFTypeRef, rect: *mut CGRect) -> bool;
        fn CGGetActiveDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
        fn CGDisplayBounds(display: u32) -> CGRect;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFArrayGetCount(array: CFTypeRef) -> isize;
        fn CFArrayGetValueAtIndex(array: CFTypeRef, index: isize) -> CFTypeRef;
        fn CFDictionaryGetValue(dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
        fn CFNumberGetValue(number: CFTypeRef, kind: isize, out: *mut c_void) -> u8;
        fn CFRelease(cf: CFTypeRef);
    }

    /// The active app's pid and name. NSWorkspace answers from any thread;
    /// the pool drains what it autoreleases, the notify watcher's thread
    /// living all session without one.
    pub fn frontmost() -> Option<(i32, String)> {
        objc2::rc::autoreleasepool(|_| {
            let app = NSWorkspace::sharedWorkspace().frontmostApplication()?;
            let name = app
                .localizedName()
                .map(|n| n.to_string())
                .unwrap_or_default();
            Some((app.processIdentifier(), name))
        })
    }

    /// A number of a window's dictionary, `None` if absent.
    ///
    /// SAFETY: `dict` is a valid CFDictionary, `key` a valid CFString.
    unsafe fn number(dict: CFTypeRef, key: CFTypeRef, kind: isize) -> Option<f64> {
        let value = CFDictionaryGetValue(dict, key);
        if value.is_null() {
            return None;
        }
        if kind == NUMBER_SINT64 {
            let mut out: i64 = 0;
            (CFNumberGetValue(value, kind, &mut out as *mut i64 as *mut c_void) != 0)
                .then_some(out as f64)
        } else {
            let mut out: f64 = 0.0;
            (CFNumberGetValue(value, kind, &mut out as *mut f64 as *mut c_void) != 0).then_some(out)
        }
    }

    /// The on-screen windows, front to back. Layer, bounds and owner need no
    /// screen-recording permission (only window names do).
    pub fn screen_windows() -> Vec<ScreenWindow> {
        let mut windows = Vec::new();
        // SAFETY: CoreGraphics returns an owned CFArray of CFDictionaries (or
        // null), released below; values are read through typed getters.
        unsafe {
            let list = CGWindowListCopyWindowInfo(ON_SCREEN_ONLY | EXCLUDE_DESKTOP_ELEMENTS, 0);
            if list.is_null() {
                return windows;
            }
            for i in 0..CFArrayGetCount(list) {
                let dict = CFArrayGetValueAtIndex(list, i);
                if dict.is_null() {
                    continue;
                }
                let bounds_dict = CFDictionaryGetValue(dict, kCGWindowBounds);
                let mut bounds = CGRect::default();
                if bounds_dict.is_null()
                    || !CGRectMakeWithDictionaryRepresentation(bounds_dict, &mut bounds)
                {
                    continue;
                }
                let (Some(pid), Some(layer)) = (
                    number(dict, kCGWindowOwnerPID, NUMBER_SINT64),
                    number(dict, kCGWindowLayer, NUMBER_SINT64),
                ) else {
                    continue;
                };
                windows.push(ScreenWindow {
                    pid: pid as i32,
                    layer: layer as i64,
                    bounds: bounds.rect(),
                    alpha: number(dict, kCGWindowAlpha, NUMBER_FLOAT64).unwrap_or(1.0),
                });
            }
            CFRelease(list);
        }
        windows
    }

    /// Every active display's bounds, in points.
    pub fn displays() -> Vec<Rect> {
        let mut ids = [0u32; MAX_DISPLAYS as usize];
        let mut count = 0u32;
        // SAFETY: CoreGraphics fills at most `MAX_DISPLAYS` ids and the count.
        let err = unsafe { CGGetActiveDisplayList(MAX_DISPLAYS, ids.as_mut_ptr(), &mut count) };
        if err != 0 {
            return Vec::new();
        }
        ids[..count.min(MAX_DISPLAYS) as usize]
            .iter()
            // SAFETY: a display id CoreGraphics just listed.
            .map(|id| unsafe { CGDisplayBounds(*id) }.rect())
            .collect()
    }

    /// Shows `win` at the front of its level without making it the key
    /// window nor activating Arkadia: the app in front keeps the keyboard,
    /// and `main` stays the window that gets it back (its focus dismisses
    /// the popups). `show()` would make the popup key. Main thread only.
    pub fn order_front(win: &WebviewWindow) -> bool {
        let Ok(ptr) = win.ns_window() else {
            return false;
        };
        if ptr.is_null() {
            return false;
        }
        // SAFETY: Tauri's NSWindow for `win`, alive while `win` is; the
        // caller runs on the main thread (`show_if_queued`).
        let ns_window = unsafe { &*(ptr as *const NSWindow) };
        ns_window.orderFrontRegardless();
        true
    }

    thread_local! {
        /// Set on the main thread while a notification window is built:
        /// `NSApplication`'s activate methods then do nothing.
        static MUTED: Cell<bool> = const { Cell::new(false) };
    }

    /// `NSApplication`'s own `activate` and `activateIgnoringOtherApps:`,
    /// called whenever activation is not muted.
    static ORIGINALS: OnceLock<(Option<Imp>, Option<Imp>)> = OnceLock::new();

    extern "C-unwind" fn activate(this: *mut AnyObject, cmd: Sel) {
        if MUTED.with(Cell::get) {
            super::super::log_line("notification window built: Arkadia's activation skipped");
            return;
        }
        if let Some(Some(original)) = ORIGINALS.get().map(|o| o.0) {
            // SAFETY: `activate`'s own implementation, same signature.
            let original: extern "C-unwind" fn(*mut AnyObject, Sel) =
                unsafe { std::mem::transmute(original) };
            original(this, cmd);
        }
    }

    extern "C-unwind" fn activate_ignoring(this: *mut AnyObject, cmd: Sel, flag: Bool) {
        if MUTED.with(Cell::get) {
            super::super::log_line("notification window built: Arkadia's activation skipped");
            return;
        }
        if let Some(Some(original)) = ORIGINALS.get().map(|o| o.1) {
            // SAFETY: `activateIgnoringOtherApps:`'s own implementation,
            // same signature.
            let original: extern "C-unwind" fn(*mut AnyObject, Sel, Bool) =
                unsafe { std::mem::transmute(original) };
            original(this, cmd, flag);
        }
    }

    /// Routes `NSApplication`'s activate methods through `activate` and
    /// `activate_ignoring`, once. Unmuted they call the originals: Arkadia
    /// activates as before everywhere else (launch, `set_focus`).
    fn install_mute() {
        ORIGINALS.get_or_init(|| {
            let Some(class) = AnyClass::get(c"NSApplication") else {
                return (None, None);
            };
            let swap = |sel: Sel, imp: Imp| {
                // SAFETY: `imp` has the method's signature (receiver,
                // selector, and `activateIgnoringOtherApps:`'s BOOL) and
                // calls the original unless muted.
                class
                    .instance_method(sel)
                    .map(|m| unsafe { m.set_implementation(imp) })
            };
            // SAFETY: plain function pointers with the signatures above,
            // only called through the Objective-C runtime.
            let (plain, ignoring) = unsafe {
                (
                    std::mem::transmute::<extern "C-unwind" fn(*mut AnyObject, Sel), Imp>(activate),
                    std::mem::transmute::<extern "C-unwind" fn(*mut AnyObject, Sel, Bool), Imp>(
                        activate_ignoring,
                    ),
                )
            };
            // `activate` exists from macOS 14 on, the other before.
            (
                swap(sel!(activate), plain),
                swap(sel!(activateIgnoringOtherApps:), ignoring),
            )
        });
    }

    /// Runs `build` (a notification window's) on the main thread with
    /// Arkadia's activation muted. wry activates the app each time it puts
    /// a webview in a window (`NSApplication::activate`, wry 0.54
    /// `wkwebview/mod.rs`), whatever `focused(false)` says: with Finder in
    /// front, Arkadia came forward, and `main`'s focus dismissed the popup
    /// being built (15/12/2026). On the main thread, tauri creates the
    /// window before `build()` returns, inside the muted span; from another
    /// thread it would only post the creation. Waits for it from any other
    /// thread (`show_signal`'s, the toast's prebuild).
    pub fn without_activation<T: Send + 'static>(
        app: &AppHandle,
        build: impl FnOnce() -> tauri::Result<T> + Send + 'static,
    ) -> tauri::Result<T> {
        fn muted<T>(build: impl FnOnce() -> T) -> T {
            /// Unmutes even if `build` panics.
            struct Unmute;
            impl Drop for Unmute {
                fn drop(&mut self) {
                    MUTED.with(|m| m.set(false));
                }
            }
            install_mute();
            MUTED.with(|m| m.set(true));
            let _unmute = Unmute;
            build()
        }
        if MainThreadMarker::new().is_some() {
            return muted(build);
        }
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(muted(build));
        })?;
        // Dropped unrun (the app quitting): no window.
        rx.recv()
            .unwrap_or(Err(tauri::Error::FailedToReceiveMessage))
    }

    /// Plays `path` and returns once it ends, like `SND_SYNC` on Windows.
    pub fn play(path: &Path) {
        match std::process::Command::new("/usr/bin/afplay")
            .arg(path)
            .status()
        {
            Ok(status) if status.success() => {}
            Ok(status) => super::super::log_line(&format!(
                "chime {} not played: afplay {status}",
                path.display()
            )),
            Err(e) => super::super::log_line(&format!("chime not played: {e}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWN: i32 = 100;
    const SCREEN: Rect = (0.0, 0.0, 1512.0, 982.0);

    fn window(pid: i32, layer: i64, bounds: Rect) -> ScreenWindow {
        ScreenWindow {
            pid,
            layer,
            bounds,
            alpha: 1.0,
        }
    }

    /// Arkadia's popups float above its window: still Arkadia in front, as
    /// Windows walks past its topmost overlays.
    #[test]
    fn floating_windows_do_not_hide_the_app_in_front() {
        let popup = window(OWN, 3, (1000.0, 600.0, 470.0, 380.0));
        let menu_bar = window(7, 24, (0.0, 0.0, 1512.0, 33.0));
        let main = window(OWN, 0, (0.0, 33.0, 1512.0, 900.0));
        let other = window(200, 0, (100.0, 100.0, 800.0, 600.0));
        assert!(own_window_in_front(&[menu_bar, popup, main, other], OWN));
        assert!(!own_window_in_front(&[popup, other, main], OWN));
    }

    /// An invisible or empty window does not count as the one in front.
    #[test]
    fn invisible_windows_are_skipped() {
        let mut ghost = window(200, 0, SCREEN);
        ghost.alpha = 0.0;
        let sliver = window(200, 0, (0.0, 0.0, 1.0, 1.0));
        let main = window(OWN, 0, (0.0, 33.0, 1512.0, 900.0));
        assert!(own_window_in_front(&[ghost, sliver, main], OWN));
    }

    #[test]
    fn another_active_app_vetoes_but_an_unknown_one_does_not() {
        assert!(other_app_frontmost(Some(200), OWN));
        assert!(!other_app_frontmost(Some(OWN), OWN));
        assert!(!other_app_frontmost(None, OWN));
    }

    /// A fullscreen Space fills the display; a zoomed window stops at the
    /// menu bar; Arkadia's own fullscreen window never suppresses.
    #[test]
    fn only_another_apps_display_sized_window_is_fullscreen() {
        let second = (1512.0, 0.0, 1920.0, 1080.0);
        let displays = [SCREEN, second];
        assert!(fullscreen_in_front(
            &[window(200, 0, SCREEN)],
            OWN,
            &displays
        ));
        assert!(fullscreen_in_front(
            &[window(200, 0, second)],
            OWN,
            &displays
        ));
        let zoomed = window(200, 0, (0.0, 33.0, 1512.0, 949.0));
        assert!(!fullscreen_in_front(&[zoomed], OWN, &displays));
        assert!(!fullscreen_in_front(
            &[window(OWN, 0, SCREEN)],
            OWN,
            &displays
        ));
        // A floating window over the whole screen is no app window.
        let shield = window(200, 1000, SCREEN);
        assert!(!fullscreen_in_front(&[shield, zoomed], OWN, &displays));
        assert!(!fullscreen_in_front(&[], OWN, &displays));
    }

    #[test]
    fn the_copied_windows_chime_wins_over_the_macs() {
        let data = Path::new("/data/Arkadia");
        assert_eq!(chime_file(data, |_| true), data.join("chime.wav"));
        assert_eq!(chime_file(data, |_| false), PathBuf::from(FALLBACK_CHIME));
    }

    /// A Retina display beside a 1x one: the external work area and a window
    /// still on the Retina one meet in points, never half on each display.
    #[test]
    fn a_placement_across_displays_of_different_scales_is_in_points() {
        let external = (1512, 0, 1920, 1080);
        let (area, scale, size) = in_points(external, 1.0, (940, 760), 2.0);
        assert_eq!(
            (area, scale, size),
            ((1512, 0, 1920, 1080), 1.0, (470, 380))
        );
        let retina = (0, 0, 3024, 1890);
        let (area, _, size) = in_points(retina, 2.0, (470, 380), 1.0);
        assert_eq!((area, size), ((0, 0, 1512, 945), (470, 380)));
    }

    /// tao scales the cursor by the main display's factor; monitors are
    /// matched in points.
    #[test]
    fn the_cursor_is_matched_in_points() {
        assert_eq!(cursor_points((3000.0, 1000.0), 2.0), (1500.0, 500.0));
        assert_eq!(cursor_points((300.0, 100.0), 0.0), (300.0, 100.0));
    }
}
