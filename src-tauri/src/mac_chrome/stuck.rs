//! Claude's Chrome stuck mid-restart (17/12/2026). After Chrome's background
//! update (16/12), the Mac's Claude Chrome began a restart
//! (`AttemptRestart`, which sets `restart.last_session_on_shutdown` in
//! `Local State`; the shutdown clears it) and never finished it: the process
//! lived on, CDP answered, and every profile relayed to it was acknowledged
//! then dropped (Chrome 159 drops a relayed command line once shutdown has
//! started). No account's profile, nor OpenCLI's, could load, with no error
//! anywhere.
//!
//! The block is declared when a profile the running Chrome had not opened
//! is still not opened `LOAD_WAIT` after its relay (`holds_profile`: Chrome
//! holds a loaded profile's databases open, measured 17/12 on a throwaway
//! Chrome, a relayed profile within a second), and bound to that Chrome's
//! pid. Its `Local State` holding a restart not finished (`restart_pending`)
//! is only logged with it: a Chrome killed or crashed in its shutdown leaves
//! that flag to the next one, healthy.
//!
//! What then (Alexis, 17/12/2026): Chrome is restarted at once if no
//! session of this Mac uses it, else the view says so and it is restarted
//! as soon as none does (`waiter`). « Uses it » is what this app knows of:
//! a panel view showing one of its pages (`view::running_views`), or a
//! request for it served in the last `USE_WINDOW` (`note_use`: a session's
//! Claude in Chrome call through `chrome_view_prepare`, every 20 s at most
//! while it browses; an OpenCLI command through `opencli::prepare`). The
//! sessions waiting for a profile of this blocked Chrome use nothing. Only
//! the daily app restarts it: the Lab and a debug build do not know its
//! sessions. Only the process whose command line is Chrome's own binary
//! with this exact `--user-data-dir` is stopped: never Alexis's Chrome.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::{profiles, view};

/// What the panel's view says while Chrome is blocked.
pub(crate) const BLOCKED: &str = "Le Chrome de Claude est bloqué depuis une mise à jour de Chrome. Il redémarrera dès qu'aucune session ne s'en sert.";
/// How long a profile relayed to the running Chrome has to be opened.
/// Measured under a second (17/12): short, as a restart after it must fit
/// in the hook's 40 s.
const LOAD_WAIT: Duration = Duration::from_secs(6);
const LOAD_POLL: Duration = Duration::from_millis(300);
/// A request served within this long means its session uses Chrome.
const USE_WINDOW: Duration = Duration::from_secs(5 * 60);
/// SIGTERM, then this long before SIGKILL.
const STOP_WAIT: Duration = Duration::from_secs(20);
const KILL_WAIT: Duration = Duration::from_secs(5);
const STOP_POLL: Duration = Duration::from_millis(200);
/// One restart in this long at most: a sign that outlives it (a flag left
/// by a kill) must not restart Chrome at each launch.
const RESTART_GAP: Duration = Duration::from_secs(10 * 60);
/// How often a blocked Chrome is looked at while sessions use it.
const RETRY_EVERY: Duration = Duration::from_secs(15);
const LSOF: &str = "/usr/sbin/lsof";
/// The key `AttemptRestart` sets, as Chrome writes `Local State` (compact).
const FLAG_SET: &str = "\"last_session_on_shutdown\":true";
const FLAG_CLEARED: &str = "\"last_session_on_shutdown\":false";

fn log(msg: &str) {
    super::log(&format!("stuck: {msg}"));
}

// ─── Signs ──────────────────────────────────────────────────────────

/// Whether `Local State` holds a restart not finished.
fn restart_pending(local_state: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(local_state.trim_start_matches('\u{feff}'))
        .ok()
        .and_then(|v| v.get("restart")?.get("last_session_on_shutdown")?.as_bool())
        == Some(true)
}

