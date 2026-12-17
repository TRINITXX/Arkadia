//! OpenCLI's « X / Reddit » tab on the Mac (lot 7 of `docs/portage-mac.md`,
//! « Égalité pc1 / Mac »). pc1 lays OpenCLI's real windows over the panel
//! (`chrome_view`); the Mac shows them live, like Claude's own Chrome
//! (`view`, `Browser::OpenCli`).
//!
//! OpenCLI drives a profile of Claude's Chrome of its own, `OpenCLI` (named
//! « X / Reddit »), started on port 9333 with Claude's profiles: Chrome 136
//! and later refuse remote debugging on the default user data dir, and the
//! view needs it. The folder is not `Profile <n>`: it is never taken for an
//! account's profile (`profiles::profile_dirs`), and holds no Claude in
//! Chrome storage, so pairing never lists it (`profiles::profiles`).
//!
//! Its extension (`EXTENSION`, Browser Bridge 1.0.28 read on pc1 the
//! 17/12/2026) opens one window per role (`chrome.windows.create`, focused
//! for `opencli browser` only) and parks it between commands on about:blank,
//! or on its `idle.html` page; its service worker stays up through its
//! daemon's socket and a 30 s alarm. Its windows are never closed here.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use super::cdp::{self, Cdp};
use super::{log, profiles, stuck};

/// The profile folder in Claude's Chrome's user data dir.
pub(crate) const PROFILE_DIR: &str = "OpenCLI";
/// Its name in Chrome.
const PROFILE_NAME: &str = "X / Reddit";
/// OpenCLI's Browser Bridge extension, as `chrome_profile` knows it on pc1.
pub(crate) const EXTENSION: &str = "ildkmabpimmkaediidaifkhjpohdnifk";
/// Who OpenCLI's requests come from, for `stuck::note_use`.
const USER: &str = "opencli";
/// The error pc1 gives too: the hook falls back to opening the profile.
const NOT_INSTALLED: &str = "no Chrome profile has OpenCLI's extension";

/// How long OpenCLI's windows are looked at after a command asked: its
/// window comes with the command, seconds later (pc1's `OPENCLI_WATCH`).
const WATCH: Duration = Duration::from_secs(60);
const WATCH_POLL: Duration = Duration::from_millis(500);

/// Run in OpenCLI's service worker: its normal windows, by id, with their
/// active tab's address.
pub(crate) const WINDOWS_JS: &str =
    "async () => (await chrome.windows.getAll({ windowTypes: ['normal'], populate: true }))
  .map((w) => ({ id: w.id, url: ((w.tabs || []).find((t) => t.active) || {}).url || '' }))";

/// The end of the current watch; None while none runs.
static WATCH_END: Mutex<Option<Instant>> = Mutex::new(None);

/// Whether a window waits for OpenCLI's next command on this page.
fn idle(url: &str) -> bool {
    url.is_empty()
        || url == "about:blank"
        || url.starts_with(&format!("chrome-extension://{EXTENSION}/idle.html"))
}

#[derive(Deserialize)]
struct RawWindow {
    id: i64,
    #[serde(default)]
    url: String,
}

/// `WINDOWS_JS`'s answer: each window's active address, by window id.
pub(crate) fn parse_windows(value: Value) -> Result<BTreeMap<i64, String>, String> {
    let raw: Vec<RawWindow> = serde_json::from_value(value).map_err(|e| e.to_string())?;
    Ok(raw.into_iter().map(|w| (w.id, w.url)).collect())
}

/// The newest window OpenCLI took to a page since `before`: one born since,
/// or one whose address changed, not to a waiting page.
fn newest_busy(before: &BTreeMap<i64, String>, now: &BTreeMap<i64, String>) -> Option<i64> {
    now.iter()
        .filter(|(id, url)| !idle(url) && before.get(id) != Some(url))
        .map(|(id, _)| *id)
        .max()
}

