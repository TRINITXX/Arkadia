//! Claude's own Chrome on the Mac (lot 9c of `docs/portage-mac.md`): a
//! Chrome apart from Alexis's, in `~/Library/Application Support/Arkadia/
//! Chrome`, one profile per Claude account, never a window in front but for
//! a profile's first sign-in. A session of this Mac gets its account's
//! profile started, or made (`session`), and the Mac pairs its own accounts
//! with it (`chrome_pairing::pair_own_account`).
//!
//! Measured on 15/12/2026 (Chrome 159, macOS 27.2): started with
//! `--no-startup-window`, Chrome opens no window and stays behind, and the
//! extension connects. The binary started again with the same
//! `--user-data-dir` and another `--profile-directory` loads that profile in
//! the running Chrome, windowless, and returns at once; a profile already
//! loaded is left as it is. Started with a URL, a window opens in front. A
//! new profile folder whose `Preferences` holds `{"profile":{"name": …}}`
//! before its first load takes that name.
//!
//! The extension keeps `bridgeDeviceId` (the browser's id for Claude Code)
//! and `accountUuid` (the Claude account it is signed in to) in its
//! `chrome.storage.local`: a LevelDB that Chrome holds while the profile
//! runs. A copy is read in a child process of Arkadia's exe (`READ_ARG`), as
//! `chrome_pairing` does: a panic in rusty-leveldb must not take the app down.
//!
//! The page never sends a path, an argument or a command: an email and a
//! name, checked, for a profile folder the app picks itself.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusty_leveldb::{Options, DB};
use serde::Serialize;

use super::stuck;
/// Claude in Chrome's extension id.
pub(crate) const EXTENSION: &str = "fcoeoabgfenejglbffodgkkbkcdhcgfn";
const DEVICE_KEY: &[u8] = b"bridgeDeviceId";
const ACCOUNT_KEY: &[u8] = b"accountUuid";
const READ_ARG: &str = "--read-chrome-store";
/// A child that has not answered by then is killed.
const CHILD_TIMEOUT: Duration = Duration::from_secs(5);
/// Started directly, not through `open`, which would bring it to front.
pub(super) const CHROME_BIN: &str = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
pub(crate) const DEBUG_PORT: u16 = 9333;
/// Where a profile without the extension opens, for its first sign-in.
const STORE_URL: &str = "https://chromewebstore.google.com/detail/fcoeoabgfenejglbffodgkkbkcdhcgfn";
/// The email → profile folder table, in Arkadia's folder.
const TABLE_FILE: &str = "chrome-profiles.json";
/// One window for a profile's sign-in per email in this long, at most.
const REOPEN_GAP: Duration = Duration::from_secs(30 * 60);
/// How long a Chrome just started has to take its lock.
const START_WAIT: Duration = Duration::from_secs(15);

const EMAIL_MIN: usize = 3;
const EMAIL_MAX: usize = 254;
const NAME_MAX: usize = 80;

/// One launch at a time: a second Chrome started before the first holds
/// its lock would fight it for the profiles.
static LAUNCH: Mutex<()> = Mutex::new(());
/// The table is read, changed and written by one setup at a time.
static SETUP: Mutex<()> = Mutex::new(());
/// When each email last had its sign-in window (this process only).
static OPENED: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);
/// Each profile folder's ids as last read (this process only): a read that
/// fails (a copy taken mid-compaction, a child too slow) says nothing about
/// the profile, so its last answer stands.
static KNOWN: Mutex<BTreeMap<String, Ids>> = Mutex::new(BTreeMap::new());

fn log(msg: &str) {
    super::log(&format!("profiles: {msg}"));
}

// ─── Paths ──────────────────────────────────────────────────────────

/// `~/Library/Application Support/Arkadia`.
fn arkadia_dir() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or("dossier personnel introuvable")?;
    Ok(PathBuf::from(home).join("Library/Application Support/Arkadia"))
}

/// Claude's Chrome's `--user-data-dir`.
pub(crate) fn user_data_dir() -> Result<PathBuf, String> {
    Ok(arkadia_dir()?.join("Chrome"))
}

/// A profile folder Chrome makes: `Default` or `Profile <n>`, `n` without a
/// leading zero (`Profile 02` would alias `Profile 2`).
fn is_profile_dir(name: &str) -> bool {
    name == "Default" || profile_number(name).is_some()
}

fn profile_number(name: &str) -> Option<u32> {
    let n = name.strip_prefix("Profile ")?;
    let digits_only = !n.is_empty() && n.len() <= 6 && n.bytes().all(|b| b.is_ascii_digit());
    if !digits_only || n.starts_with('0') {
        return None;
    }
    n.parse().ok()
}

/// The number of a new profile: past every one in use, 2 at least
/// (`Profile 1` is Chrome's first).
fn next_profile_number<'a>(names: impl IntoIterator<Item = &'a str>) -> u32 {
    names
        .into_iter()
        .filter_map(profile_number)
        .max()
        .map_or(2, |n| n.saturating_add(1).max(2))
}