fn pending_in(ud: &Path) -> bool {
    std::fs::read_to_string(ud.join("Local State")).is_ok_and(|text| restart_pending(&text))
}

/// `Local State` with its restart flag cleared, for a Chrome killed in its
/// shutdown (the shutdown clears it, a kill does not, and the next Chrome
/// would read as blocked all its life). None: not exactly one flag set.
fn clear_restart_flag(text: &str) -> Option<String> {
    if text.matches(FLAG_SET).count() != 1 {
        return None;
    }
    let cleared = text.replacen(FLAG_SET, FLAG_CLEARED, 1);
    serde_json::from_str::<serde_json::Value>(cleared.trim_start_matches('\u{feff}')).ok()?;
    Some(cleared)
}

/// Whether `lsof -Fn` of Chrome's process names a file in profile `dir` of
/// user data dir `ud` (its real path: `/tmp` is `/private/tmp`).
fn holds_profile_in(lsof: &str, ud: &Path, dir: &str) -> bool {
    let prefix = format!("{}/{dir}/", ud.to_string_lossy());
    lsof.lines()
        .filter_map(|line| line.strip_prefix('n'))
        .any(|path| path.starts_with(&prefix))
}

/// Whether Chrome's process `pid` has profile `dir` loaded. None when
/// `lsof` says nothing (not there, or the process gone): unknown.
pub(super) fn holds_profile(pid: u32, ud: &Path, dir: &str) -> Option<bool> {
    let ud = std::fs::canonicalize(ud).ok()?;
    let out = Command::new(LSOF)
        .args(["-n", "-P", "-Fn", "-p", &pid.to_string()])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    (!text.trim().is_empty()).then(|| holds_profile_in(&text, &ud, dir))
}

/// Whether `probe` sees the profile loaded within `wait`. A probe that
/// cannot tell (None) concludes nothing: loaded, as before this check.
fn loaded_within(mut probe: impl FnMut() -> Option<bool>, wait: Duration, poll: Duration) -> bool {
    let deadline = Instant::now() + wait;
    loop {
        match probe() {
            Some(true) | None => return true,
            Some(false) if Instant::now() >= deadline => return false,
            Some(false) => std::thread::sleep(poll),
        }
    }
}

/// After a relay of profile `dir` to Chrome `pid`: whether it was opened.
pub(super) fn relay_loaded(pid: u32, ud: &Path, dir: &str) -> bool {
    loaded_within(|| holds_profile(pid, ud, dir), LOAD_WAIT, LOAD_POLL)
}

/// What a launch to a running Chrome does.
#[derive(Debug, PartialEq)]
pub(super) enum Relay {
    /// Profile held (or unknown): relayed, nothing checked.
    Plain,
    /// Profile not opened: relayed, then checked (`relay_loaded`).
    Checked,
    /// Profile not opened, Chrome already seen blocked: not relayed.
    Refused,
}

/// The relay of a profile `held` (or not, None: unknown) by a Chrome
/// `seen_blocked` (or not). A profile it holds is never refused: its
/// session browses in it.
pub(super) fn relay_for(held: Option<bool>, seen_blocked: bool) -> Relay {
    match held {
        Some(false) if seen_blocked => Relay::Refused,
        Some(false) => Relay::Checked,
        _ => Relay::Plain,
    }
}

/// Why a block is declared: a relay that loaded nothing.
pub(super) const RELAY_LOST: &str = "a profile relayed to it loaded nothing";

/// Whether Chrome `pid` was already seen blocked: a profile it has not
/// opened is not relayed to it again.
pub(super) fn seen_blocked(pid: u32) -> bool {
    lock_block().as_ref().is_some_and(|b| b.pid == pid)
}

/// The reason of a relay that loaded nothing, with the restart left in
/// `Local State` when there is one. The flag alone is no block: a Chrome
/// killed or crashed in its shutdown leaves it to the next, healthy one.
pub(super) fn relay_lost(ud: &Path) -> String {
    if pending_in(ud) {
        format!("{RELAY_LOST}, its Local State holds a restart not finished")
    } else {
        RELAY_LOST.to_owned()
    }
}

