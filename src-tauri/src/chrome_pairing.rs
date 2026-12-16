//! Keeps each Claude account's Claude in Chrome pairing on the browser of
//! the machine its sessions run on (Alexis's choice of 16/12/2026, lot 9 of
//! `docs/portage-mac.md`, replacing « the Mac's Chrome while he is in front
//! of it »):
//! - on pc1, every account is paired with its Chrome profile of pc1, which
//!   holds his passwords and sign-ins, whether he is at the Mac or not
//!   (`reconcile`);
//! - on the Mac, each account is paired with its profile of Claude's Chrome
//!   there, by the Mac itself (`pair_own_account` before a session's Chrome
//!   call, `spawn_at_startup` for every account). pc1 no longer decides for
//!   the Mac.
//!
//! Measured on 15/12/2026 (Claude Code 2.1.347): a session takes its browser
//! from `chromeExtension.pairedDeviceId` of its account's `.claude.json` at
//! its FIRST Chrome call, and keeps it after. With the paired browser absent
//! and two browsers connected, Claude must ask; there is no fallback. So the
//! pairing is set before a session's first call: at startup and in each
//! Chrome request of the account. An account of pc1 still paired with the
//! Mac's browser (the choice of 15/12) comes back at the first of them, once
//! its pc1 browser's id is known; until then nothing is written.
//!
//! Claude Code writes `.claude.json` under a lock, the DIRECTORY
//! `<file>.lock` (proper-lockfile style), then a temp file and a rename:
//! Arkadia takes the same lock and never removes one it did not create.
//!
//! A browser's id is the extension's `bridgeDeviceId`, kept in its
//! `chrome.storage.local`: a LevelDB that Chrome holds (LOCK) while the
//! profile runs, the value in a compressed block. A copy is read, in a child
//! process of the same exe (`READ_ARG`), as `chrome_tab_groups` does: a
//! panic in rusty-leveldb must not take Arkadia down (`panic = "abort"`).
//!
//! Arkadia Lab writes no pairing: it shares these files with the daily app.
//! Nor does it want another one than the file's (`Facts::as_held`): its chat
//! server would switch to it.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusty_leveldb::{Options, DB};
use serde::Serialize;
use serde_json::{json, Value};

/// Claude in Chrome, as Chrome names its folders.
const EXTENSION: &str = "fcoeoabgfenejglbffodgkkbkcdhcgfn";
/// The extension's key for its browser's id in `chrome.storage.local`.
const DEVICE_KEY: &[u8] = b"bridgeDeviceId";
const READ_ARG: &str = "--read-bridge-id";
/// The store is a few KB: a child still running after this is stuck.
const CHILD_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a profile found without a browser id is not read again: a
/// profile whose extension never ran would start a child on each request.
const MISS_TTL: Duration = Duration::from_secs(60);
/// How long a profile's browser id is trusted. An extension reinstalled
/// gets a new id, while the pairing still holds the old one, written by
/// Arkadia itself: `suspect` cannot see it, so Arkadia would keep pairing
/// the account with a browser that no longer exists (review of 15/12/2026).
const ID_TTL: Duration = Duration::from_secs(10 * 60);
/// How long a Chrome request waits for its account's reconcile: the hook
/// opens Chrome by itself after 12 s without an answer.
const REQUEST_BUDGET: Duration = Duration::from_secs(4);
const STARTUP_DELAY: Duration = Duration::from_secs(10);

/// One reconcile at a time: two must never race on the same file.
static RECONCILE: Mutex<()> = Mutex::new(());
/// pc1 profile folder -> its browser's id. Read again after `ID_TTL`, or
/// sooner when the pairing file disagrees with it (extension reinstalled),
/// and a miss again after `MISS_TTL`.
static PC1_IDS: Mutex<BTreeMap<String, Known>> = Mutex::new(BTreeMap::new());

fn log(msg: &str) {
    crate::popup::log_line(&format!("[chrome] {msg}"));
}

/// The start of a device id, enough to follow it in the log.
fn short(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

/// The browser an account's sessions are paired with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Target {
    Pc1,
    Mac,
}

impl Target {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Target::Pc1 => "pc1",
            Target::Mac => "mac",
        }
    }
}

/// What a Chrome request of pc1 is told about its account. Its target is
/// always pc1 (16/12/2026): a session there takes pc1's Chrome.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Routed {
    /// The browser Arkadia wants the account on, its pc1 profile's, when
    /// known: a chat switches to it when it may (9b).
    pub wanted: Option<String>,
}

/// Whether a Chrome request of pc1 runs the pc1 window flow (launch,
/// steer): always, but for a session that says it keeps the Mac's Chrome
/// for this call (a terminal engaged there for its whole session, a chat
/// that used it under 2 min ago, before 16/12/2026's change).
pub(crate) fn runs_pc1_window(engaged: Option<&str>) -> bool {
    engaged != Some("mac")
}