/// The extension's storage folder in profile `dir`.
fn store_of(ud: &Path, dir: &str) -> PathBuf {
    ud.join(dir)
        .join("Local Extension Settings")
        .join(EXTENSION)
}

/// Whether profile `dir` holds the extension's files. Its storage outlives
/// them: on 15/12 Chrome dropped the extension of a profile (after forced
/// quits) and kept its `accountUuid`, read then as signed in.
fn extension_installed(ud: &Path, dir: &str) -> bool {
    std::fs::read_dir(ud.join(dir).join("Extensions").join(EXTENSION))
        .is_ok_and(|mut entries| entries.next().is_some())
}

/// The profile folders of `ud`, in Chrome's order (`Default` first).
fn profile_dirs(ud: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(ud) else {
        return Vec::new();
    };
    let mut dirs: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| is_profile_dir(name))
        .collect();
    dirs.sort_by_key(|name| profile_number(name).unwrap_or(0));
    dirs
}

// ─── Is it running ──────────────────────────────────────────────────

/// The pid in a `SingletonLock` target, `<host>-<pid>` (the host may hold
/// dashes too).
fn lock_pid(target: &str) -> Option<u32> {
    let (host, pid) = target.rsplit_once('-')?;
    if host.is_empty() || pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    pid.parse().ok().filter(|pid| *pid > 0)
}

/// Whether Claude's Chrome runs: its lock names a live Chrome process.
pub(crate) fn running(ud: &Path) -> bool {
    chrome_pid(ud).is_some()
}

/// The pid of Claude's Chrome (its browser process), if it runs.
pub(crate) fn chrome_pid(ud: &Path) -> Option<u32> {
    let target = std::fs::read_link(ud.join("SingletonLock")).ok()?;
    let pid = target.to_str().and_then(lock_pid)?;
    // Live, and still Chrome: a stale lock's pid may have been reused.
    is_chrome(pid).then_some(pid)
}

/// Whether process `pid` lives and is Chrome.
pub(super) fn is_chrome(pid: u32) -> bool {
    Command::new("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .is_ok_and(|out| String::from_utf8_lossy(&out.stdout).contains("Google Chrome"))
}

// ─── Extension storage ──────────────────────────────────────────────

/// What a profile's extension holds.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Ids {
    pub account_uuid: Option<String>,
    pub device_id: Option<String>,
}

/// Claude's ids are lowercase UUIDs: anything else is not one.
pub(crate) fn is_uuid(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => c.is_ascii_digit() || (b'a'..=b'f').contains(c),
        })
}

/// A JSON string holding a UUID, as `chrome.storage` keeps every value.
fn uuid_from(value: &[u8]) -> Option<String> {
    let id: String = serde_json::from_slice(value).ok()?;
    is_uuid(&id).then_some(id)
}

/// A copy of a store in a fresh temp folder, removed when dropped.
struct StoreCopy(PathBuf);

impl Drop for StoreCopy {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Copies the files of `store` but its LOCK (held by Chrome) and its text
/// logs: rusty-leveldb opens the copy, never the folder Chrome writes.
fn copy_store(store: &Path) -> Result<StoreCopy, String> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "arkadia-chrome-store-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("temp folder: {e}"))?;
    let copy = StoreCopy(dir);
    let entries = std::fs::read_dir(store).map_err(|e| format!("extension storage: {e}"))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if matches!(name.to_str(), Some("LOCK" | "LOG" | "LOG.old")) {
            continue;
        }
        if entry.file_type().is_ok_and(|t| t.is_file()) {
            std::fs::copy(entry.path(), copy.0.join(&name))
                .map_err(|e| format!("{}: {e}", name.to_string_lossy()))?;
        }
    }
    Ok(copy)
}

/// The two ids of a store copy.
fn read_ids(store: &Path) -> Result<Ids, String> {
    // A silent log: no LOG file rotated in the folder read.
    let silent = rusty_leveldb::infolog::Logger(Box::new(std::io::sink()));
    let options = Options {
        create_if_missing: false,
        log: Some(Rc::new(RefCell::new(silent))),
        ..Options::default()
    };
    let mut db = DB::open(store, options).map_err(|e| format!("extension storage: {e}"))?;
    let account = db.get(ACCOUNT_KEY);
    let device = db.get(DEVICE_KEY);
    let _ = db.close();
    Ok(Ids {
        account_uuid: account.and_then(|v| uuid_from(&v)),
        device_id: device.and_then(|v| uuid_from(&v)),
    })
}

/// The store copy to read when Arkadia was started as `read_isolated`'s
/// child.
pub fn read_arg() -> Option<PathBuf> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    read_arg_from(&args)
}

fn read_arg_from(args: &[String]) -> Option<PathBuf> {
    match args {
        [flag, dir] if flag == READ_ARG => Some(PathBuf::from(dir)),
        _ => None,
    }
}

