//! Touch ID before the main window shows, on macOS (docs/portage-mac.md,
//! lot 6), as the Mac shell app did (`mac/src-tauri/src/auth.rs`).
//!
//! The main window starts hidden there (`tauri.macos.conf.json`) and is shown
//! once Apple's LocalAuthentication says yes. The policy is
//! `DeviceOwnerAuthentication`: Touch ID, with the Mac password in the same
//! system sheet when Touch ID is unavailable or refused (lid closed on an
//! external display, too many tries). The user types it; this code never sees
//! it. Cancelled, failed or cut short by the system, the window stays hidden
//! and a click on the Dock icon asks again (`reopen`). A window the watchdog
//! rebuilds (`uiwatch`) after the unlock shows again without asking
//! (`main_window_built`). Windows: nothing of this runs.
//!
//! The lock's states are plain code, tested on both systems; the
//! LocalAuthentication calls are compiled on macOS only.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::sync::atomic::{AtomicU8, Ordering};

const LOCKED: u8 = 0;
const ASKING: u8 = 1;
const UNLOCKED: u8 = 2;

/// Where the launch lock stands. Once unlocked it stays so for the process.
pub(crate) struct Lock(AtomicU8);

impl Lock {
    const fn new() -> Self {
        Self(AtomicU8::new(LOCKED))
    }