/// Whether Chrome's arguments `args` (`ps -o args=`) are those of Claude's
/// Chrome on `ud`: Chrome's own binary (not a helper, which carries
/// `--type`), with exactly this `--user-data-dir`. Alexis's Chrome has none.
fn is_claude_chrome(args: &str, ud: &Path) -> bool {
    let Some(rest) = args.strip_prefix(profiles::CHROME_BIN) else {
        return false;
    };
    if !(rest.is_empty() || rest.starts_with(' ')) || rest.contains(" --type=") {
        return false;
    }
    let flag = format!(" --user-data-dir={}", ud.to_string_lossy());
    rest.match_indices(&flag).any(|(at, _)| {
        let after = &rest[at + flag.len()..];
        after.is_empty() || after.starts_with(' ')
    })
}

fn args_of(pid: u32) -> Option<String> {
    let out = Command::new("/bin/ps")
        .args(["-ww", "-p", &pid.to_string(), "-o", "args="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let args = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (!args.is_empty()).then_some(args)
}

// ─── Who uses it ────────────────────────────────────────────────────

/// When each user (a pane's key, or `opencli::USER`) last had a request for
/// Claude's Chrome served.
static USES: Mutex<BTreeMap<String, Instant>> = Mutex::new(BTreeMap::new());

/// A request of `user` for Claude's Chrome was served: it uses Chrome.
pub(crate) fn note_use(user: &str) {
    let now = Instant::now();
    let mut uses = USES.lock().unwrap_or_else(|e| e.into_inner());
    uses.retain(|_, at| now.duration_since(*at) < USE_WINDOW);
    uses.insert(user.to_owned(), now);
    drop(uses);
    // Its profile loads after all (a relay slower than `LOAD_WAIT`): it
    // waits no more, it uses Chrome.
    if let Some(block) = lock_block().as_mut() {
        block.waiting.remove(user);
    }
}

/// Whether no session uses Chrome: no view of it open, no request served
/// within `USE_WINDOW` but those of `waiting` (blocked: they use nothing).
fn free(
    uses: &BTreeMap<String, Instant>,
    waiting: &BTreeSet<String>,
    views: usize,
    now: Instant,
) -> bool {
    views == 0
        && uses
            .iter()
            .all(|(user, at)| waiting.contains(user) || now.duration_since(*at) >= USE_WINDOW)
}

// ─── What to do ─────────────────────────────────────────────────────

#[derive(Debug, PartialEq)]
enum Action {
    Restart,
    Wait,
}

/// Restart when this app may, none was done within `RESTART_GAP`, and no
/// session uses Chrome.
fn action(allowed: bool, last_restart: Option<Instant>, free: bool, now: Instant) -> Action {
    let gap_ok = last_restart.is_none_or(|at| now.duration_since(at) >= RESTART_GAP);
    if allowed && gap_ok && free {
        Action::Restart
    } else {
        Action::Wait
    }
}

/// The daily app only.
fn allowed() -> bool {
    !crate::lab::LAB && !cfg!(debug_assertions)
}

/// A profile asked for while Chrome is blocked, loaded once it restarts.
#[derive(Debug, Clone, PartialEq)]
struct Wanted {
    dir: String,
    url: Option<String>,
}

#[derive(Debug)]
struct Block {
    pid: u32,
    /// In the order asked: the first starts Chrome.
    wanted: Vec<Wanted>,
    waiting: BTreeSet<String>,
}

impl Block {
    fn add(&mut self, dir: &str, url: Option<&str>, user: &str) {
        let wanted = Wanted {
            dir: dir.to_owned(),
            url: url.map(str::to_owned),
        };
        if !self.wanted.contains(&wanted) {
            self.wanted.push(wanted);
        }
        self.waiting.insert(user.to_owned());
    }
}

/// The block seen on the running Chrome, until it ends.
static BLOCK: Mutex<Option<Block>> = Mutex::new(None);
static LAST_RESTART: Mutex<Option<Instant>> = Mutex::new(None);
/// Whether `waiter` runs (one at most).
static WAITER: AtomicBool = AtomicBool::new(false);

fn lock_block() -> std::sync::MutexGuard<'static, Option<Block>> {
    BLOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn last_restart() -> Option<Instant> {
    *LAST_RESTART.lock().unwrap_or_else(|e| e.into_inner())
}

fn is_free(waiting: &BTreeSet<String>) -> bool {
    let views = view::running_views();
    let uses = USES.lock().unwrap_or_else(|e| e.into_inner());
    free(&uses, waiting, views, Instant::now())
}

/// What a view that finds no profile says while Chrome is blocked.
pub(crate) fn message() -> Option<&'static str> {
    lock_block().is_some().then_some(BLOCKED)
}

/// Chrome `pid` is blocked (`why`) as `user` asks for profile `dir`: called
/// by `profiles::launch` under its launch lock. Restarted now with that
/// profile when free (Ok), else `BLOCKED`, and restarted once free.
pub(super) fn on_block(
    ud: &Path,
    pid: u32,
    dir: &str,
    url: Option<&str>,
    user: &str,
    why: &str,
) -> Result<(), String> {
    log(&format!(
        "Chrome {pid} blocked ({why}), {dir} asked by {user}"
    ));
    let restart = {
        let mut block = lock_block();
        if block.as_ref().is_none_or(|b| b.pid != pid) {
            *block = Some(Block {
                pid,
                wanted: Vec::new(),
                waiting: BTreeSet::new(),
            });
        }
        let current = block.as_mut().expect("set above");
        current.add(dir, url, user);
        let free = is_free(&current.waiting);
        match action(allowed(), last_restart(), free, Instant::now()) {
            Action::Restart => block.take(),
            Action::Wait => None,
        }
    };
    if let Some(block) = restart {
        match restart_chrome(ud, &block) {
            Ok(()) => return Ok(()),
            Err(e) => {
                log(&format!("not restarted: {e}"));
                lock_block().get_or_insert(block);
            }
        }
    }
    start_waiter(ud.to_path_buf());
    Err(BLOCKED.into())
}

/// Stops Chrome `block.pid` (Claude's only), then starts it again with the
/// profiles asked for meanwhile. Under the launch lock.
fn restart_chrome(ud: &Path, block: &Block) -> Result<(), String> {
    let pid = block.pid;
    // Counted even when refused below: tried again after `RESTART_GAP` only.
    *LAST_RESTART.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
    let args = args_of(pid).ok_or_else(|| format!("process {pid} not found"))?;
    if !is_claude_chrome(&args, ud) {
        return Err(format!("process {pid} is not Claude's Chrome"));
    }
    log(&format!("stopping Chrome {pid}"));
    stop(pid)?;
    if pending_in(ud) {
        let file = ud.join("Local State");
        match std::fs::read_to_string(&file)
            .ok()
            .and_then(|t| clear_restart_flag(&t))
        {
            Some(text) => match std::fs::write(&file, text) {
                Ok(()) => log("restart flag cleared in Local State"),
                Err(e) => log(&format!("restart flag left in Local State: {e}")),
            },
            None => log("restart flag left in Local State: not found once"),
        }
    }
    let mut first = true;
    for wanted in &block.wanted {
        let started = profiles::start(ud, &wanted.dir, wanted.url.as_deref(), !first);
        if let Err(e) = &started {
            log(&format!(
                "{} not started after the restart: {e}",
                wanted.dir
            ));
            if first {
                return started;
            }
        }
        first = false;
    }
    log(&format!(
        "Chrome restarted, {} profile(s) asked",
        block.wanted.len()
    ));
    Ok(())
}

fn signal(name: &str, pid: u32) {
    let _ = Command::new("/bin/kill")
        .args([name, &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn gone_within(pid: u32, wait: Duration) -> bool {
    let deadline = Instant::now() + wait;
    while profiles::is_chrome(pid) {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(STOP_POLL);
    }
    true
}

/// SIGTERM (Chrome shuts down cleanly), SIGKILL after `STOP_WAIT`.
fn stop(pid: u32) -> Result<(), String> {
    signal("-TERM", pid);
    if gone_within(pid, STOP_WAIT) {
        return Ok(());
    }
    log(&format!("Chrome {pid} still there after SIGTERM: killed"));
    signal("-KILL", pid);
    gone_within(pid, KILL_WAIT)
        .then_some(())
        .ok_or_else(|| format!("Chrome {pid} did not stop"))
}

/// Looks at the blocked Chrome every `RETRY_EVERY`: its block over (another
/// Chrome now, or none), it forgets it; free, it restarts it.
fn start_waiter(ud: PathBuf) {
    if WAITER.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || loop {
        std::thread::sleep(RETRY_EVERY);
        let Ok(_launching) = profiles::launching() else {
            WAITER.store(false, Ordering::SeqCst);
            return;
        };
        let current = profiles::chrome_pid(&ud);
        let restart = {
            let mut block = lock_block();
            let Some(b) = block.as_ref() else {
                WAITER.store(false, Ordering::SeqCst);
                return;
            };
            if current != Some(b.pid) {
                log(&format!("Chrome {} gone: block over", b.pid));
                *block = None;
                WAITER.store(false, Ordering::SeqCst);
                return;
            }
            let free = is_free(&b.waiting);
            match action(allowed(), last_restart(), free, Instant::now()) {
                Action::Restart => block.take(),
                Action::Wait => None,
            }
        };
        if let Some(block) = restart {
            if let Err(e) = restart_chrome(&ud, &block) {
                log(&format!("not restarted: {e}"));
                lock_block().get_or_insert(block);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const UD: &str = "/Users/x/Library/Application Support/Arkadia/Chrome";

    #[test]
    fn a_restart_left_in_local_state_is_seen() {
        let stuck = r#"{"browser":{"x":1},"restart":{"in_background_on_shutdown":true,"last_session_on_shutdown":true}}"#;
        assert!(restart_pending(stuck));
        assert!(restart_pending(&format!("\u{feff}{stuck}")));
        assert!(!restart_pending(r#"{"browser":{"x":1}}"#));
        assert!(!restart_pending(
            r#"{"restart":{"last_session_on_shutdown":false}}"#
        ));
        assert!(!restart_pending(
            r#"{"restart":{"last_session_on_shutdown":"true"}}"#
        ));
        assert!(!restart_pending("{"));
        assert!(!restart_pending(""));
    }

    #[test]
    fn a_killed_chrome_s_flag_is_cleared_once_and_only_then() {
        let stuck = r#"{"a":[1.5,"x"],"restart":{"in_background_on_shutdown":true,"last_session_on_shutdown":true}}"#;
        let cleared = clear_restart_flag(stuck).unwrap();
        assert!(!restart_pending(&cleared));
        assert_eq!(cleared, stuck.replace(FLAG_SET, FLAG_CLEARED));
        // Not there, there twice, or not written by Chrome: left alone.
        assert_eq!(clear_restart_flag(r#"{"restart":{}}"#), None);
        assert_eq!(
            clear_restart_flag(&format!("{{{FLAG_SET},\"b\":{{{FLAG_SET}}}}}")),
            None
        );
        assert_eq!(clear_restart_flag(&format!("{{{FLAG_SET}")), None);
    }

    #[test]
    fn a_profile_is_loaded_when_chrome_holds_a_file_of_its_folder() {
        let ud = Path::new(UD);
        let lsof = format!(
            "p74431\nfcwd\nn/\nf12\nn{UD}/OpenCLI/Extension State/LOCK\nf13\nn{UD}/Safe Browsing/x\nf14\nn{UD}/Profile 10/History\n"
        );
        assert!(holds_profile_in(&lsof, ud, "OpenCLI"));
        assert!(holds_profile_in(&lsof, ud, "Profile 10"));
        // Not a prefix of another folder's name.
        assert!(!holds_profile_in(&lsof, ud, "Profile 1"));
        assert!(!holds_profile_in(&lsof, ud, "Profile 2"));
        // Another user data dir's profile of that name.
        let other = "p1\nf3\nn/Users/x/Library/Application Support/Google/Chrome/OpenCLI/LOCK\n";
        assert!(!holds_profile_in(other, ud, "OpenCLI"));
        assert!(!holds_profile_in("", ud, "OpenCLI"));
    }

    #[test]
    fn a_relay_that_loads_nothing_is_a_block() {
        let poll = Duration::from_millis(1);
        // Opened at the third look.
        let mut looks = 0;
        assert!(loaded_within(
            || {
                looks += 1;
                Some(looks >= 3)
            },
            Duration::from_secs(5),
            poll
        ));
        assert_eq!(looks, 3);
        // Never opened: blocked, once the wait is over.
        let started = Instant::now();
        assert!(!loaded_within(
            || Some(false),
            Duration::from_millis(30),
            poll
        ));
        assert!(started.elapsed() >= Duration::from_millis(30));
        // lsof cannot tell: nothing concluded.
        assert!(loaded_within(|| None, Duration::from_secs(5), poll));
    }

    #[test]
    fn only_a_profile_chrome_has_not_opened_is_checked_or_refused() {
        assert_eq!(relay_for(Some(false), false), Relay::Checked);
        assert_eq!(relay_for(Some(false), true), Relay::Refused);
        // Held: its session browses in it, blocked Chrome or not.
        assert_eq!(relay_for(Some(true), true), Relay::Plain);
        assert_eq!(relay_for(Some(true), false), Relay::Plain);
        // lsof cannot tell: nothing concluded.
        assert_eq!(relay_for(None, true), Relay::Plain);
    }

    #[test]
    fn only_claude_s_own_chrome_is_ever_stopped() {
        let ud = Path::new(UD);
        let bin = profiles::CHROME_BIN;
        let ours = format!(
            "{bin} --user-data-dir={UD} --profile-directory=OpenCLI --no-first-run --remote-debugging-port=9333 --no-startup-window"
        );
        assert!(is_claude_chrome(&ours, ud));
        assert!(is_claude_chrome(&format!("{bin} --user-data-dir={UD}"), ud));
        for other in [
            // Alexis's Chrome: no user data dir.
            format!("{bin}"),
            format!("{bin} --restore-last-session"),
            // A helper of Claude's Chrome.
            format!("{bin} Helper --type=renderer --user-data-dir={UD}"),
            format!("{bin} --type=gpu-process --user-data-dir={UD}"),
            // Another user data dir, one that only starts like it.
            format!("{bin} --user-data-dir={UD}2 --no-first-run"),
            format!("{bin} --user-data-dir=/tmp/other"),
            // Not Chrome's binary.
            format!("/bin/zsh -c {bin} --user-data-dir={UD}"),
            String::new(),
        ] {
            assert!(!is_claude_chrome(&other, ud), "{other}");
        }
    }

    #[test]
    fn chrome_is_free_when_no_session_used_it_lately() {
        let now = Instant::now();
        let waiting: BTreeSet<String> = ["pane-a".to_owned()].into();
        let mut uses = BTreeMap::new();
        assert!(free(&uses, &waiting, 0, now));
        // A panel view open on one of its pages.
        assert!(!free(&uses, &waiting, 1, now));
        // The waiting session's own requests count for nothing.
        uses.insert("pane-a".to_owned(), now);
        assert!(free(&uses, &waiting, 0, now));
        // Another session's, or OpenCLI's, within the window: busy.
        uses.insert("opencli".to_owned(), now);
        assert!(!free(&uses, &waiting, 0, now));
        assert!(!free(
            &uses,
            &waiting,
            0,
            now + USE_WINDOW - Duration::from_secs(1)
        ));
        assert!(free(&uses, &waiting, 0, now + USE_WINDOW));
    }

    #[test]
    fn restarts_only_when_allowed_free_and_not_just_done() {
        let now = Instant::now();
        assert_eq!(action(true, None, true, now), Action::Restart);
        assert_eq!(action(true, None, false, now), Action::Wait);
        // The Lab, a debug build.
        assert_eq!(action(false, None, true, now), Action::Wait);
        let just = now - Duration::from_secs(60);
        assert_eq!(action(true, Some(just), true, now), Action::Wait);
        let long_ago = now - RESTART_GAP;
        assert_eq!(action(true, Some(long_ago), true, now), Action::Restart);
    }

    #[test]
    fn a_profile_asked_twice_is_loaded_once_and_its_askers_wait() {
        let mut block = Block {
            pid: 1,
            wanted: Vec::new(),
            waiting: BTreeSet::new(),
        };
        block.add("OpenCLI", None, "opencli");
        block.add("Profile 2", None, "pane-a");
        block.add("OpenCLI", None, "opencli");
        block.add("Profile 2", None, "pane-b");
        let dirs: Vec<_> = block.wanted.iter().map(|w| w.dir.as_str()).collect();
        assert_eq!(dirs, ["OpenCLI", "Profile 2"]);
        assert_eq!(
            block.waiting.iter().map(String::as_str).collect::<Vec<_>>(),
            ["opencli", "pane-a", "pane-b"]
        );
    }

    /// Manual, on the Mac: a throwaway Chrome (its own user data dir and
    /// port, never Claude's), a profile relayed to it seen loaded, its
    /// command line recognised, then stopped and removed.
    /// `cargo test throwaway_chrome_relay -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn throwaway_chrome_relay() {
        let ud = std::env::temp_dir().join(format!("arkadia-stuck-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&ud);
        std::fs::create_dir_all(&ud).unwrap();
        // Through `open`, so that it runs in the GUI session over ssh too.
        let spawn = |dir: &str| {
            let mut data = std::ffi::OsString::from("--user-data-dir=");
            data.push(ud.as_os_str());
            Command::new("/usr/bin/open")
                .args([
                    "-g",
                    "-n",
                    "-a",
                    "/Applications/Google Chrome.app",
                    "--args",
                ])
                .arg(data)
                .args([
                    &format!("--profile-directory={dir}"),
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--remote-debugging-port=9444",
                    "--no-startup-window",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap()
        };
        let mut first = spawn("A");
        let deadline = Instant::now() + Duration::from_secs(15);
        let pid = loop {
            if let Some(pid) = profiles::chrome_pid(&ud) {
                break pid;
            }
            assert!(Instant::now() < deadline, "no lock");
            std::thread::sleep(Duration::from_millis(200));
        };
        std::thread::sleep(Duration::from_secs(2));
        println!("pid {pid}, A held: {:?}", holds_profile(pid, &ud, "A"));
        assert_eq!(holds_profile(pid, &ud, "B"), Some(false));
        let mut relay = spawn("B");
        let loaded = relay_loaded(pid, &ud, "B");
        let _ = relay.wait();
        println!("B loaded by the relay: {loaded}");
        let args = args_of(pid).unwrap();
        println!("ours: {}", is_claude_chrome(&args, &ud));
        assert!(is_claude_chrome(&args, &ud));
        assert!(!is_claude_chrome(
            &args,
            &profiles::user_data_dir().unwrap()
        ));
        stop(pid).unwrap();
        let _ = first.wait();
        let _ = std::fs::remove_dir_all(&ud);
        assert!(loaded);
    }
}