/// Claude in Chrome's ids are lowercase UUIDs: anything else is not one.
fn is_device_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => c.is_ascii_digit() || (b'a'..=b'f').contains(c),
        })
}

// ─── pc1 browser ids ────────────────────────────────────────────────

/// The extension's storage folder in pc1 profile folder `dir`.
fn store_of(dir: &str) -> Option<PathBuf> {
    Some(
        crate::chrome_profile::profile_path(dir)?
            .join("Local Extension Settings")
            .join(EXTENSION),
    )
}

/// A pc1 profile's browser id as last read.
#[derive(Debug, Clone, PartialEq)]
enum Known {
    /// Read at that instant.
    Id(String, Instant),
    /// None found then: the extension never ran in the profile.
    Missing(Instant),
}

/// What the cache answers without reading: Some(id or None), or None when
/// the store must be read.
fn from_cache(known: Option<&Known>, now: Instant) -> Option<Option<String>> {
    match known? {
        Known::Id(id, at) if now.duration_since(*at) < ID_TTL => Some(Some(id.clone())),
        Known::Missing(at) if now.duration_since(*at) < MISS_TTL => Some(None),
        _ => None,
    }
}

/// The id last read, however old: what a failed read falls back to.
fn last_id(known: Option<&Known>) -> Option<String> {
    match known? {
        Known::Id(id, _) => Some(id.clone()),
        Known::Missing(_) => None,
    }
}

fn cached_pc1(dir: &str) -> Option<Option<String>> {
    from_cache(
        PC1_IDS.lock().unwrap_or_else(|e| e.into_inner()).get(dir),
        Instant::now(),
    )
}

/// The browser id of pc1 profile folder `dir`, None when the extension
/// never ran there or the read failed (tried again next time). `fresh`:
/// read again whatever the cache says. A failed read keeps the id last
/// read, out of date or not, and leaves the cache as it was.
fn pc1_device_of(dir: &str, fresh: bool) -> Option<String> {
    let (cached, last) = {
        let ids = PC1_IDS.lock().unwrap_or_else(|e| e.into_inner());
        let known = ids.get(dir);
        (from_cache(known, Instant::now()), last_id(known))
    };
    if let (false, Some(answer)) = (fresh, cached) {
        return answer;
    }
    let store = store_of(dir)?;
    let read = if store.join("CURRENT").exists() {
        read_isolated(&store)
    } else {
        Ok(None)
    };
    let known = match read {
        Ok(Some(id)) => Known::Id(id, Instant::now()),
        Ok(None) => Known::Missing(Instant::now()),
        Err(e) => {
            log(&format!("browser id of {dir} unread: {e}"));
            return last;
        }
    };
    let id = last_id(Some(&known));
    PC1_IDS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(dir.to_owned(), known);
    id
}