/// Child mode, from `main`: prints the store's ids on one line, `-` for one
/// missing.
pub fn run_child(store: &Path) {
    // The panic the child exists for, said to the parent's log.
    std::panic::set_hook(Box::new(|info| {
        println!("err panic: {}", info.to_string().replace('\n', " "));
    }));
    println!(
        "{}",
        match read_ids(store) {
            Ok(ids) => child_line(&ids),
            Err(e) => format!("err {e}"),
        }
    );
}

fn child_line(ids: &Ids) -> String {
    format!(
        "ok {} {}",
        ids.account_uuid.as_deref().unwrap_or("-"),
        ids.device_id.as_deref().unwrap_or("-")
    )
}

fn parse_child(line: &str) -> Option<Result<Ids, String>> {
    if let Some(e) = line.strip_prefix("err ") {
        return Some(Err(e.to_owned()));
    }
    let mut parts = line.strip_prefix("ok ")?.split(' ');
    let account = parts.next()?;
    let device = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let id = |s: &str| -> Option<Option<String>> {
        match s {
            "-" => Some(None),
            s if is_uuid(s) => Some(Some(s.to_owned())),
            _ => None,
        }
    };
    Some(Ok(Ids {
        account_uuid: id(account)?,
        device_id: id(device)?,
    }))
}

/// `read_ids` of a copy of `store`, in a child process.
fn read_isolated(store: &Path) -> Result<Ids, String> {
    let copy = copy_store(store)?;
    let (out, status) = crate::chrome_tab_groups::run_isolated(READ_ARG, &copy.0, CHILD_TIMEOUT)?;
    parse_child(&out).ok_or_else(|| format!("child ended with {status}"))?
}

/// The ids of `dir` after a read: the read's, kept for next time, or the
/// last known when it failed. None: failed, and nothing known yet.
fn settle(known: &mut BTreeMap<String, Ids>, dir: &str, read: Result<Ids, String>) -> Option<Ids> {
    match read {
        Ok(ids) => {
            known.insert(dir.to_owned(), ids.clone());
            Some(ids)
        }
        Err(_) => known.get(dir).cloned(),
    }
}

/// Profile `dir`'s ids, empty when its store has no database yet. None when
/// the store did not read and nothing is known of it: not signed in is not
/// to be assumed.
fn ids_of(ud: &Path, dir: &str) -> Option<Ids> {
    let store = store_of(ud, dir);
    // No extension: not signed in, whatever its storage still says, so
    // setup opens its sign-in window again.
    let read = if !extension_installed(ud, dir) {
        Ok(Ids::default())
    } else if store.join("CURRENT").exists() {
        read_isolated(&store)
    } else {
        Ok(Ids::default())
    };
    if let Err(e) = &read {
        log(&format!("{dir}: {e}"));
    }
    let mut known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    settle(&mut known, dir, read)
}

/// What setup does with a profile, given its ids.
#[derive(Debug, PartialEq)]
enum Step {
    /// Signed in: loaded, windowless.
    Load,
    /// Read, and not signed in: its sign-in window.
    SignIn,
    /// Unread, nothing known: no window, it may well be signed in.
    Nothing,
}

fn step_for(ids: Option<&Ids>) -> Step {
    match ids {
        Some(ids) if ids.account_uuid.is_some() => Step::Load,
        Some(_) => Step::SignIn,
        None => Step::Nothing,
    }
}

// ─── Launch ─────────────────────────────────────────────────────────

/// Chrome's arguments for profile `dir`: windowless, or a window on `url`.
fn chrome_args(ud: &Path, dir: &str, url: Option<&str>) -> Vec<OsString> {
    let mut user_data = OsString::from("--user-data-dir=");
    user_data.push(ud.as_os_str());
    let mut args = vec![
        user_data,
        format!("--profile-directory={dir}").into(),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        // Without these, a Chrome out of sight stops drawing (lot 9).
        "--disable-backgrounding-occluded-windows".into(),
        "--disable-renderer-backgrounding".into(),
        "--disable-background-timer-throttling".into(),
        // No "started debugging this browser" bar when Claude in Chrome
        // attaches: it would shrink the page under a fitted view
        // (`docs/review/volet-chrome.md` « Chrome ouvert par Arkadia »).
        "--silent-debugger-extension-api".into(),
        format!("--remote-debugging-port={DEBUG_PORT}").into(),
    ];
    match url {
        Some(url) => args.push(url.into()),
        None => args.push("--no-startup-window".into()),
    }
    args
}

/// Empties profile `dir`'s saved tab groups, gives it the panel's zoom and
/// marks a crashed last run clean (`chrome_tab_groups`, as pc1 does before
/// it starts a profile of Claude's Chrome): done while the profile is not
/// loaded, the only moment Chrome does not hold its sync store. A loaded
/// profile refuses the child (its `LOCK` is taken, flock and Chrome's fcntl
/// lock exclude each other on macOS: probed 17/12/2026), so a launch that
/// only joins a running Chrome is harmless. Never fails: it is logged.
fn tidy_profile(ud: &Path, dir: &str) {
    match crate::chrome_tab_groups::tidy_isolated(&ud.join(dir)) {
        Ok(t) => {
            let done = t.summary();
            if !done.is_empty() {
                log(&format!("{dir} before launch: {}", done.join(", ")));
            }
        }
        Err(e) => log(&format!("{dir} left as is before launch: {e}")),
    }
}

