//! Claude's own Chrome on the Mac (lot 9 of `docs/portage-mac.md`), brought
//! over from the Mac shell app (`mac/src-tauri`: `claude_chrome.rs`,
//! `cdp.rs`, `chrome_view.rs`). macOS only: Windows' Chrome panel is
//! `chrome_view`, a real Chrome window over the artifact panel.
//!
//! - `profiles`: the Chrome kept for Claude in `~/Library/Application
//!   Support/Arkadia/Chrome`, one profile per account, started windowless;
//!   the extension's ids read from a copy of its store in a child process
//!   (`--read-chrome-store`, from `main`).
//! - `cdp`: a DevTools Protocol client, on 127.0.0.1:9333 only.
//! - `view`: one tab's live image, its window's tabs, and the page's input,
//!   over a Tauri `Channel`.
//! - `session`: a session of this Mac about to use Chrome gets its
//!   account's profile started, or made (`chrome_view_prepare`).
//! - `opencli`: OpenCLI's profile there, its window followed for the
//!   « X / Reddit » tab (`opencli_view_prepare`).
//! - `stuck`: that Chrome stuck mid-restart after an update of Chrome,
//!   restarted when no session uses it.
//!
//! The shell app let only pc1's page in (its own ACL manifest and origin
//! check). Here no manifest exists (one would make every Arkadia command
//! need a permission): `artifact_view::guard` already turns remote content
//! away, and each command takes the main window only (`guard`). The shell
//! app also checked the page's origin; here the main window shows Arkadia's
//! own page, as for every other command of the app.

mod cdp;
pub(crate) mod opencli;
pub(crate) mod profiles;
pub(crate) mod session;
pub(crate) mod stuck;
pub(crate) mod view;

use tauri::webview::{PageLoadEvent, PageLoadPayload};
use tauri::Webview;

pub use profiles::{read_arg, run_child};
pub use view::close_all;

/// The window allowed to drive Claude's Chrome.
const MAIN: &str = "main";

fn log(msg: &str) {
    crate::popup::log_line(&format!("[mac chrome] {msg}"));
}

/// Only Arkadia's own window: never a popup, the remote clients' hidden
/// webviews, nor any other.
fn main_only(label: &str) -> Result<(), String> {
    if label == MAIN {
        Ok(())
    } else {
        Err("refused: only Arkadia's main window drives Claude's Chrome".into())
    }
}

pub(crate) fn guard(webview: &Webview) -> Result<(), String> {
    main_only(webview.label())
}

/// The app's page-load hook: a page that reloads can no longer hear its
/// views (`view::End::Deaf`), so they end with it, starts included.
pub fn on_page_load(webview: &Webview, payload: &PageLoadPayload<'_>) {
    if webview.label() == MAIN && payload.event() == PageLoadEvent::Started {
        close_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_main_window_drives_claude_s_chrome() {
        assert!(main_only("main").is_ok());
        for other in [
            "",
            "Main",
            "main ",
            "popup-1",
            "artifact-0",
            "remote-client",
        ] {
            assert!(main_only(other).is_err(), "{other:?}");
        }
    }
}