/// Whether a cached pc1 id may be stale: the account's pairing holds
/// another id (the extension reinstalled gets a new id). Only then is the
/// store read again before writing.
fn suspect(cached: Option<&str>, current: Option<&str>) -> bool {
    match (cached, current) {
        (Some(cached), Some(current)) => cached != current,
        _ => false,
    }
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
        "arkadia-bridge-{}-{}",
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

/// `bridgeDeviceId` of a store copy: a JSON string, as `chrome.storage`
/// keeps every value.
pub(crate) fn read_bridge_id(store: &Path) -> Result<Option<String>, String> {
    // A silent log: no LOG file rotated in the folder read.
    let silent = rusty_leveldb::infolog::Logger(Box::new(std::io::sink()));
    let options = Options {
        create_if_missing: false,
        log: Some(Rc::new(RefCell::new(silent))),
        ..Options::default()
    };
    let mut db = DB::open(store, options).map_err(|e| format!("extension storage: {e}"))?;
    let value = db.get(DEVICE_KEY);
    let _ = db.close();
    Ok(value.and_then(|v| device_id_from(&v)))
}

fn device_id_from(value: &[u8]) -> Option<String> {
    let id: String = serde_json::from_slice(value).ok()?;
    is_device_id(&id).then_some(id)
}

/// The store copy to read when Arkadia was started as `read_isolated`'s child.
pub fn read_arg() -> Option<PathBuf> {
    match std::env::args().skip(1).collect::<Vec<_>>().as_slice() {
        [flag, dir] if flag == READ_ARG => Some(PathBuf::from(dir)),
        _ => None,
    }
}

/// Child mode, from `main`: prints the store's browser id on one line.
pub fn run_child(store: &Path) {
    // The panic the child exists for, said to the parent's log.
    std::panic::set_hook(Box::new(|info| {
        println!("err panic: {}", info.to_string().replace('\n', " "));
    }));
    println!(
        "{}",
        match read_bridge_id(store) {
            Ok(Some(id)) => format!("ok {id}"),
            Ok(None) => "none".to_owned(),
            Err(e) => format!("err {e}"),
        }
    );
}

/// `read_bridge_id` of a copy of `store`, in a child process.
fn read_isolated(store: &Path) -> Result<Option<String>, String> {
    let copy = copy_store(store)?;
    let (out, status) = crate::chrome_tab_groups::run_isolated(READ_ARG, &copy.0, CHILD_TIMEOUT)?;
    parse_child(&out).ok_or_else(|| format!("child ended with {status}"))?
}

fn parse_child(line: &str) -> Option<Result<Option<String>, String>> {
    if line == "none" {
        return Some(Ok(None));
    }
    if let Some(e) = line.strip_prefix("err ") {
        return Some(Err(e.to_owned()));
    }
    let id = line.strip_prefix("ok ")?;
    is_device_id(id).then(|| Ok(Some(id.to_owned())))
}

// ─── Pairing write ──────────────────────────────────────────────────

/// What `write_pairing` found.
#[derive(Debug, PartialEq)]
enum Paired {
    /// The file already held the id.
    Already,
    Written,
    /// No file: an account never signed in. Left alone.
    Absent,
}

/// Points `file`'s pairing at `device_id`. Read first without the lock:
/// Claude Code's lock (`claude_config`), waited for `wait` at most, is only
/// taken for a write. Every other key stays, `pairedDeviceName` included.
fn write_pairing(file: &Path, device_id: &str, wait: Duration) -> Result<Paired, String> {
    if !file.exists() {
        return Ok(Paired::Absent);
    }
    let current = crate::claude_config::read(file);
    if current
        .as_ref()
        .and_then(crate::claude_config::paired_device)
        == Some(device_id)
    {
        return Ok(Paired::Already);
    }
    crate::claude_config::with_claude_lock(file, wait, || pair_locked(file, device_id))?
}

/// `write_pairing` once the lock is held: the file is read again, as
/// Claude Code may have rewritten it meanwhile.
fn pair_locked(file: &Path, device_id: &str) -> Result<Paired, String> {
    let Some(raw) = crate::durable_file::read_whole(file).map_err(|e| e.to_string())? else {
        return Ok(Paired::Absent);
    };
    let mut json: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("does not parse, left alone: {e}"))?;
    let Some(root) = json.as_object_mut() else {
        return Err("not an object, left alone".into());
    };
    let extension = root.entry("chromeExtension").or_insert_with(|| json!({}));
    if extension.is_null() {
        *extension = json!({});
    }
    let Some(extension) = extension.as_object_mut() else {
        return Err("chromeExtension is not an object, left alone".into());
    };
    if extension.get("pairedDeviceId").and_then(Value::as_str) == Some(device_id) {
        return Ok(Paired::Already);
    }
    extension.insert("pairedDeviceId".into(), json!(device_id));
    // Claude Code's own layout: two-space indent.
    let text = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    crate::durable_file::write_whole(file, text).map_err(|e| e.to_string())?;
    Ok(Paired::Written)
}

// ─── Reconcile ──────────────────────────────────────────────────────

/// What an account's pairing is decided from, all read without a lock.
struct Facts {
    file: Option<PathBuf>,
    /// The account's email, else its id: for the log.
    who: String,
    /// The id its pairing holds now.
    current: Option<String>,
}

fn facts(account: &str) -> Facts {
    let file = crate::accounts::claude_json_of(account);
    let email = crate::accounts::account_email(account).map(|e| e.trim().to_lowercase());
    let current = file
        .as_deref()
        .and_then(crate::claude_config::read)
        .and_then(|json| crate::claude_config::paired_device(&json).map(str::to_owned));
    Facts {
        file,
        who: email.unwrap_or_else(|| account.to_owned()),
        current,
    }
}

impl Facts {
    /// Arkadia Lab's answer: wanted as the file holds it. Told another one,
    /// its chat server would `selectChromeBrowser` it and Claude Code would
    /// rewrite the pairing: the Lab would write it after all (15/12/2026).
    fn as_held(&self) -> Routed {
        Routed {
            wanted: self.current.clone(),
        }
    }
}

/// Sets account `account`'s pairing to its pc1 profile's browser, forced
/// back even when it was paired elsewhere, the Mac's Chrome included
/// (Alexis, 15/12 and 16/12/2026). Never fails: a write that fails is logged
/// and left to the next reconcile. The Lab reads, never writes.
pub(crate) fn reconcile(account: &str) -> Routed {
    // The daily app keeps these files: nothing to read in a store either.
    if crate::lab::LAB {
        return facts(account).as_held();
    }
    let _one = RECONCILE.lock().unwrap_or_else(|e| e.into_inner());
    let facts = facts(account);
    let dir = crate::chrome_profile::profile_dir_for_account(account);
    let was_cached = dir.as_deref().and_then(cached_pc1).flatten();
    let mut pc1 = dir.as_deref().and_then(|d| pc1_device_of(d, false));
    if let Some(dir) = dir.as_deref() {
        if suspect(was_cached.as_deref(), facts.current.as_deref()) {
            pc1 = pc1_device_of(dir, true);
        }
    }
    pair_with(&facts, pc1.as_deref())
}