    /// Takes the right to show the system sheet: only from locked, so a
    /// second Dock click never stacks a second sheet, and an unlocked app is
    /// never asked again.
    fn begin(&self) -> bool {
        self.0
            .compare_exchange(LOCKED, ASKING, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    /// The sheet's answer: unlocked for good, or locked again until the next
    /// request.
    fn settle(&self, granted: bool) {
        self.0
            .store(if granted { UNLOCKED } else { LOCKED }, Ordering::Release);
    }

    fn is_unlocked(&self) -> bool {
        self.0.load(Ordering::Acquire) == UNLOCKED
    }
}

static LOCK: Lock = Lock::new();

/// `ARKADIA_MAC_SKIP_TOUCH_ID`, read once and taken out of the environment
/// (`forget_skip_var`): an Arkadia started from one of this one's panes
/// (`tauri dev`) must ask for itself.
#[cfg(all(target_os = "macos", debug_assertions))]
static SKIP: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Takes the debug-only skip variable out of the environment, so no pane
/// inherits it. Call before any thread exists.
#[cfg(all(target_os = "macos", debug_assertions))]
pub(crate) fn forget_skip_var() {
    const VAR: &str = "ARKADIA_MAC_SKIP_TOUCH_ID";
    if std::env::var_os(VAR).is_some() {
        SKIP.store(true, Ordering::Release);
        std::env::remove_var(VAR);
    }
}

/// Shown in the system sheet, after "Arkadia" ("Arkadia veut …"), as the
/// Mac shell app's "voir vos sessions de pc1".
#[cfg(target_os = "macos")]
const REASON: &str = "voir vos sessions";

/// What became of the system sheet.
#[derive(Debug)]
enum Outcome {
    Granted,
    /// Cancelled by the user (or the app), with the `LAError` code.
    Cancelled(isize),
    /// Cancelled by the system, not the user: screen locked, or the app not
    /// in front when the sheet came (seen over SSH, screen locked: -4).
    Interrupted,
    /// Authentication impossible or failed, with the system's own message.
    Failed(String),
}

/// At launch, from `setup`: asks for Touch ID, the main window hidden.
#[cfg(target_os = "macos")]
pub(crate) fn start(app: &tauri::AppHandle) {
    ask_in_background(app);
}

/// The Dock icon clicked, or the app launched again: the window comes back
/// once unlocked, the sheet comes again while locked.
#[cfg(target_os = "macos")]
pub(crate) fn reopen(app: &tauri::AppHandle) {
    if LOCK.is_unlocked() {
        show_main(app);
    } else {
        ask_in_background(app);
    }
}

/// Whether Touch ID unlocked the app. Nothing that shows a session or reaches
/// one (the main window, the notification popups and their reply field) may
/// show before: `popup::show_if_queued`, `popup_open_in_main`.
#[cfg(target_os = "macos")]
pub(crate) fn is_unlocked() -> bool {
    LOCK.is_unlocked()
}

/// Every new main window, the first one and the watchdog's rebuilds: built
/// hidden from the config, it shows only once unlocked.
#[cfg(target_os = "macos")]
pub(crate) fn main_window_built(window: &tauri::WebviewWindow) {
    if LOCK.is_unlocked() {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(target_os = "macos")]
fn show_main(app: &tauri::AppHandle) {
    use tauri::Manager;
    // None during a watchdog rebuild: the rebuilt window shows itself
    // (`main_window_built`).
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Starts a Touch ID request, unless one is under way or has succeeded.
#[cfg(target_os = "macos")]
fn ask_in_background(app: &tauri::AppHandle) {
    if !LOCK.begin() {
        return;
    }
    crate::popup::log_line("[touch-id] asking, main window hidden");
    let app = app.clone();
    // The sheet needs the main run loop: wait for it elsewhere.
    std::thread::spawn(move || {
        let outcome = authenticate();
        let granted = matches!(outcome, Outcome::Granted);
        // Settled before the window is looked up: a window rebuilt meanwhile
        // sees the unlock and shows itself.
        LOCK.settle(granted);
        match outcome {
            Outcome::Granted => {
                show_main(&app);
                // The popups queued while locked stayed hidden: show them now.
                crate::popup::resync(&app);
            }
            Outcome::Cancelled(code) => crate::popup::log_line(&format!(
                "[touch-id] cancelled (LAError {code}): window hidden until the Dock icon is clicked"
            )),
            Outcome::Interrupted => crate::popup::log_line(
                "[touch-id] cut short by the system: window hidden until the Dock icon is clicked",
            ),
            Outcome::Failed(why) => {
                crate::popup::log_line(&format!(
                    "[touch-id] failed: {why} - window hidden until the Dock icon is clicked"
                ));
                // Nothing else shows: say why, or the app looks dead.
                use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                app.dialog()
                    .message(format!(
                        "Touch ID n'a pas pu vous identifier : {why}\n\nCliquez sur l'icône d'Arkadia dans le Dock pour réessayer."
                    ))
                    .title("Arkadia")
                    .kind(MessageDialogKind::Error)
                    .show(|_| {});
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn authenticate() -> Outcome {
    // A debug build started over SSH, screen locked, cannot answer the
    // sheet: it may skip it (`scripts/mac-check.sh run`). A release build
    // always asks.
    #[cfg(debug_assertions)]
    if SKIP.load(Ordering::Acquire) {
        crate::popup::log_line("[touch-id] skipped (ARKADIA_MAC_SKIP_TOUCH_ID, debug build)");
        return Outcome::Granted;
    }
    ask(REASON)
}

/// Shows the system sheet and waits for its answer. Blocks: never call it on
/// the main thread (the sheet needs the main run loop).
#[cfg(target_os = "macos")]
fn ask(reason: &str) -> Outcome {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAError, LAPolicy};
    use std::sync::mpsc;

    let policy = LAPolicy::DeviceOwnerAuthentication;
    // SAFETY: a plain Objective-C object; `new` has no preconditions.
    let context = unsafe { LAContext::new() };
    // SAFETY: called outside any reply block (Apple: may deadlock there).
    if let Err(error) = unsafe { context.canEvaluatePolicy_error(policy) } {
        return Outcome::Failed(error.localizedDescription().to_string());
    }

    let (tx, rx) = mpsc::channel::<Outcome>();
    let reply = RcBlock::new(move |success: Bool, error: *mut NSError| {
        let outcome = if success.as_bool() {
            Outcome::Granted
        } else {
            // SAFETY: LocalAuthentication passes null or a valid NSError.
            match unsafe { error.as_ref() } {
                Some(error) => {
                    let code = error.code();
                    if code == LAError::SystemCancel.0 {
                        Outcome::Interrupted
                    } else if code == LAError::UserCancel.0 || code == LAError::AppCancel.0 {
                        Outcome::Cancelled(code)
                    } else {
                        Outcome::Failed(format!(
                            "{} (LAError {code})",
                            error.localizedDescription()
                        ))
                    }
                }
                None => Outcome::Failed("empty answer from LocalAuthentication".into()),
            }
        };
        let _ = tx.send(outcome);
    });
    let reason = NSString::from_str(reason);
    // SAFETY: the reply only sends on a channel, from whatever queue
    // LocalAuthentication calls it on (`Sender` is `Send`).
    unsafe { context.evaluatePolicy_localizedReason_reply(policy, &reason, &reply) };
    // No timeout: the sheet stays until the user answers it. `context` lives
    // until then, as a released context cancels its evaluation.
    let outcome = rx
        .recv()
        .unwrap_or_else(|_| Outcome::Failed("no answer from LocalAuthentication".into()));
    drop(context);
    outcome
}

#[cfg(test)]
mod tests {
    use super::Lock;

    #[test]
    fn a_locked_app_asks_once_at_a_time() {
        let lock = Lock::new();
        assert!(!lock.is_unlocked());
        assert!(lock.begin());
        // A Dock click while the sheet is up does not stack a second one.
        assert!(!lock.begin());
        assert!(!lock.is_unlocked());
    }

    #[test]
    fn a_refused_sheet_asks_again_on_the_next_request() {
        let lock = Lock::new();
        assert!(lock.begin());
        lock.settle(false);
        assert!(!lock.is_unlocked());
        assert!(lock.begin());
    }

    #[test]
    fn an_unlocked_app_is_never_asked_again() {
        let lock = Lock::new();
        assert!(lock.begin());
        lock.settle(true);
        assert!(lock.is_unlocked());
        assert!(!lock.begin());
    }
}