/// The window an « X / Reddit » view shows, `current` until now, after a
/// read (`now`) that followed `before`: the one OpenCLI took to a page last
/// (pc1's `sighting`), else the current one while it lasts, else the newest
/// one on a page, else the newest. Chrome numbers windows in order.
pub(crate) fn follow(
    current: Option<i64>,
    before: &BTreeMap<i64, String>,
    now: &BTreeMap<i64, String>,
) -> Option<i64> {
    newest_busy(before, now)
        .or_else(|| current.filter(|id| now.contains_key(id)))
        .or_else(|| {
            now.iter()
                .filter(|(_, url)| !idle(url))
                .map(|(id, _)| *id)
                .max()
        })
        .or_else(|| now.keys().copied().max())
}

/// Claude's Chrome's user data dir, once OpenCLI's extension is in its
/// profile there (installed by Alexis, `opencli-ready.sh --setup`). A
/// missing profile is made, named, for that setup (never by the Lab).
pub(crate) fn user_data_dir() -> Result<PathBuf, String> {
    let ud = profiles::user_data_dir()?;
    if !ud.join(PROFILE_DIR).is_dir() && !crate::lab::LAB {
        if let Err(e) = profiles::create_profile(&ud, PROFILE_DIR, PROFILE_NAME) {
            log(&format!("OpenCLI's profile not made: {e}"));
        }
    }
    let installed = std::fs::read_dir(ud.join(PROFILE_DIR).join("Extensions").join(EXTENSION))
        .is_ok_and(|mut entries| entries.next().is_some());
    installed.then_some(ud).ok_or_else(|| NOT_INSTALLED.into())
}

/// Whether OpenCLI's extension runs in Claude's Chrome now.
async fn running() -> bool {
    let prefix = format!("chrome-extension://{EXTENSION}/");
    cdp::list().await.is_ok_and(|targets| {
        targets
            .iter()
            .any(|t| t.kind == "service_worker" && t.url.starts_with(&prefix))
    })
}

/// Before an opencli command: OpenCLI's profile runs in Claude's Chrome
/// (`ud`), windowless. True when it was started now (`on_launch` ran first:
/// the waiting hook waits longer).
pub(crate) async fn prepare(ud: &Path, on_launch: impl FnOnce()) -> Result<bool, String> {
    if running().await {
        stuck::note_use(USER);
        return Ok(false);
    }
    on_launch();
    let ud = ud.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || profiles::launch(&ud, PROFILE_DIR, None, USER))
        .await
        .map_err(|e| e.to_string())??;
    stuck::note_use(USER);
    log("OpenCLI's profile started");
    Ok(true)
}

/// OpenCLI's service worker, connected.
async fn connect() -> Result<Cdp, String> {
    let prefix = format!("chrome-extension://{EXTENSION}/");
    let ws = cdp::list()
        .await?
        .into_iter()
        .filter(|t| t.kind == "service_worker" && t.url.starts_with(&prefix))
        .find_map(|t| t.web_socket_debugger_url.as_deref().and_then(cdp::local_ws))
        .ok_or("OpenCLI's extension is not running")?;
    Cdp::connect(&ws, Box::new(|_| {})).await
}