/// `reconcile` once the account's pc1 browser is known (or not): the
/// pairing written to it. Unknown, nothing is written: the next pass pairs it
/// once known.
fn pair_with(facts: &Facts, pc1: Option<&str>) -> Routed {
    let Some(pc1) = pc1 else {
        return Routed { wanted: None };
    };
    let wanted = Routed {
        wanted: Some(pc1.to_owned()),
    };
    let Some(file) = facts.file.as_deref() else {
        return wanted;
    };
    match write_pairing(file, pc1, crate::claude_config::LOCK_WAIT) {
        Ok(Paired::Written) => log(&format!("pairing {} -> {} (pc1)", facts.who, short(pc1))),
        Ok(_) => {}
        Err(e) => log(&format!(
            "pairing {} -> {} (pc1) not written: {e}",
            facts.who,
            short(pc1)
        )),
    }
    wanted
}

/// `reconcile` for a Chrome request: waited for `REQUEST_BUDGET` at most,
/// then answered from the ids known, while it finishes. The Lab answers the
/// file at once (`Facts::as_held`).
pub(crate) fn reconcile_for_request(account: &str) -> Routed {
    if crate::lab::LAB {
        return facts(account).as_held();
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let id = account.to_owned();
    std::thread::spawn(move || {
        let _ = tx.send(reconcile(&id));
    });
    rx.recv_timeout(REQUEST_BUDGET).unwrap_or_else(|_| {
        log(&format!("pairing of {account}: not settled in time"));
        let wanted = crate::chrome_profile::profile_dir_for_account(account)
            .and_then(|dir| cached_pc1(&dir))
            .flatten();
        Routed { wanted }
    })
}

/// The account whose `.claude.json` is signed in as `email`.
pub(crate) fn account_of_email(email: &str) -> Option<String> {
    crate::accounts::account_ids().into_iter().find(|id| {
        crate::accounts::account_email(id).is_some_and(|e| e.eq_ignore_ascii_case(email.trim()))
    })
}

/// Every account of the registry, one after the other. The Mac is told
/// nothing: it pairs its own accounts (`pair_own_account`).
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub(crate) fn reconcile_all() {
    for account in crate::accounts::account_ids() {
        reconcile(&account);
    }
}

/// `oauthAccount.accountUuid` of a `.claude.json`, lowercased, when it is
/// one.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn account_uuid_of(json: &Value) -> Option<String> {
    let uuid = json
        .get("oauthAccount")?
        .get("accountUuid")?
        .as_str()?
        .trim()
        .to_lowercase();
    is_device_id(&uuid).then_some(uuid)
}

// ─── The Mac's own accounts (unified app) ───────────────────────────

/// A profile of Claude's Chrome of the Mac, as `mac_chrome::profiles` reads
/// it (macOS only); declared here so pc1 builds and tests `own_devices`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone)]
pub struct ProfileView {
    pub dir: String,
    pub account_uuid: Option<String>,
    pub device_id: Option<String>,
    /// Its store did not read and nothing is known of it: both ids null,
    /// which says nothing.
    pub unread: bool,
}

/// Points each `.claude.json` of `files` whose account `wanted` names
/// (accountUuid -> browser id) at its browser; the others are left alone.
/// The files written, with their new browser.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn pair_files(files: &[PathBuf], wanted: &BTreeMap<String, String>) -> Vec<(PathBuf, String)> {
    let mut written = Vec::new();
    for file in files {
        let Some(uuid) = crate::claude_config::read(file).and_then(|json| account_uuid_of(&json))
        else {
            continue;
        };
        let Some(device) = wanted.get(&uuid) else {
            continue;
        };
        match write_pairing(file, device, crate::claude_config::LOCK_WAIT) {
            Ok(Paired::Written) => written.push((file.clone(), device.clone())),
            Ok(_) => {}
            Err(e) => log(&format!(
                "{}: pairing -> {} not written: {e}",
                file.display(),
                short(device)
            )),
        }
    }
    written
}

/// accountUuid -> browser of each profile of Claude's Chrome of the Mac
/// signed in to an account with its browser id known. Two profiles on one
/// account (decision 4 says it must not happen): the first stays, as
/// `mac_chrome::session` starts it, even without an id yet.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn own_devices(profiles: &[ProfileView]) -> BTreeMap<String, String> {
    let mut first: BTreeMap<&str, Option<&str>> = BTreeMap::new();
    for p in profiles {
        if let Some(uuid) = p.account_uuid.as_deref().filter(|u| is_device_id(u)) {
            first
                .entry(uuid)
                .or_insert_with(|| p.device_id.as_deref().filter(|d| is_device_id(d)));
        }
    }
    first
        .into_iter()
        .filter_map(|(uuid, device)| Some((uuid.to_owned(), device?.to_owned())))
        .collect()
}