/// Starts Chrome's binary for profile `dir`, asked by `user` (a pane's key,
/// or OpenCLI). A Chrome stuck mid-restart (`stuck`) is restarted with it
/// when no session uses it, else the error is `stuck::BLOCKED`. Only a
/// profile the running Chrome has not opened is checked (`lsof`): one it
/// holds is relayed as before, whatever was seen of that Chrome.
pub(crate) fn launch(ud: &Path, dir: &str, url: Option<&str>, user: &str) -> Result<(), String> {
    if !Path::new(CHROME_BIN).is_file() {
        return Err("Google Chrome introuvable dans Applications".into());
    }
    let _launching = launching()?;
    let pid = chrome_pid(ud);
    let relay = pid.map_or(stuck::Relay::Plain, |pid| {
        stuck::relay_for(stuck::holds_profile(pid, ud, dir), stuck::seen_blocked(pid))
    });
    if let (Some(pid), stuck::Relay::Refused) = (pid, &relay) {
        return stuck::on_block(ud, pid, dir, url, user, stuck::RELAY_LOST);
    }
    start(ud, dir, url, pid.is_some())?;
    if let (Some(pid), stuck::Relay::Checked) = (pid, &relay) {
        if !stuck::relay_loaded(pid, ud, dir) {
            return stuck::on_block(ud, pid, dir, url, user, &stuck::relay_lost(ud));
        }
    }
    Ok(())
}

/// The launch lock (`LAUNCH`).
pub(super) fn launching() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    LAUNCH.lock().map_err(|e| e.to_string())
}

