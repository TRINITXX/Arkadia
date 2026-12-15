//! Claude Code's `.claude.json` files, as Arkadia's writers share them with
//! it. Measured on 15/12/2026 (Claude Code 2.1.347): Claude Code writes one
//! under a lock, the DIRECTORY `<file>.lock` (proper-lockfile style), then a
//! temp file and a rename. Arkadia takes the same lock for each of its writes
//! (`chrome_pairing`, `accounts::sync_global`), re-reads the file under it,
//! and never removes a lock it did not create.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::Value;

/// How long Claude Code's lock is waited for off the main thread before a
/// write is left for later. Claude Code holds it milliseconds.
pub(crate) const LOCK_WAIT: Duration = Duration::from_secs(3);
const LOCK_POLL: Duration = Duration::from_millis(50);

/// `<file>.lock`, Claude Code's lock directory for `file`.
pub(crate) fn lock_dir(file: &Path) -> PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(".lock");
    PathBuf::from(name)
}

/// Runs `f` under Claude Code's lock on `file`, waited for `wait` at most.
/// Err, `f` not run, when the lock stays taken.
pub(crate) fn with_claude_lock<T>(
    file: &Path,
    wait: Duration,
    f: impl FnOnce() -> T,
) -> Result<T, String> {
    let lock = lock_dir(file);
    let deadline = Instant::now() + wait;
    loop {
        match std::fs::create_dir(&lock) {
            Ok(()) => break,
            // Claude Code's, or a crashed one's: never removed here. Windows
            // answers PermissionDenied while a removed lock is still
            // pending deletion.
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::PermissionDenied
                ) =>
            {
                if Instant::now() >= deadline {
                    return Err(format!("locked by Claude Code for {} ms", wait.as_millis()));
                }
                std::thread::sleep(LOCK_POLL.min(wait));
            }
            Err(e) => return Err(format!("lock: {e}")),
        }
    }
    let done = f();
    // Ours: created above.
    let _ = std::fs::remove_dir(&lock);
    Ok(done)
}

/// The file's JSON read without the lock (a rename replaces it whole), a
/// leading BOM dropped. None when missing or not JSON.
pub(crate) fn read(file: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()
}

/// The Claude in Chrome browser the account's sessions are paired with.
pub(crate) fn paired_device(json: &Value) -> Option<&str> {
    json.get("chromeExtension")?.get("pairedDeviceId")?.as_str()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_nothing_under_a_lock_it_could_not_take() {
        let dir = std::env::temp_dir().join(format!("arkadia-claude-lock-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(".claude.json");
        let lock = lock_dir(&file);
        assert_eq!(
            with_claude_lock(&file, LOCK_WAIT, || lock.is_dir()),
            Ok(true)
        );
        assert!(!lock.exists());
        std::fs::create_dir(&lock).unwrap();
        let mut ran = false;
        assert!(with_claude_lock(&file, Duration::from_millis(100), || ran = true).is_err());
        assert!(!ran);
        assert!(lock.is_dir(), "a foreign lock stays");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn reads_the_pairing_without_the_lock() {
        let json = serde_json::json!({"chromeExtension": {"pairedDeviceId": "x"}});
        assert_eq!(paired_device(&json), Some("x"));
        assert_eq!(
            paired_device(&serde_json::json!({"chromeExtension": null})),
            None
        );
        assert_eq!(paired_device(&serde_json::json!({})), None);
    }
}