/// On the Mac: points `.claude.json` `file` at `device_id`, its account's
/// profile of Claude's Chrome there, before a session's first Chrome call
/// (`mac_chrome::session::prepare`): the Mac's sessions take the Mac's
/// Chrome, never pc1's (16/12/2026). Called only once that browser's id is
/// known: a profile just made, or whose extension never ran, writes no
/// pairing, and the account keeps the one it had. Under Claude Code's lock,
/// never in the Lab. Blocking (a lock may be waited for).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn pair_own_account(file: &Path, device_id: &str) {
    if crate::lab::LAB || !is_device_id(device_id) {
        return;
    }
    let _one = RECONCILE.lock().unwrap_or_else(|e| e.into_inner());
    match write_pairing(file, device_id, crate::claude_config::LOCK_WAIT) {
        Ok(Paired::Written) => log(&format!(
            "pairing {} -> {} (the Mac's)",
            file.display(),
            short(device_id)
        )),
        Ok(_) => {}
        Err(e) => log(&format!(
            "{}: pairing -> {} not written: {e}",
            file.display(),
            short(device_id)
        )),
    }
}

/// On the Mac, once at startup: every account signed in to a profile of
/// Claude's Chrome there is paired with its browser (`own_devices`). An
/// account without one is left alone: its first Chrome request sets its
/// profile up (decision 5, `mac_chrome::session`).
#[cfg(target_os = "macos")]
fn pair_own_accounts() {
    let Ok(ud) = crate::mac_chrome::profiles::user_data_dir() else {
        return;
    };
    let devices = own_devices(&crate::mac_chrome::profiles::profiles(&ud));
    if devices.is_empty() {
        return;
    }
    let _one = RECONCILE.lock().unwrap_or_else(|e| e.into_inner());
    let files: Vec<PathBuf> = crate::accounts::account_ids()
        .iter()
        .filter_map(|id| crate::accounts::claude_json_of(id))
        .collect();
    for (file, device) in pair_files(&files, &devices) {
        log(&format!(
            "pairing {} -> {} (the Mac's, at startup)",
            file.display(),
            short(&device)
        ));
    }
}