/// OpenCLI's windows while its commands run: `on_ready` each time it takes
/// one to a page (its owner's tab may come forward, `opencli-ready`). Until
/// `WATCH` after the last command; one watch at a time, a command pushes
/// the running one's end.
pub(crate) fn watch(on_ready: impl Fn() + Send + 'static) {
    {
        let mut end = WATCH_END.lock().unwrap_or_else(|e| e.into_inner());
        let running = end.is_some();
        *end = Some(Instant::now() + WATCH);
        if running {
            return;
        }
    }
    tauri::async_runtime::spawn(async move {
        let mut worker: Option<Cdp> = None;
        // The windows of before the command, None until first read.
        let mut before: Option<BTreeMap<i64, String>> = None;
        loop {
            {
                let mut end = WATCH_END.lock().unwrap_or_else(|e| e.into_inner());
                if end.is_none_or(|t| Instant::now() >= t) {
                    *end = None;
                    break;
                }
            }
            if worker.is_none() {
                worker = connect().await.ok();
            }
            let read = match &worker {
                Some(w) => cdp::run(w, WINDOWS_JS, json!([]))
                    .await
                    .map_err(String::from)
                    .and_then(parse_windows),
                None => Err(String::new()),
            };
            match read {
                Ok(now) => {
                    if before
                        .as_ref()
                        .is_some_and(|b| newest_busy(b, &now).is_some())
                    {
                        on_ready();
                    }
                    before = Some(now);
                }
                Err(_) => {
                    worker = None;
                    // Not running yet (its profile starts): every window to
                    // come is the command's.
                    before.get_or_insert_with(BTreeMap::new);
                }
            }
            tokio::time::sleep(WATCH_POLL).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn windows(list: &[(i64, &str)]) -> BTreeMap<i64, String> {
        list.iter()
            .map(|(id, url)| (*id, (*url).to_owned()))
            .collect()
    }

    #[test]
    fn knows_a_waiting_page() {
        assert!(idle(""));
        assert!(idle("about:blank"));
        assert!(idle(&format!(
            "chrome-extension://{EXTENSION}/idle.html#0e66a1b2-3c4d-4e5f-8a9b-0c1d2e3f4a5b"
        )));
        assert!(!idle("https://x.com/search?q=claude"));
        assert!(!idle("chrome-extension://abc/idle.html"));
    }

    #[test]
    fn reads_the_windows_of_its_worker() {
        let value = json!([{ "id": 3, "url": "https://x.com/" }, { "id": 5 }]);
        assert_eq!(
            parse_windows(value),
            Ok(windows(&[(3, "https://x.com/"), (5, "")]))
        );
        assert!(parse_windows(json!({ "ids": [1] })).is_err());
    }

    #[test]
    fn the_view_follows_the_window_opencli_took_to_a_page_last() {
        let x = "https://x.com/search?q=a";
        let reddit = "https://www.reddit.com/r/rust/";
        // First read: the newest window on a page, else the newest.
        let first = windows(&[(1, x), (2, "about:blank"), (4, reddit), (6, "")]);
        assert_eq!(follow(None, &BTreeMap::new(), &first), Some(4));
        assert_eq!(
            follow(
                None,
                &BTreeMap::new(),
                &windows(&[(1, ""), (2, "about:blank")])
            ),
            Some(2)
        );
        assert_eq!(follow(None, &BTreeMap::new(), &BTreeMap::new()), None);
        // A window there before, taken from its waiting page to another.
        let before = windows(&[(1, x), (2, "about:blank")]);
        assert_eq!(
            follow(Some(1), &before, &windows(&[(1, x), (2, reddit)])),
            Some(2)
        );
        // Born since, on a page.
        assert_eq!(
            follow(Some(1), &before, &windows(&[(1, x), (2, ""), (7, reddit)])),
            Some(7)
        );
        // Several at once: the newest.
        assert_eq!(
            follow(Some(1), &before, &windows(&[(1, reddit), (2, x)])),
            Some(2)
        );
        // Back on its waiting page, or a new window still blank: the
        // current one stays.
        assert_eq!(
            follow(
                Some(1),
                &before,
                &windows(&[(1, "about:blank"), (2, ""), (9, "")])
            ),
            Some(1)
        );
        // The current one closed: the newest on a page, else the newest.
        assert_eq!(
            follow(Some(1), &before, &windows(&[(2, "about:blank")])),
            Some(2)
        );
        let after = windows(&[(2, x), (3, "about:blank")]);
        assert_eq!(follow(Some(1), &after, &after), Some(2));
    }
}