/// `launch` without its checks, under the launch lock. The Chrome it may
/// start outlives the app: its own process group, no pipe of the app's,
/// waited for on a thread of its own so that it leaves no zombie. A Chrome
/// not yet running (`was_running` false) is waited for until it holds its
/// lock, so that the next launch joins it rather than starting a second
/// one.
pub(super) fn start(
    ud: &Path,
    dir: &str,
    url: Option<&str>,
    was_running: bool,
) -> Result<(), String> {
    tidy_profile(ud, dir);
    let mut command = Command::new(CHROME_BIN);
    command
        .args(chrome_args(ud, dir, url))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Out of the app's group: a signal to the app's group spares Chrome.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut child = command
        .spawn()
        .map_err(|e| format!("Chrome n'a pas pu démarrer : {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    if !was_running {
        let deadline = Instant::now() + START_WAIT;
        while !running(ud) {
            if Instant::now() > deadline {
                log("Chrome has not taken its lock yet");
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
    Ok(())
}

// ─── Table of the Mac's profiles ────────────────────────────────────

/// The email → profile folder table. Missing: empty. An entry that is not
/// a profile folder is skipped; a file that does not read is an error, so
/// that setup never writes over it.
fn parse_table(text: &str) -> Result<BTreeMap<String, String>, String> {
    let value: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("{TABLE_FILE} illisible : {e}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| format!("{TABLE_FILE} illisible : pas un objet"))?;
    Ok(object
        .iter()
        .filter_map(|(email, dir)| {
            let dir = dir.as_str().filter(|d| is_profile_dir(d))?;
            Some((email.to_lowercase(), dir.to_owned()))
        })
        .collect())
}

fn read_table(file: &Path) -> Result<BTreeMap<String, String>, String> {
    match std::fs::read_to_string(file) {
        Ok(text) => parse_table(&text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(format!("{TABLE_FILE} : {e}")),
    }
}

/// Written whole (temp file, then rename), so a reader never sees half.
fn write_table(file: &Path, table: &BTreeMap<String, String>) -> Result<(), String> {
    let text = serde_json::to_string_pretty(table).map_err(|e| e.to_string())?;
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("{TABLE_FILE} : {e}"))?;
    std::fs::rename(&tmp, file).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{TABLE_FILE} : {e}")
    })
}

/// A Claude account's email, as the page sends it.
fn check_email(email: &str) -> Result<(), String> {
    let len = email.chars().count();
    let ok = (EMAIL_MIN..=EMAIL_MAX).contains(&len)
        && email.matches('@').count() == 1
        && !email
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '/' || c == '\\');
    ok.then_some(()).ok_or_else(|| "email invalide".into())
}

/// The profile's name in Chrome.
fn check_name(name: &str) -> Result<(), String> {
    let len = name.chars().count();
    let ok = (1..=NAME_MAX).contains(&len)
        && !name.trim().is_empty()
        && !name.chars().any(char::is_control);
    ok.then_some(())
        .ok_or_else(|| "nom de profil invalide".into())
}

/// A new profile folder, named before Chrome ever loads it.
pub(crate) fn create_profile(ud: &Path, dir: &str, name: &str) -> Result<(), String> {
    let folder = ud.join(dir);
    std::fs::create_dir_all(&folder).map_err(|e| format!("{dir} : {e}"))?;
    let prefs = serde_json::json!({ "profile": { "name": name } }).to_string();
    std::fs::write(folder.join("Preferences"), prefs).map_err(|e| {
        let _ = std::fs::remove_dir_all(&folder);
        format!("{dir} : {e}")
    })
}

/// Whether `email` may have its sign-in window now; if so, it is counted.
fn may_open(opened: &mut HashMap<String, Instant>, email: &str, now: Instant) -> bool {
    if opened
        .get(email)
        .is_some_and(|at| now.duration_since(*at) < REOPEN_GAP)
    {
        return false;
    }
    opened.insert(email.to_owned(), now);
    true
}

// ─── Profile view ───────────────────────────────────────────────────

// Declared with the pairing, which pc1 builds and tests too
// (`chrome_pairing::own_devices`).
pub use crate::chrome_pairing::ProfileView;

impl ProfileView {
    fn new(dir: String, ids: Option<Ids>) -> Self {
        let unread = ids.is_none();
        let ids = ids.unwrap_or_default();
        Self {
            dir,
            account_uuid: ids.account_uuid,
            device_id: ids.device_id,
            unread,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupView {
    pub dir: String,
    pub created: bool,
    pub opened: bool,
}

/// Every profile with the extension's storage, and the ids it holds (or
/// held at its last good read).
pub(crate) fn profiles(ud: &Path) -> Vec<ProfileView> {
    profile_dirs(ud)
        .into_iter()
        .filter(|dir| store_of(ud, dir).is_dir())
        .map(|dir| {
            let ids = ids_of(ud, &dir);
            ProfileView::new(dir, ids)
        })
        .collect()
}

/// The profile folder of `key` (a lowercased email) in the table
/// `table_file` of user data dir `ud`, made (named `name`) when the table
/// has none or its folder was removed; true when made.
fn profile_for(
    ud: &Path,
    table_file: &Path,
    key: &str,
    name: &str,
) -> Result<(String, bool), String> {
    let _setup = SETUP.lock().map_err(|e| e.to_string())?;
    let mut table = read_table(table_file)?;
    match table.get(key).cloned() {
        Some(dir) if ud.join(&dir).is_dir() => Ok((dir, false)),
        // Its folder was removed: made again under the same name.
        Some(dir) => {
            create_profile(ud, &dir, name)?;
            Ok((dir, true))
        }
        None => {
            let in_use = profile_dirs(ud);
            let n = next_profile_number(in_use.iter().chain(table.values()).map(String::as_str));
            let dir = format!("Profile {n}");
            create_profile(ud, &dir, name)?;
            table.insert(key.to_owned(), dir.clone());
            if let Err(e) = write_table(table_file, &table) {
                let _ = std::fs::remove_dir_all(ud.join(&dir));
                return Err(e);
            }
            Ok((dir, true))
        }
    }
}

/// The profile of the account `email`, made if the Mac has none (named
/// `name`), for a session of this Mac whose account has no profile yet
/// (`session`). Signed in: loaded, windowless. Not yet: opened on the
/// extension's page (a window in front), once per 30 min. Unread and
/// unknown: neither, `opened: false`.
pub(crate) fn setup(email: &str, name: &str, user: &str) -> Result<SetupView, String> {
    // The table and the profiles are shared with the daily app; its locks
    // hold within one process only (as `chrome_pairing`, the Lab writes none).
    if crate::lab::LAB {
        return Err("Arkadia Lab ne crée aucun profil du Chrome de Claude".into());
    }
    check_email(email)?;
    check_name(name)?;
    let key = email.to_lowercase();
    let ud = user_data_dir()?;
    let table_file = arkadia_dir()?.join(TABLE_FILE);
    let (dir, created) = profile_for(&ud, &table_file, &key, name)?;

    match step_for(ids_of(&ud, &dir).as_ref()) {
        Step::SignIn => {}
        Step::Load => {
            launch(&ud, &dir, None, user)?;
            return Ok(SetupView {
                dir,
                created,
                opened: false,
            });
        }
        Step::Nothing => {
            return Ok(SetupView {
                dir,
                created,
                opened: false,
            })
        }
    }
    let opened = {
        let mut opened = OPENED.lock().map_err(|e| e.to_string())?;
        may_open(
            opened.get_or_insert_with(HashMap::new),
            &key,
            Instant::now(),
        )
    };
    if opened {
        if let Err(e) = launch(&ud, &dir, Some(STORE_URL), user) {
            // Not opened after all: the next call may try again.
            if let Ok(mut opened) = OPENED.lock() {
                opened.get_or_insert_with(HashMap::new).remove(&key);
            }
            return Err(e);
        }
        // The shell app's native notification is not ported: the window
        // opens in front, and the page hears `opened`.
        log(&format!("{dir}: sign-in window opened"));
    }
    Ok(SetupView {
        dir,
        created,
        opened,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACCOUNT: &str = "0e66a1b2-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
    const DEVICE: &str = "f583e94f-1111-4222-8333-944455556666";

    fn temp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "arkadia-mac-test-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_profile_without_the_extension_s_files_is_not_installed() {
        let ud = temp_dir("ext");
        assert!(!extension_installed(&ud, "Profile 1"));
        let ext = ud.join("Profile 1").join("Extensions").join(EXTENSION);
        std::fs::create_dir_all(&ext).unwrap();
        // Its folder left empty: still gone.
        assert!(!extension_installed(&ud, "Profile 1"));
        std::fs::create_dir_all(ext.join("1.0.112_0")).unwrap();
        assert!(extension_installed(&ud, "Profile 1"));
        assert!(!extension_installed(&ud, "Profile 2"));
        let _ = std::fs::remove_dir_all(&ud);
    }

    #[test]
    fn checks_the_email_and_the_name() {
        assert!(check_email("rotoloalexis@gmail.com").is_ok());
        assert!(check_email("a@b").is_ok());
        assert!(check_email(&format!("{}@b.fr", "a".repeat(249))).is_ok());
        for bad in [
            "",
            "ab",
            "a@",
            "ab.fr",
            "a@b@c",
            "a b@c.fr",
            "a@c.fr\n",
            "a\u{7}@c.fr",
            "../x@c.fr",
            "a\\b@c.fr",
            "a\u{a0}@c.fr",
        ] {
            assert!(check_email(bad).is_err(), "{bad:?}");
        }
        assert!(check_email(&format!("{}@b.fr", "a".repeat(250))).is_err());

        assert!(check_name("Minifashion").is_ok());
        assert!(check_name("rotoloalexis@ (claude)").is_ok());
        assert!(check_name(&"é".repeat(NAME_MAX)).is_ok());
        assert!(check_name("").is_err());
        assert!(check_name("  ").is_err());
        assert!(check_name("a\nb").is_err());
        assert!(check_name(&"é".repeat(NAME_MAX + 1)).is_err());
    }

    #[test]
    fn knows_chrome_s_profile_folders() {
        for ok in ["Default", "Profile 1", "Profile 12", "Profile 999999"] {
            assert!(is_profile_dir(ok), "{ok}");
        }
        for bad in [
            "",
            "Profile",
            "Profile ",
            "Profile 0",
            "Profile 02",
            "Profile 1x",
            "Profile -1",
            "Profile 1234567",
            "profile 1",
            "System Profile",
            "Guest Profile",
            "../Profile 1",
            "Profile 1/..",
        ] {
            assert!(!is_profile_dir(bad), "{bad}");
        }
    }

    #[test]
    fn a_new_profile_goes_past_every_one_in_use() {
        assert_eq!(next_profile_number([]), 2);
        assert_eq!(next_profile_number(["Default"]), 2);
        assert_eq!(next_profile_number(["Profile 1"]), 2);
        assert_eq!(
            next_profile_number(["Profile 1", "Profile 3", "Default"]),
            4
        );
        assert_eq!(next_profile_number(["Profile 99", "Profile 1"]), 100);
        assert_eq!(next_profile_number(["Profile 05", "Profile 1"]), 2);
    }

    #[test]
    fn lists_profile_folders_in_chrome_s_order() {
        let ud = temp_dir("ud");
        for dir in ["Profile 10", "Default", "Profile 2", "System Profile"] {
            std::fs::create_dir_all(ud.join(dir)).unwrap();
        }
        std::fs::write(ud.join("Profile 3"), "a file").unwrap();
        assert_eq!(profile_dirs(&ud), ["Default", "Profile 2", "Profile 10"]);
        let _ = std::fs::remove_dir_all(ud);
        assert!(profile_dirs(Path::new("/nonexistent/arkadia")).is_empty());
    }

    #[test]
    fn reads_the_pid_of_chrome_s_lock() {
        assert_eq!(lock_pid("mac.home-75300"), Some(75300));
        assert_eq!(lock_pid("my-mac.local-42"), Some(42));
        assert_eq!(lock_pid("mac.home-"), None);
        assert_eq!(lock_pid("-42"), None);
        assert_eq!(lock_pid("mac.home-0"), None);
        assert_eq!(lock_pid("mac.home-4x2"), None);
        assert_eq!(lock_pid("mac.home-+42"), None);
        assert_eq!(lock_pid("mac.home"), None);
        assert_eq!(lock_pid("mac.home-99999999999"), None);
    }

    #[test]
    fn reads_the_table_and_skips_what_is_not_a_profile() {
        let table = parse_table(
            "\u{feff}{\"A@B.fr\":\"Profile 2\",\"c@d.fr\":\"../x\",\"e@f.fr\":3,\"g@h.fr\":\"Default\"}",
        )
        .unwrap();
        assert_eq!(
            table.into_iter().collect::<Vec<_>>(),
            [
                ("a@b.fr".to_owned(), "Profile 2".to_owned()),
                ("g@h.fr".to_owned(), "Default".to_owned()),
            ]
        );
        assert!(parse_table("[]").is_err());
        assert!(parse_table("{").is_err());

        let dir = temp_dir("table");
        let file = dir.join(TABLE_FILE);
        assert_eq!(read_table(&file), Ok(BTreeMap::new()));
        let mut table = BTreeMap::new();
        table.insert("a@b.fr".to_owned(), "Profile 4".to_owned());
        write_table(&file, &table).unwrap();
        assert_eq!(read_table(&file), Ok(table));
        assert!(!file.with_extension("json.tmp").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_account_s_profile_is_made_once_past_those_in_use() {
        let ud = temp_dir("made");
        let table = ud.join(TABLE_FILE);
        // Alexis's own profile, made by hand, out of the table.
        std::fs::create_dir_all(ud.join("Profile 1")).unwrap();
        let made = profile_for(&ud, &table, "a@b.fr", "a@b.fr (claude)").unwrap();
        assert_eq!(made, ("Profile 2".to_owned(), true));
        assert_eq!(read_table(&table).unwrap()["a@b.fr"], "Profile 2");
        let prefs: serde_json::Value =
            serde_json::from_slice(&std::fs::read(ud.join("Profile 2/Preferences")).unwrap())
                .unwrap();
        assert_eq!(prefs["profile"]["name"], "a@b.fr (claude)");
        // Asked again: the same folder, left as it is.
        assert_eq!(
            profile_for(&ud, &table, "a@b.fr", "other").unwrap(),
            ("Profile 2".to_owned(), false)
        );
        // Another account: past every folder and entry.
        assert_eq!(
            profile_for(&ud, &table, "c@d.fr", "c@d.fr").unwrap(),
            ("Profile 3".to_owned(), true)
        );
        // Its folder removed: made again under the same name.
        std::fs::remove_dir_all(ud.join("Profile 2")).unwrap();
        assert_eq!(
            profile_for(&ud, &table, "a@b.fr", "a@b.fr (claude)").unwrap(),
            ("Profile 2".to_owned(), true)
        );
        // A table that does not read is never written over.
        std::fs::write(&table, "{").unwrap();
        assert!(profile_for(&ud, &table, "e@f.fr", "e@f.fr").is_err());
        assert!(!ud.join("Profile 4").exists());
        let _ = std::fs::remove_dir_all(ud);
    }

    #[test]
    fn a_new_profile_is_named_before_chrome_loads_it() {
        let ud = temp_dir("named");
        create_profile(&ud, "Profile 2", "Minifashion « test »").unwrap();
        let prefs: serde_json::Value =
            serde_json::from_slice(&std::fs::read(ud.join("Profile 2/Preferences")).unwrap())
                .unwrap();
        assert_eq!(prefs["profile"]["name"], "Minifashion « test »");
        let _ = std::fs::remove_dir_all(ud);
    }

    #[test]
    fn one_sign_in_window_per_email_in_half_an_hour() {
        let mut opened = HashMap::new();
        let t0 = Instant::now();
        assert!(may_open(&mut opened, "a@b.fr", t0));
        assert!(!may_open(
            &mut opened,
            "a@b.fr",
            t0 + Duration::from_secs(29 * 60)
        ));
        assert!(may_open(
            &mut opened,
            "c@d.fr",
            t0 + Duration::from_secs(60)
        ));
        assert!(may_open(&mut opened, "a@b.fr", t0 + REOPEN_GAP));
    }

    #[test]
    fn chrome_starts_windowless_unless_for_a_sign_in() {
        let ud = Path::new("/Users/x/Library/Application Support/Arkadia/Chrome");
        let args = chrome_args(ud, "Profile 2", None);
        assert_eq!(
            args,
            [
                "--user-data-dir=/Users/x/Library/Application Support/Arkadia/Chrome",
                "--profile-directory=Profile 2",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-backgrounding-occluded-windows",
                "--disable-renderer-backgrounding",
                "--disable-background-timer-throttling",
                "--silent-debugger-extension-api",
                "--remote-debugging-port=9333",
                "--no-startup-window",
            ]
        );
        let args = chrome_args(ud, "Profile 2", Some(STORE_URL));
        assert_eq!(args.last().unwrap(), STORE_URL);
        assert!(!args.iter().any(|a| a == "--no-startup-window"));
    }

    #[test]
    fn child_mode_needs_the_flag_and_a_folder() {
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            read_arg_from(&args(&[READ_ARG, "/tmp/s"])),
            Some(PathBuf::from("/tmp/s"))
        );
        assert_eq!(read_arg_from(&args(&[READ_ARG])), None);
        assert_eq!(read_arg_from(&args(&["--voice-capture", "/tmp/s"])), None);
    }

    fn store_with(entries: &[(&[u8], &[u8])]) -> PathBuf {
        let dir = temp_dir("store");
        let mut db = DB::open(&dir, Options::default()).unwrap();
        db.put(b"other", b"{\"x\":1}").unwrap();
        for (key, value) in entries {
            db.put(key, value).unwrap();
        }
        // Into a table file, as Chrome leaves it.
        db.flush().unwrap();
        db.close().unwrap();
        dir
    }

    #[test]
    fn reads_both_ids_from_a_copy_of_the_extension_storage() {
        let account = format!("\"{ACCOUNT}\"");
        let device = format!("\"{DEVICE}\"");
        let store = store_with(&[
            (ACCOUNT_KEY, account.as_bytes()),
            (DEVICE_KEY, device.as_bytes()),
        ]);
        let copy = copy_store(&store).unwrap();
        assert_eq!(
            read_ids(&copy.0),
            Ok(Ids {
                account_uuid: Some(ACCOUNT.to_owned()),
                device_id: Some(DEVICE.to_owned()),
            })
        );
        let copied = copy.0.clone();
        drop(copy);
        assert!(!copied.exists());
        let _ = std::fs::remove_dir_all(store);

        // Not connected: the device id alone. Uppercase is no id.
        let upper = format!("\"{}\"", ACCOUNT.to_uppercase());
        let store = store_with(&[
            (ACCOUNT_KEY, upper.as_bytes()),
            (DEVICE_KEY, device.as_bytes()),
        ]);
        assert_eq!(
            read_ids(&store),
            Ok(Ids {
                account_uuid: None,
                device_id: Some(DEVICE.to_owned()),
            })
        );
        let _ = std::fs::remove_dir_all(store);
        let store = store_with(&[]);
        assert_eq!(read_ids(&store), Ok(Ids::default()));
        let _ = std::fs::remove_dir_all(store);
    }

    #[test]
    fn reads_the_childs_answer() {
        let both = Ids {
            account_uuid: Some(ACCOUNT.to_owned()),
            device_id: Some(DEVICE.to_owned()),
        };
        assert_eq!(parse_child(&child_line(&both)), Some(Ok(both)));
        let device_only = Ids {
            account_uuid: None,
            device_id: Some(DEVICE.to_owned()),
        };
        assert_eq!(
            parse_child(&child_line(&device_only)),
            Some(Ok(device_only))
        );
        assert_eq!(parse_child("ok - -"), Some(Ok(Ids::default())));
        assert_eq!(parse_child("err panic: x"), Some(Err("panic: x".into())));
        assert_eq!(parse_child(&format!("ok {ACCOUNT}")), None);
        assert_eq!(parse_child(&format!("ok NOPE {DEVICE}")), None);
        assert_eq!(parse_child(&format!("ok - {DEVICE} x")), None);
        assert_eq!(parse_child("none"), None);
        assert_eq!(parse_child(""), None);
    }

    #[test]
    fn a_failed_read_keeps_the_last_ids_and_never_means_signed_out() {
        let signed = Ids {
            account_uuid: Some(ACCOUNT.to_owned()),
            device_id: Some(DEVICE.to_owned()),
        };
        let mut known = BTreeMap::new();
        // Nothing known: unread, not "not signed in".
        assert_eq!(
            settle(&mut known, "Profile 2", Err("timed out".into())),
            None
        );
        assert_eq!(
            settle(&mut known, "Profile 2", Ok(signed.clone())),
            Some(signed.clone())
        );
        assert_eq!(
            settle(&mut known, "Profile 2", Err("panic: x".into())),
            Some(signed.clone())
        );
        // Per folder: another profile's ids are not borrowed.
        assert_eq!(settle(&mut known, "Profile 3", Err("x".into())), None);
        // A good read that finds no account replaces what was known.
        assert_eq!(
            settle(&mut known, "Profile 2", Ok(Ids::default())),
            Some(Ids::default())
        );
        assert_eq!(
            settle(&mut known, "Profile 2", Err("x".into())),
            Some(Ids::default())
        );
    }

    #[test]
    fn an_unread_profile_is_said_so_and_left_alone() {
        let signed = Ids {
            account_uuid: Some(ACCOUNT.to_owned()),
            device_id: Some(DEVICE.to_owned()),
        };
        let views = vec![
            ProfileView::new("Profile 1".into(), Some(signed.clone())),
            ProfileView::new("Profile 2".into(), None),
            ProfileView::new("Profile 3".into(), Some(Ids::default())),
        ];
        let seen: Vec<_> = views
            .iter()
            .map(|v| {
                let ids = (v.account_uuid.as_deref(), v.device_id.as_deref());
                (v.dir.as_str(), ids, v.unread)
            })
            .collect();
        assert_eq!(
            seen,
            [
                ("Profile 1", (Some(ACCOUNT), Some(DEVICE)), false),
                ("Profile 2", (None, None), true),
                ("Profile 3", (None, None), false),
            ]
        );

        assert_eq!(step_for(Some(&signed)), Step::Load);
        assert_eq!(step_for(Some(&Ids::default())), Step::SignIn);
        // No sign-in window over a profile that may well be signed in.
        assert_eq!(step_for(None), Step::Nothing);
    }

    /// Manual, read-only: the ids of the Mac's real profiles, from copies.
    /// `cargo test real_mac_profile_ids -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_mac_profile_ids() {
        let ud = user_data_dir().unwrap();
        println!("running: {}", running(&ud));
        for dir in profile_dirs(&ud) {
            let store = store_of(&ud, &dir);
            if !store.is_dir() {
                continue;
            }
            let read = copy_store(&store).and_then(|copy| read_ids(&copy.0));
            println!("{dir}: {read:?}");
        }
    }
}