/// Once, a while after startup: on pc1 every account is paired with its pc1
/// browser, an account paired elsewhere (the Mac's included) or not at all
/// included; on the Mac with its profile's browser in Claude's Chrome there
/// (`pair_own_accounts`). Daily app only.
pub(crate) fn spawn_at_startup() {
    if crate::lab::LAB {
        return;
    }
    std::thread::spawn(|| {
        std::thread::sleep(STARTUP_DELAY);
        #[cfg(target_os = "macos")]
        pair_own_accounts();
        #[cfg(not(target_os = "macos"))]
        reconcile_all();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const PC1: &str = "f3ca8448-d8c4-4fce-af37-e86631744e33";
    const MAC: &str = "43992401-827e-44a5-86b9-b79253c0cc09";

    #[test]
    fn accepts_lowercase_uuids_only() {
        assert!(is_device_id(PC1));
        assert!(!is_device_id(&PC1.to_uppercase()));
        assert!(!is_device_id("f3ca8448d8c44fceaf37e86631744e33"));
        assert!(!is_device_id(&format!("{PC1} ")));
        assert!(!is_device_id(""));
    }

    fn temp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "arkadia-pairing-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn claude_json(dir: &Path, body: &str) -> PathBuf {
        let file = dir.join(".claude.json");
        std::fs::write(&file, body).unwrap();
        file
    }

    fn read(file: &Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
    }

    #[test]
    fn sets_the_pairing_and_keeps_every_other_key() {
        let dir = temp_dir("keys");
        let file = claude_json(
            &dir,
            "\u{feff}{\"oauthAccount\": {\"emailAddress\": \"a@x.fr\"}, \"projects\": {\"C:/x\": {}},\
             \"chromeExtension\": {\"pairedDeviceId\": \"old\", \"pairedDeviceName\": \"Browser 1\"}}",
        );
        assert_eq!(
            write_pairing(&file, PC1, crate::claude_config::LOCK_WAIT),
            Ok(Paired::Written)
        );
        let json = read(&file);
        assert_eq!(json["chromeExtension"]["pairedDeviceId"], PC1);
        assert_eq!(json["chromeExtension"]["pairedDeviceName"], "Browser 1");
        assert_eq!(json["oauthAccount"]["emailAddress"], "a@x.fr");
        assert!(json["projects"]["C:/x"].is_object());
        assert!(!crate::claude_config::lock_dir(&file).exists());

        // An account never paired gets the key.
        let file = claude_json(&dir, "{\"a\": 1}");
        assert_eq!(
            write_pairing(&file, PC1, crate::claude_config::LOCK_WAIT),
            Ok(Paired::Written)
        );
        assert_eq!(
            read(&file),
            json!({"a": 1, "chromeExtension": {"pairedDeviceId": PC1}})
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn writes_nothing_when_the_pairing_already_holds_the_id() {
        let dir = temp_dir("equal");
        let body = format!("{{\"z\":1,\"chromeExtension\":{{\"pairedDeviceId\":\"{PC1}\"}}}}");
        let file = claude_json(&dir, &body);
        assert_eq!(
            write_pairing(&file, PC1, crate::claude_config::LOCK_WAIT),
            Ok(Paired::Already)
        );
        // Byte for byte: not even reformatted.
        assert_eq!(std::fs::read_to_string(&file).unwrap(), body);
        assert!(!crate::claude_config::lock_dir(&file).exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn waits_for_claude_code_s_lock_then_writes() {
        let dir = temp_dir("wait");
        let file = claude_json(&dir, "{}");
        let lock = crate::claude_config::lock_dir(&file);
        std::fs::create_dir(&lock).unwrap();
        let held = lock.clone();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            std::fs::remove_dir(held).unwrap();
        });
        let started = Instant::now();
        assert_eq!(
            write_pairing(&file, PC1, crate::claude_config::LOCK_WAIT),
            Ok(Paired::Written)
        );
        assert!(started.elapsed() >= Duration::from_millis(250));
        release.join().unwrap();
        assert_eq!(read(&file)["chromeExtension"]["pairedDeviceId"], PC1);
        assert!(!lock.exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn gives_up_on_a_lock_held_too_long_and_never_removes_it() {
        let dir = temp_dir("held");
        let file = claude_json(&dir, "{}");
        let lock = crate::claude_config::lock_dir(&file);
        std::fs::create_dir(&lock).unwrap();
        assert!(write_pairing(&file, PC1, Duration::from_millis(200)).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{}");
        assert!(lock.is_dir(), "a foreign lock stays");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn takes_no_lock_when_the_pairing_already_holds_the_id() {
        let dir = temp_dir("nolock");
        let file = claude_json(
            &dir,
            &format!("{{\"chromeExtension\":{{\"pairedDeviceId\":\"{PC1}\"}}}}"),
        );
        // Claude Code holds its lock: nothing to wait for.
        let lock = crate::claude_config::lock_dir(&file);
        std::fs::create_dir(&lock).unwrap();
        let started = Instant::now();
        assert_eq!(
            write_pairing(&file, PC1, crate::claude_config::LOCK_WAIT),
            Ok(Paired::Already)
        );
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(lock.is_dir());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_pc1_window_runs_unless_the_session_keeps_the_mac_s_chrome() {
        assert!(runs_pc1_window(Some("pc1")));
        assert!(runs_pc1_window(None));
        assert!(!runs_pc1_window(Some("mac")));
        // An engagement it does not know counts as none.
        assert!(runs_pc1_window(Some("other")));
    }

    #[test]
    fn the_lab_wants_the_pairing_the_file_holds() {
        let facts = |current: Option<&str>| Facts {
            file: None,
            who: "a@x.fr".into(),
            current: current.map(str::to_owned),
        };
        // Paired with the Mac: the Lab never wants pc1 back by itself.
        assert_eq!(
            facts(Some(MAC)).as_held(),
            Routed {
                wanted: Some(MAC.into()),
            }
        );
        assert_eq!(facts(None).as_held(), Routed { wanted: None });
    }

    #[test]
    fn a_pc1_account_goes_back_to_its_pc1_browser_even_from_the_mac_s() {
        let dir = temp_dir("pc1-first");
        let body = format!(
            r#"{{"chromeExtension":{{"pairedDeviceId":"{MAC}","pairedDeviceName":"Mac"}},"z":1}}"#
        );
        let file = claude_json(&dir, &body);
        let facts = |current: &str| Facts {
            file: Some(file.clone()),
            who: "a@x.fr".into(),
            current: Some(current.to_owned()),
        };
        let none = Routed { wanted: None };
        // Its pc1 browser unknown, the Mac's maybe pc1's: nothing written.
        assert_eq!(pair_with(&facts(MAC), None), none);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), body);
        assert!(!crate::claude_config::lock_dir(&file).exists());
        // Known: written, whatever it held, every other key kept.
        let pc1 = Routed {
            wanted: Some(PC1.into()),
        };
        assert_eq!(pair_with(&facts(MAC), Some(PC1)), pc1);
        let json = read(&file);
        assert_eq!(json["chromeExtension"]["pairedDeviceId"], PC1);
        assert_eq!(json["chromeExtension"]["pairedDeviceName"], "Mac");
        assert_eq!(json["z"], 1);
        assert_eq!(pair_with(&facts(PC1), Some(PC1)), pc1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_miss_is_kept_a_minute_and_an_id_ten() {
        let now = Instant::now();
        let id = Known::Id(PC1.into(), now);
        assert_eq!(
            from_cache(Some(&id), now + Duration::from_secs(599)),
            Some(Some(PC1.to_owned()))
        );
        // Out of date: read again, the old id kept for a failed read.
        assert_eq!(from_cache(Some(&id), now + ID_TTL), None);
        assert_eq!(last_id(Some(&id)), Some(PC1.to_owned()));
        assert_eq!(last_id(Some(&Known::Missing(now))), None);
        assert_eq!(
            from_cache(Some(&Known::Missing(now)), now + Duration::from_secs(59)),
            Some(None)
        );
        assert_eq!(from_cache(Some(&Known::Missing(now)), now + MISS_TTL), None);
        assert_eq!(from_cache(None, now), None);
    }

    #[test]
    fn a_cached_id_is_read_again_only_when_the_pairing_holds_another_id() {
        let other = "b1602f70-c710-4c6a-93b3-c1f136d4d3f6";
        assert!(suspect(Some(PC1), Some(other)));
        // Paired with the Mac's: read once more before going back.
        assert!(suspect(Some(PC1), Some(MAC)));
        assert!(!suspect(Some(PC1), Some(PC1)));
        // Never paired, or nothing cached: no read more.
        assert!(!suspect(Some(PC1), None));
        assert!(!suspect(None, Some(other)));
    }

    #[test]
    fn leaves_a_missing_or_unreadable_file_alone() {
        let dir = temp_dir("bad");
        let missing = dir.join(".claude.json");
        assert_eq!(
            write_pairing(&missing, PC1, crate::claude_config::LOCK_WAIT),
            Ok(Paired::Absent)
        );
        assert!(!missing.exists());
        assert!(!crate::claude_config::lock_dir(&missing).exists());

        let file = claude_json(&dir, "{\"torn\": ");
        assert!(write_pairing(&file, PC1, crate::claude_config::LOCK_WAIT).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{\"torn\": ");
        assert!(
            !crate::claude_config::lock_dir(&file).exists(),
            "our own lock goes, error or not"
        );
        let _ = std::fs::remove_dir_all(dir);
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
    fn reads_the_bridge_id_from_a_copy_of_the_extension_storage() {
        let value = format!("\"{PC1}\"");
        let store = store_with(&[(DEVICE_KEY, value.as_bytes())]);
        let copy = copy_store(&store).unwrap();
        assert_eq!(read_bridge_id(&copy.0), Ok(Some(PC1.to_owned())));
        let copied = copy.0.clone();
        drop(copy);
        assert!(!copied.exists());
        let _ = std::fs::remove_dir_all(store);

        let upper = format!("\"{}\"", PC1.to_uppercase());
        let store = store_with(&[(DEVICE_KEY, upper.as_bytes())]);
        assert_eq!(read_bridge_id(&store), Ok(None));
        let _ = std::fs::remove_dir_all(store);
        let store = store_with(&[]);
        assert_eq!(read_bridge_id(&store), Ok(None));
        let _ = std::fs::remove_dir_all(store);
    }

    #[test]
    fn reads_the_childs_answer() {
        assert_eq!(
            parse_child(&format!("ok {PC1}")),
            Some(Ok(Some(PC1.to_owned())))
        );
        assert_eq!(parse_child("none"), Some(Ok(None)));
        assert_eq!(parse_child("err panic: x"), Some(Err("panic: x".into())));
        assert_eq!(parse_child("ok NOPE"), None);
        assert_eq!(parse_child(""), None);
    }

    /// Manual, read-only: the ids of pc1's real profiles, from copies.
    /// `cargo test real_pc1_browser_ids -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_pc1_browser_ids() {
        for dir in ["Profile 3", "Profile 4", "Profile 7", "Profile 11"] {
            let read = store_of(dir)
                .ok_or_else(|| "no Chrome folder".to_owned())
                .and_then(|store| copy_store(&store))
                .and_then(|copy| read_bridge_id(&copy.0));
            println!("{dir}: {read:?}");
        }
        for account in crate::accounts::account_ids() {
            let dir = crate::chrome_profile::profile_dir_for_account(&account);
            let read = dir
                .as_deref()
                .and_then(store_of)
                .filter(|store| store.join("CURRENT").exists())
                .map(|store| copy_store(&store).and_then(|copy| read_bridge_id(&copy.0)));
            println!("{account} ({dir:?}): {read:?}");
        }
    }

    // ─── Unified Mac app ────────────────────────────────────────────

    const ACCOUNT: &str = "0e66a1b2-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
    const OTHER: &str = "6df14d86-3c4d-4e5f-8a9b-0c1d2e3f4a5b";

    fn signed_in_as(uuid: &str, paired: Option<&str>) -> String {
        let extension = paired.map_or(String::new(), |id| {
            format!(r#","chromeExtension":{{"pairedDeviceId":"{id}"}}"#)
        });
        format!(r#"{{"oauthAccount":{{"accountUuid":"{uuid}"}}{extension}}}"#)
    }

    #[test]
    fn reads_an_account_uuid_lowercased() {
        assert_eq!(
            account_uuid_of(
                &json!({"oauthAccount": {"accountUuid": " 0E66A1B2-3C4D-4E5F-8A9B-0C1D2E3F4A5B "}})
            ),
            Some(ACCOUNT.into())
        );
        assert_eq!(
            account_uuid_of(&json!({"oauthAccount": {"accountUuid": "x"}})),
            None
        );
        assert_eq!(account_uuid_of(&json!({})), None);
    }

    #[test]
    fn pair_files_points_only_the_accounts_named() {
        let dir = temp_dir("link");
        let (a, b, c) = (dir.join("a"), dir.join("b"), dir.join("c"));
        for d in [&a, &b, &c] {
            std::fs::create_dir_all(d).unwrap();
        }
        // Paired with pc1's browser: moves to the Mac's.
        let named = claude_json(&a, &signed_in_as(ACCOUNT, Some(PC1)));
        // An account not named: left alone.
        let other_body = signed_in_as(OTHER, Some(PC1));
        let other = claude_json(&b, &other_body);
        // Signed out: left alone.
        let out = claude_json(&c, r#"{"chromeExtension":{}}"#);
        let missing = dir.join("none").join(".claude.json");
        let wanted = BTreeMap::from([(ACCOUNT.to_owned(), MAC.to_owned())]);
        let files = [named.clone(), other.clone(), out.clone(), missing.clone()];
        assert_eq!(
            pair_files(&files, &wanted),
            vec![(named.clone(), MAC.to_owned())]
        );
        assert_eq!(read(&named)["chromeExtension"]["pairedDeviceId"], MAC);
        assert_eq!(read(&named)["oauthAccount"]["accountUuid"], ACCOUNT);
        assert_eq!(std::fs::read_to_string(&other).unwrap(), other_body);
        assert_eq!(read(&out)["chromeExtension"], json!({}));
        assert!(!missing.exists());
        // Already there: nothing written again.
        assert!(pair_files(&files, &wanted).is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    fn profile(dir: &str, account: Option<&str>, device: Option<&str>) -> ProfileView {
        ProfileView {
            dir: dir.into(),
            account_uuid: account.map(Into::into),
            device_id: device.map(Into::into),
            unread: account.is_none() && device.is_none(),
        }
    }

    #[test]
    fn the_mac_pairs_each_account_with_its_own_profile_s_browser() {
        let third = "b1602f70-c710-4c6a-93b3-c1f136d4d3f6";
        let devices = own_devices(&[
            profile("Profile 1", Some(ACCOUNT), Some(MAC)),
            // A second profile on the account: the first stays.
            profile("Profile 2", Some(ACCOUNT), Some(third)),
            // Signed in, no browser id yet: nothing to pair.
            profile("Profile 3", Some(OTHER), None),
            profile("Profile 4", Some(OTHER), Some(third)),
            // Unread, or a uuid that is not one.
            profile("Profile 5", None, None),
            profile("Profile 6", Some("NOT-A-UUID"), Some(PC1)),
        ]);
        assert_eq!(
            devices,
            BTreeMap::from([(ACCOUNT.to_owned(), MAC.to_owned())])
        );

        // Written into the account's own `.claude.json`, pc1's id replaced.
        let dir = temp_dir("own");
        let (a, b) = (dir.join("a"), dir.join("b"));
        for d in [&a, &b] {
            std::fs::create_dir_all(d).unwrap();
        }
        let own = claude_json(&a, &signed_in_as(ACCOUNT, Some(PC1)));
        let other_body = signed_in_as(OTHER, None);
        let other = claude_json(&b, &other_body);
        let files = [own.clone(), other.clone()];
        assert_eq!(
            pair_files(&files, &devices),
            vec![(own.clone(), MAC.to_owned())]
        );
        assert_eq!(read(&own)["chromeExtension"]["pairedDeviceId"], MAC);
        assert_eq!(std::fs::read_to_string(&other).unwrap(), other_body);
        // Before a session's Chrome call: the same write, once.
        let fresh = claude_json(&b, &signed_in_as(OTHER, None));
        pair_own_account(&fresh, third);
        assert_eq!(read(&fresh)["chromeExtension"]["pairedDeviceId"], third);
        pair_own_account(&fresh, "nope");
        assert_eq!(read(&fresh)["chromeExtension"]["pairedDeviceId"], third);
        let _ = std::fs::remove_dir_all(dir);
    }
}
