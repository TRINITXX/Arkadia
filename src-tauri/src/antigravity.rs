//! Antigravity (`agy acp`) pseudo-account discovery and configuration.
//!
//! Unlike the Claude subscription accounts (and the `credits` / `local`
//! pseudo-accounts, which still run Claude Code), chats on `antigravity` run
//! Google's official `agy acp` server via `chat-server/antigravity.ts`, using
//! the user's existing Google sign-in on this PC.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::Mutex;

/// Pseudo-account id (`src/lib/pseudoAccounts.ts`).
pub const ACCOUNT: &str = "antigravity";

/// Display name in the account chip, Accounts panel and tab tooltip.
pub const LABEL: &str = "Antigravity";

/// Distinct from subscription palette, credits (`#34d399`), local (`#a3e635`)
/// and agent status badges (green/amber/red).
pub const COLOR: &str = "#38bdf8";

const MISSING: &str = "Antigravity introuvable : installez le CLI `agy`";
const NOT_READ: &str = "Antigravity en cours de détection…";

static KNOWN: Mutex<Option<Result<PathBuf, String>>> = Mutex::new(None);
static LOOKING: AtomicBool = AtomicBool::new(false);

/// Populates the cached `agy` path once at app boot, before the page polls
/// `accounts_state`.
pub fn init() {
    let _ = binary();
}

/// Locates `agy` on disk (off the main thread) and refreshes the cache.
pub fn binary() -> Result<PathBuf, String> {
    let found = find_agy().ok_or_else(|| MISSING.to_string());
    *KNOWN.lock() = Some(found.clone());
    found
}

/// Cached `agy` availability with no disk I/O: safe for main-thread commands
/// (`accounts_state`, `account_set_current`). Triggers a background refresh.
pub fn known_binary() -> Result<PathBuf, String> {
    if !LOOKING.swap(true, Ordering::AcqRel) {
        std::thread::spawn(|| {
            let _ = binary();
            LOOKING.store(false, Ordering::Release);
        });
    }
    KNOWN
        .lock()
        .as_ref()
        .cloned()
        .unwrap_or_else(|| Err(NOT_READ.into()))
}

/// Looks for `agy.exe` (or `agy` on Unix) in `%LOCALAPPDATA%\agy\bin`, then
/// in `PATH`.
fn find_agy() -> Option<PathBuf> {
    #[cfg(windows)]
    let names = ["agy.exe", "agy.cmd", "agy.bat"];
    #[cfg(not(windows))]
    let names = ["agy"];

    if let Some(local_data) = dirs::data_local_dir() {
        let dir = local_data.join("agy").join("bin");
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constants_match_page_expectations() {
        assert_eq!(ACCOUNT, "antigravity");
        assert_eq!(LABEL, "Antigravity");
        assert!(COLOR.starts_with('#'));
    }
}
