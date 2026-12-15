//! Touch ID before anything shows, through Apple's LocalAuthentication
//! (`objc2-local-authentication`, the objc2 bindings Tauri's own stack uses).
//!
//! The policy is `DeviceOwnerAuthentication`: Touch ID, with the Mac password
//! in the same system sheet when Touch ID is unavailable or refused (lid
//! closed on an external display, too many tries). The user types it; this
//! code never sees it.

/// What became of the system sheet.
#[derive(Debug)]
pub enum Outcome {
    Granted,
    /// Cancelled by the user (or the app), with the `LAError` code.
    Cancelled(isize),
    /// Cancelled by the system, not the user: screen locked, or the app not
    /// in front when the sheet came (seen over SSH, screen locked: -4).
    Interrupted,
    /// Authentication impossible or failed, with the system's own message.
    Failed(String),
}

/// Shows the system sheet and waits for its answer. Blocks: never call it on
/// the main thread (the sheet needs the main run loop).
#[cfg(target_os = "macos")]
pub fn ask(reason: &str) -> Outcome {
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
                None => Outcome::Failed("réponse vide de Touch ID".into()),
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
        .unwrap_or_else(|_| Outcome::Failed("Touch ID n'a pas répondu".into()));
    drop(context);
    outcome
}

/// Not a Mac: nothing can vouch for the user, so nothing opens.
#[cfg(not(target_os = "macos"))]
pub fn ask(_reason: &str) -> Outcome {
    Outcome::Failed("Touch ID n'existe que sur macOS".into())
}
