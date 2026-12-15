//! Keeps each Claude account's Claude in Chrome pairing on the browser
//! Alexis uses: the Chrome of the Mac while he is in front of it
//! (`remote::mac::chrome_present`: the thin client's word, or the unified
//! app's peer link once it hears `LINK_SETUP_EVENT`), the account's Chrome
//! profile on pc1 otherwise (his choice of 15/12/2026, lot 9 of
//! `docs/portage-mac.md`).
//!
//! The unified Mac app reports its browsers over the peer link (the same
//! `chrome_mac_report`, run as the `peer` webview), hears its setups as
//! `LINK_SETUP_EVENT` (the thin client keeps `MAC_SETUP_EVENT`: one app
//! sets a profile up, never both), and pairs the Mac's own accounts as pc1
//! wants them (`LINK_PAIRING_EVENT`, `apply_link_pairing` on the Mac).
//!
//! Measured on 15/12/2026 (Claude Code 2.1.347): a session takes its browser
//! from `chromeExtension.pairedDeviceId` of its account's `.claude.json` at
//! its FIRST Chrome call, and keeps it after. With the paired browser absent
//! and two browsers connected, Claude must ask; there is no fallback. So the
//! pairing is set before a session's first call: at startup, when the Mac's
//! presence changes, and in each Chrome request of the account.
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
//! The Mac's browsers come from `chrome-mac.json` in Arkadia's data folder,
//! written from the Mac page's report (`chrome_mac_report`, sub-lot 9c): the
//! profiles of the Chrome of Claude there whose extension is signed in, by
//! account uuid and browser id. An account Alexis needs on the Mac without a
//! ready browser there gets its profile asked for (`MAC_SETUP_EVENT`).
//! Arkadia Lab writes no pairing: it shares these files with the daily app.
//! Nor does it want another one than the file's (`Facts::as_held`): its chat
//! server would switch to it.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusty_leveldb::{Options, DB};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter};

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
/// pc1 -> the Mac page, `{ email, name }`: set up the Chrome of Claude's
/// profile of this account (`remote::client::EVENTS`, the Mac's link only).
pub const MAC_SETUP_EVENT: &str = "chrome-mac-setup";
/// pc1 -> the unified Mac app's peer link, `{ email, name }`: as
/// `MAC_SETUP_EVENT`, while the thin client is not there to do it
/// (`remote::client::PEER_EVENTS`, the link's seat only).
pub const LINK_SETUP_EVENT: &str = "chrome-mac-setup-link";
/// pc1 -> the unified Mac app's peer link, `[{ accountUuid, deviceId }]`:
/// the browser pc1 wants each account on, after each pass over every
/// account. The Mac pairs its own accounts with it (`apply_link_pairing`).
pub const LINK_PAIRING_EVENT: &str = "chrome-pairing-link";
/// An account's Mac profile is asked for once per this, at most.
const SETUP_GAP: Duration = Duration::from_secs(10 * 60);
/// Entries of a Mac report read, at most: the rest is ignored.
const MAX_REPORTED: usize = 16;

/// One reconcile at a time: two must never race on the same file.
static RECONCILE: Mutex<()> = Mutex::new(());
/// Each read-modify-write of `chrome-mac.json`.
static REGISTRY: Mutex<()> = Mutex::new(());
/// pc1 profile folder -> its browser's id. Read again after `ID_TTL`, or
/// sooner when the pairing file disagrees with it (extension reinstalled),
/// and a miss again after `MISS_TTL`.
static PC1_IDS: Mutex<BTreeMap<String, Known>> = Mutex::new(BTreeMap::new());
/// A pass over every account is queued and has not started yet.
static QUEUED: AtomicBool = AtomicBool::new(false);
/// Email (lowercased) -> when its Mac profile was last asked for.
static SETUP_ASKED: Mutex<BTreeMap<String, Instant>> = Mutex::new(BTreeMap::new());
/// The app, for `MAC_SETUP_EVENT` (`spawn_at_startup`).
static APP: OnceLock<AppHandle> = OnceLock::new();

fn log(msg: &str) {
    crate::popup::log_line(&format!("[chrome] {msg}"));
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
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

/// The browser an account should be paired with.
#[derive(Debug, Clone, PartialEq)]
struct Route {
    target: Target,
    device_id: String,
}

/// What a Chrome request is told about its account.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Routed {
    /// The browser the account's pairing holds now, where a session's first
    /// Chrome call goes: the Mac's when it holds a Mac id of the registry.
    pub target: Target,
    /// The browser Arkadia wants the account on (`decide`), when known: a
    /// chat switches to it when it may (9b).
    pub wanted: Option<String>,
    /// The account's Mac browser: its id in the Mac registry, else the
    /// pairing's when it holds a Mac's. None when no Mac browser is known.
    /// Never what a chat switches to: the page marks the pane's Chrome tab
    /// with it (`macDeviceId`, lot 9d).
    pub mac: Option<String>,
}

/// Which browser a pairing that holds `current` points at.
fn held_target(current: Option<&str>, registry: &BTreeMap<String, MacDevice>) -> Target {
    match current {
        Some(id) if registry.values().any(|m| m.device_id == id) => Target::Mac,
        _ => Target::Pc1,
    }
}

/// Whether a Chrome request runs the pc1 window flow (launch, steer).
/// `engaged`: the browser the requesting session keeps for this call, as
/// it says (a terminal for its whole session, a chat that used Chrome
/// under 2 min ago); else the one its account's pairing holds.
pub(crate) fn runs_pc1_window(engaged: Option<&str>, held: Target) -> bool {
    match engaged {
        Some("pc1") => true,
        Some("mac") => false,
        _ => held == Target::Pc1,
    }
}

/// A Mac browser of `chrome-mac.json`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MacDevice {
    device_id: String,
    /// Its extension is connected and signed in to the account (9c).
    #[serde(default)]
    ready: bool,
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

/// The Mac while Alexis is in front of it and the account has a ready
/// browser there; else the account's pc1 browser; None when neither is
/// known (the pairing is left as it is).
fn decide(present: bool, mac: Option<&MacDevice>, pc1: Option<&str>) -> Option<Route> {
    if let Some(mac) = mac.filter(|m| present && m.ready) {
        return Some(Route {
            target: Target::Mac,
            device_id: mac.device_id.clone(),
        });
    }
    pc1.map(|id| Route {
        target: Target::Pc1,
        device_id: id.to_owned(),
    })
}

// ─── Mac registry ───────────────────────────────────────────────────

fn registry_file() -> Option<PathBuf> {
    Some(
        dirs::data_local_dir()?
            .join("Arkadia")
            .join("chrome-mac.json"),
    )
}

/// The registry's object as written, empty when missing or not JSON.
fn read_object(file: &Path) -> Map<String, Value> {
    std::fs::read_to_string(file)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')).ok())
        .and_then(|v| match v {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default()
}

/// Email (lowercased) -> Mac browser. An entry that does not read, or whose
/// id is not one, is skipped.
fn parse_registry(table: Map<String, Value>) -> BTreeMap<String, MacDevice> {
    table
        .into_iter()
        .filter_map(|(email, entry)| {
            let device: MacDevice = serde_json::from_value(entry).ok()?;
            is_device_id(&device.device_id).then(|| (email.trim().to_lowercase(), device))
        })
        .collect()
}

/// Records the Mac browser of account `email` (sub-lot 9c reports them).
/// `ready`: its extension is connected and signed in to the account.
pub fn set_mac_device(email: &str, device_id: &str, ready: bool) -> Result<(), String> {
    let file = registry_file().ok_or("no local data folder")?;
    set_mac_device_in(&file, email, device_id, ready, now_ms())
}

fn set_mac_device_in(
    file: &Path,
    email: &str,
    device_id: &str,
    ready: bool,
    at: i64,
) -> Result<(), String> {
    if !is_device_id(device_id) {
        return Err(format!("not a device id: {device_id}"));
    }
    let _one = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    let mut table = read_object(file);
    table.insert(email.trim().to_lowercase(), mac_entry(device_id, ready, at));
    write_registry(file, table)
}

fn mac_entry(device_id: &str, ready: bool, at: i64) -> Value {
    json!({ "deviceId": device_id, "ready": ready, "at": at })
}

fn write_registry(file: &Path, table: Map<String, Value>) -> Result<(), String> {
    let text = serde_json::to_string_pretty(&Value::Object(table)).map_err(|e| e.to_string())?;
    crate::durable_file::write_whole(file, text).map_err(|e| e.to_string())
}

// ─── Mac report ─────────────────────────────────────────────────────

/// A profile of the Chrome of Claude on the Mac whose extension is signed
/// in: to the account `account_uuid` (`oauthAccount.accountUuid` of its
/// `.claude.json`), as browser `device_id`.
#[derive(Debug, Clone, PartialEq)]
struct Reported {
    account_uuid: String,
    device_id: String,
}

/// The entries of a report kept: the first `MAX_REPORTED`, each value a
/// lowercase UUID; any other entry is ignored.
fn parse_report(profiles: &Value) -> Vec<Reported> {
    profiles
        .as_array()
        .into_iter()
        .flatten()
        .take(MAX_REPORTED)
        .filter_map(|entry| {
            let account_uuid = entry.get("accountUuid")?.as_str()?;
            let device_id = entry.get("deviceId")?.as_str()?;
            // An account's uuid has a browser id's shape.
            (is_device_id(account_uuid) && is_device_id(device_id)).then(|| Reported {
                account_uuid: account_uuid.to_owned(),
                device_id: device_id.to_owned(),
            })
        })
        .collect()
}

/// pc1's accounts, as a report reads them.
#[derive(Debug, Default, PartialEq)]
struct Pc1Accounts {
    /// accountUuid -> email (both lowercased) of each account signed in.
    by_uuid: BTreeMap<String, String>,
    /// Every account's `.claude.json` was read: a report may unready the
    /// browsers it leaves out. One unread could be the account of one.
    all_read: bool,
}

/// `Pc1Accounts` of each account's `.claude.json`, None when it could not
/// be read. One read without `oauthAccount` is an account signed out.
fn pc1_accounts(jsons: impl IntoIterator<Item = Option<Value>>) -> Pc1Accounts {
    let mut accounts = Pc1Accounts {
        all_read: true,
        ..Pc1Accounts::default()
    };
    for json in jsons {
        let Some(json) = json else {
            accounts.all_read = false;
            continue;
        };
        let Some(account) = json.get("oauthAccount") else {
            continue;
        };
        let field = |key: &str| Some(account.get(key)?.as_str()?.trim().to_lowercase());
        if let (Some(uuid), Some(email)) = (field("accountUuid"), field("emailAddress")) {
            accounts.by_uuid.insert(uuid, email);
        }
    }
    accounts
}

/// `Pc1Accounts` now. An id without a `.claude.json` path, or whose file
/// does not exist, is no account: only a file there that does not read is
/// unread.
fn account_uuids() -> Pc1Accounts {
    pc1_accounts(
        crate::accounts::account_ids()
            .into_iter()
            .filter_map(|id| crate::accounts::claude_json_of(&id))
            .map(|file| match crate::claude_config::read(&file) {
                None if !file.exists() => Some(Value::Null),
                read => read,
            }),
    )
}

/// Email -> Mac browser id of each reported profile signed in to an account
/// of pc1. Two profiles on one account (decision 4 says it must not
/// happen): the first reported stays.
fn reported_devices(
    reported: &[Reported],
    accounts: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut devices = BTreeMap::new();
    for entry in reported {
        if let Some(email) = accounts.get(&entry.account_uuid) {
            devices
                .entry(email.clone())
                .or_insert_with(|| entry.device_id.clone());
        }
    }
    devices
}

/// What a report changed in the registry, by email.
#[derive(Debug, Default, PartialEq)]
struct Applied {
    /// Recorded ready: new, or another id, or ready again.
    ready: Vec<String>,
    /// Ready before, not reported now: its id is kept.
    gone: Vec<String>,
    /// Ready already, under a key with other capitals: now lowercased.
    renamed: Vec<String>,
}

impl Applied {
    /// The browsers changed: the pairing follows.
    fn changed(&self) -> bool {
        !self.ready.is_empty() || !self.gone.is_empty()
    }

    /// The file changes.
    fn written(&self) -> bool {
        self.changed() || !self.renamed.is_empty()
    }
}

/// The registry after a report: each reported account's browser recorded
/// ready (as `set_mac_device(email, id, true)`), under its lowercase email
/// (a key with other capitals gives way to it), and, when `unready_others`,
/// each other ready one no longer ready, its id kept for when its profile is
/// back. An entry that does not change keeps its `at`.
fn apply_report(
    table: &mut Map<String, Value>,
    devices: &BTreeMap<String, String>,
    unready_others: bool,
    at: i64,
) -> Applied {
    let mut applied = Applied::default();
    for (key, entry) in table.iter_mut() {
        let email = key.trim().to_lowercase();
        if !unready_others || devices.contains_key(&email) {
            continue;
        }
        let Some(entry) = entry.as_object_mut() else {
            continue;
        };
        if entry.get("ready").and_then(Value::as_bool) == Some(true) {
            entry.insert("ready".into(), json!(false));
            entry.insert("at".into(), json!(at));
            applied.gone.push(email);
        }
    }
    for (email, device_id) in devices {
        // The key as written, the lowercase one first.
        let mixed: Vec<String> = table
            .keys()
            .filter(|key| *key != email && key.trim().to_lowercase() == *email)
            .cloned()
            .collect();
        let mut held = table.get(email).cloned();
        for key in &mixed {
            let entry = table.remove(key);
            held = held.or(entry);
        }
        let same = held
            .as_ref()
            .and_then(|entry| serde_json::from_value::<MacDevice>(entry.clone()).ok())
            .is_some_and(|d| d.ready && d.device_id == *device_id);
        match held {
            Some(entry) if same => {
                if !mixed.is_empty() {
                    table.insert(email.clone(), entry);
                    applied.renamed.push(email.clone());
                }
            }
            _ => {
                table.insert(email.clone(), mac_entry(device_id, true, at));
                applied.ready.push(email.clone());
            }
        }
    }
    applied
}

/// `apply_report` on `file`, written only when something changed. The Lab
/// (`lab`) writes nothing and changes nothing.
fn report_in(
    lab: bool,
    file: &Path,
    devices: &BTreeMap<String, String>,
    unready_others: bool,
    at: i64,
) -> Result<Applied, String> {
    if lab {
        return Ok(Applied::default());
    }
    let _one = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    let mut table = read_object(file);
    let applied = apply_report(&mut table, devices, unready_others, at);
    if applied.written() {
        write_registry(file, table)?;
    }
    Ok(applied)
}

/// The Mac page's report (`chrome_mac_report`) applied: the registry
/// follows it, and every account's pairing when it changed. False when it
/// was applied in part (an account unread, nothing unreadied): the page
/// sends it again at its next read.
fn mac_report(profiles: &Value) -> Result<bool, String> {
    let reported = parse_report(profiles);
    let accounts = account_uuids();
    let devices = reported_devices(&reported, &accounts.by_uuid);
    let file = registry_file().ok_or("no local data folder")?;
    // An account's `.claude.json` unread: the report may leave out its
    // browser for that alone, so nothing is unreadied this time.
    let applied = report_in(
        crate::lab::LAB,
        &file,
        &devices,
        accounts.all_read,
        now_ms(),
    )?;
    let mut line = format!(
        "mac report: {} profile(s), {} of pc1's accounts",
        reported.len(),
        devices.len()
    );
    if !applied.ready.is_empty() {
        line += &format!("; ready: {}", applied.ready.join(", "));
    }
    if !applied.gone.is_empty() {
        line += &format!("; no longer ready: {}", applied.gone.join(", "));
    }
    if !accounts.all_read {
        line += "; an account unread, none unreadied";
    }
    log(&line);
    if applied.changed() {
        queue_reconcile_all();
    }
    Ok(accounts.all_read)
}

/// Whether the webview `label` speaks for the Mac: the thin client's relay
/// (`client`) or the unified app's peer link (`peer`), never pc1's own
/// windows (`main`, popups).
fn speaks_for_the_mac(label: &str) -> bool {
    label == crate::remote::client::CLIENT_LABEL || label == crate::remote::client::PEER_LABEL
}

/// The Mac's report on the Chrome of Claude there: `profiles`, the
/// profiles whose extension is signed in, `[{ accountUuid, deviceId }]`.
/// From the Mac's sockets only: `remote::client::COMMANDS` lets a client
/// device run it (the thin client page, the unified app's peer link), and
/// pc1's own windows are refused here (`speaks_for_the_mac`). Arkadia Lab
/// writes nothing. Answers `{ complete }`: false asks the Mac to send the
/// same report again.
#[tauri::command]
pub async fn chrome_mac_report(webview: tauri::Webview, profiles: Value) -> Result<Value, String> {
    if !speaks_for_the_mac(webview.label()) {
        return Err("only the Mac's page reports its Chrome".into());
    }
    if crate::lab::LAB {
        return Ok(serde_json::json!({ "complete": true }));
    }
    let complete = tauri::async_runtime::spawn_blocking(move || mac_report(&profiles))
        .await
        .map_err(|e| e.to_string())??;
    Ok(serde_json::json!({ "complete": complete }))
}

// ─── Mac profile set up ─────────────────────────────────────────────

/// What the Mac page gets with `MAC_SETUP_EVENT`.
#[derive(Debug, Clone, Serialize)]
struct MacSetup {
    email: String,
    /// The profile's name: the pc1 profile's in `chrome-profiles.json`,
    /// else the email.
    name: String,
}

/// Whether to ask the Mac for account `email`'s profile now: Alexis in
/// front of it, no ready Mac browser for the account, not asked for it in
/// the last `SETUP_GAP`. Never in the Lab. A yes is counted in `asked`.
fn should_ask_setup(
    lab: bool,
    present: bool,
    mac: Option<&MacDevice>,
    asked: &mut BTreeMap<String, Instant>,
    email: &str,
    now: Instant,
) -> bool {
    if lab || !present || mac.is_some_and(|m| m.ready) {
        return false;
    }
    if asked
        .get(email)
        .is_some_and(|at| now.duration_since(*at) < SETUP_GAP)
    {
        return false;
    }
    asked.insert(email.to_owned(), now);
    true
}

/// Who sets a profile up on the Mac: the thin client when it is there, as
/// before the unified app; else the unified app's peer link. One app only:
/// both share Claude's Chrome and its table of profiles, and two at once
/// would make two profiles for one account.
fn setup_event(present: crate::remote::mac::ForChrome) -> Option<&'static str> {
    if present.thin {
        Some(MAC_SETUP_EVENT)
    } else if present.link {
        Some(LINK_SETUP_EVENT)
    } else {
        None
    }
}

/// A Chrome request of `account` while Alexis is in front of the Mac and the
/// account has no ready browser there: the Mac is asked to set its profile
/// up (`setup_event`). This session stays on pc1 (`decide`).
fn ask_mac_setup(account: &str) {
    if crate::lab::LAB {
        return;
    }
    let Some(event) = setup_event(crate::remote::mac::chrome_present()) else {
        return;
    };
    let Some(email) = crate::accounts::account_email(account).map(|e| e.trim().to_lowercase())
    else {
        return;
    };
    let registry = registry_file()
        .map(|f| parse_registry(read_object(&f)))
        .unwrap_or_default();
    let ask = should_ask_setup(
        false,
        true,
        registry.get(&email),
        &mut SETUP_ASKED.lock().unwrap_or_else(|e| e.into_inner()),
        &email,
        Instant::now(),
    );
    if !ask {
        return;
    }
    let Some(app) = APP.get() else {
        return;
    };
    let name =
        crate::chrome_profile::paired_name_for_email(&email).unwrap_or_else(|| email.clone());
    let setup = MacSetup {
        email: email.clone(),
        name,
    };
    match app.emit(event, setup) {
        Ok(()) => log(&format!("mac profile of {email} asked for ({event})")),
        Err(e) => log(&format!("mac profile of {email} not asked for: {e}")),
    }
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
/// another id that is not its Mac browser's (the extension reinstalled
/// gets a new id). Only then is the store read again before writing.
fn suspect(cached: Option<&str>, current: Option<&str>, mac: Option<&str>) -> bool {
    match (cached, current) {
        (Some(cached), Some(current)) => cached != current && mac != Some(current),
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

/// What an account's routing is decided from, all read without a lock.
struct Facts {
    file: Option<PathBuf>,
    /// The account's email, else its id: for the log.
    who: String,
    registry: BTreeMap<String, MacDevice>,
    mac: Option<MacDevice>,
    /// The id its pairing holds now.
    current: Option<String>,
    present: bool,
}

fn facts(account: &str) -> Facts {
    let file = crate::accounts::claude_json_of(account);
    let email = crate::accounts::account_email(account).map(|e| e.trim().to_lowercase());
    let registry = registry_file()
        .map(|f| parse_registry(read_object(&f)))
        .unwrap_or_default();
    let mac = email.as_ref().and_then(|e| registry.get(e)).cloned();
    let current = file
        .as_deref()
        .and_then(crate::claude_config::read)
        .and_then(|json| crate::claude_config::paired_device(&json).map(str::to_owned));
    Facts {
        file,
        who: email.unwrap_or_else(|| account.to_owned()),
        registry,
        mac,
        current,
        present: crate::remote::mac::chrome_present().any(),
    }
}

impl Facts {
    /// What the pairing holds, and where Arkadia wants it.
    fn routed(&self, wanted: Option<&Route>) -> Routed {
        Routed {
            target: held_target(self.current.as_deref(), &self.registry),
            wanted: wanted.map(|r| r.device_id.clone()),
            mac: self.mac_device(),
        }
    }

    /// The account's Mac browser: its registry entry, else the id the
    /// pairing holds when it is a Mac's.
    fn mac_device(&self) -> Option<String> {
        self.mac.as_ref().map(|m| m.device_id.clone()).or_else(|| {
            self.current
                .clone()
                .filter(|_| held_target(self.current.as_deref(), &self.registry) == Target::Mac)
        })
    }

    /// Arkadia Lab's answer: the pairing as the file holds it, wanted as it
    /// is. The Lab has no Mac presence (`remote` never starts there), so
    /// `decide` would want pc1 while the daily app paired the Mac; told so,
    /// its chat server would `selectChromeBrowser` pc1 and Claude Code would
    /// rewrite the pairing: the Lab would write it after all (15/12/2026).
    fn as_held(&self) -> Routed {
        Routed {
            target: held_target(self.current.as_deref(), &self.registry),
            wanted: self.current.clone(),
            mac: self.mac_device(),
        }
    }
}

/// Sets account `account`'s pairing to the browser `decide` picks: the
/// Mac's while Alexis is in front of it, else its pc1 profile's, forced back
/// even when it was paired elsewhere (Alexis, 15/12/2026). Never fails: a
/// write that fails is logged and left to the next reconcile, and the
/// answer says what the file still holds. The Lab reads, never writes.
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
    let mac_id = facts.mac.as_ref().map(|m| m.device_id.as_str());
    if let Some(dir) = dir.as_deref() {
        if suspect(was_cached.as_deref(), facts.current.as_deref(), mac_id) {
            pc1 = pc1_device_of(dir, true);
        }
    }
    let route = decide(facts.present, facts.mac.as_ref(), pc1.as_deref());
    let Some(route) = route else {
        return facts.routed(None);
    };
    let Some(file) = facts.file.as_deref() else {
        return facts.routed(Some(&route));
    };
    match write_pairing(file, &route.device_id, crate::claude_config::LOCK_WAIT) {
        Ok(Paired::Absent) => facts.routed(Some(&route)),
        Ok(paired) => {
            if paired == Paired::Written {
                log(&format!(
                    "pairing {} -> {} ({})",
                    facts.who,
                    short(&route.device_id),
                    route.target.as_str()
                ));
            }
            Routed {
                target: route.target,
                wanted: Some(route.device_id),
                mac: facts.mac_device(),
            }
        }
        Err(e) => {
            log(&format!(
                "pairing {} -> {} ({}) not written: {e}",
                facts.who,
                short(&route.device_id),
                route.target.as_str()
            ));
            facts.routed(Some(&route))
        }
    }
}

/// `reconcile` for a Chrome request: waited for `REQUEST_BUDGET` at most,
/// then answered from what the file holds and the ids known, while it
/// finishes. The Lab answers the file at once (`Facts::as_held`).
pub(crate) fn reconcile_for_request(account: &str) -> Routed {
    if crate::lab::LAB {
        return facts(account).as_held();
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let id = account.to_owned();
    std::thread::spawn(move || {
        // A few small reads, before the reconcile that may wait on a lock.
        ask_mac_setup(&id);
        let _ = tx.send(reconcile(&id));
    });
    rx.recv_timeout(REQUEST_BUDGET).unwrap_or_else(|_| {
        log(&format!("pairing of {account}: not settled in time"));
        let facts = facts(account);
        let pc1 = crate::chrome_profile::profile_dir_for_account(account)
            .and_then(|dir| cached_pc1(&dir))
            .flatten();
        let route = decide(facts.present, facts.mac.as_ref(), pc1.as_deref());
        facts.routed(route.as_ref())
    })
}

/// The account whose `.claude.json` is signed in as `email`.
pub(crate) fn account_of_email(email: &str) -> Option<String> {
    crate::accounts::account_ids().into_iter().find(|id| {
        crate::accounts::account_email(id).is_some_and(|e| e.eq_ignore_ascii_case(email.trim()))
    })
}

/// Every account of the registry, one after the other; then the unified
/// Mac app's link hears where each account is wanted (`LINK_PAIRING_EVENT`).
pub(crate) fn reconcile_all() {
    let mut wanted = Vec::new();
    for account in crate::accounts::account_ids() {
        let routed = reconcile(&account);
        let uuid = crate::accounts::claude_json_of(&account)
            .as_deref()
            .and_then(crate::claude_config::read)
            .and_then(|json| account_uuid_of(&json));
        wanted.push((uuid, routed.wanted));
    }
    let Some(app) = APP.get() else {
        return;
    };
    let pairing = link_pairing(wanted);
    if let Err(e) = app.emit(LINK_PAIRING_EVENT, &pairing) {
        log(&format!("pairing not told to the Mac: {e}"));
    }
}

/// `oauthAccount.accountUuid` of a `.claude.json`, lowercased, when it is
/// one.
fn account_uuid_of(json: &Value) -> Option<String> {
    let uuid = json
        .get("oauthAccount")?
        .get("accountUuid")?
        .as_str()?
        .trim()
        .to_lowercase();
    is_device_id(&uuid).then_some(uuid)
}

/// What the Mac's link hears: each account with a uuid and a wanted browser,
/// `MAX_REPORTED` at most.
fn link_pairing(wanted: Vec<(Option<String>, Option<String>)>) -> Vec<Value> {
    wanted
        .into_iter()
        .filter_map(|(uuid, device)| Some(json!({ "accountUuid": uuid?, "deviceId": device? })))
        .take(MAX_REPORTED)
        .collect()
}

/// The unified Mac app's link listens to `LINK_PAIRING_EVENT` (a new
/// socket): a pass over every account tells it where each one is wanted.
pub(crate) fn link_listening() {
    queue_reconcile_all();
}

// ─── The Mac's own accounts (unified app) ───────────────────────────

/// pc1's `LINK_PAIRING_EVENT`, as the Mac reads it: accountUuid -> browser
/// id, the first `MAX_REPORTED` entries whose two values are lowercase
/// UUIDs; anything else is ignored.
fn parse_link_pairing(payload: &Value) -> BTreeMap<String, String> {
    let mut wanted = BTreeMap::new();
    for entry in payload.as_array().into_iter().flatten().take(MAX_REPORTED) {
        let field = |key: &str| entry.get(key).and_then(Value::as_str);
        if let (Some(uuid), Some(device)) = (field("accountUuid"), field("deviceId")) {
            if is_device_id(uuid) && is_device_id(device) {
                wanted
                    .entry(uuid.to_owned())
                    .or_insert_with(|| device.to_owned());
            }
        }
    }
    wanted
}

/// Points each `.claude.json` of `files` whose account pc1 named at the
/// browser pc1 wants it on; the others are left alone. The files written,
/// with their new browser.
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

/// On the Mac (unified app, `remote::peer_client`): pc1's
/// `LINK_PAIRING_EVENT` applied to this Mac's own accounts, so its sessions
/// take the browser pc1's take: the Mac's Chrome while Alexis is in front
/// of it, pc1's otherwise. Under Claude Code's lock, never in the Lab.
/// Blocking (a lock may be waited for).
pub(crate) fn apply_link_pairing(payload: &str) {
    if crate::lab::LAB {
        return;
    }
    let Ok(payload) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    let wanted = parse_link_pairing(&payload);
    if wanted.is_empty() {
        return;
    }
    let _one = RECONCILE.lock().unwrap_or_else(|e| e.into_inner());
    let files: Vec<PathBuf> = crate::accounts::account_ids()
        .iter()
        .filter_map(|id| crate::accounts::claude_json_of(id))
        .collect();
    for (file, device) in pair_files(&files, &wanted) {
        log(&format!(
            "pairing {} -> {} (pc1's choice)",
            file.display(),
            short(&device)
        ));
    }
}

/// The Mac's presence verdict changed (`remote::mac`): every account follows,
/// off the caller's thread. One pass queued at most.
pub(crate) fn presence_changed() {
    queue_reconcile_all();
}

/// `reconcile_all` off the caller's thread, one pass queued at most. Never
/// in the Lab.
fn queue_reconcile_all() {
    if crate::lab::LAB || QUEUED.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(|| {
        QUEUED.store(false, Ordering::SeqCst);
        reconcile_all();
    });
}

/// Once, a while after startup: every account is paired with its pc1
/// browser (the Mac is not there yet), an account paired elsewhere or not
/// at all included. Daily app only. `app` is kept for `MAC_SETUP_EVENT`.
pub(crate) fn spawn_at_startup(app: AppHandle) {
    let _ = APP.set(app);
    if crate::lab::LAB {
        return;
    }
    std::thread::spawn(|| {
        std::thread::sleep(STARTUP_DELAY);
        reconcile_all();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const PC1: &str = "f3ca8448-d8c4-4fce-af37-e86631744e33";
    const MAC: &str = "43992401-827e-44a5-86b9-b79253c0cc09";

    fn mac(ready: bool) -> MacDevice {
        MacDevice {
            device_id: MAC.into(),
            ready,
        }
    }

    fn route(target: Target, id: &str) -> Option<Route> {
        Some(Route {
            target,
            device_id: id.into(),
        })
    }

    #[test]
    fn the_mac_only_while_alexis_is_there_and_its_browser_is_ready() {
        assert_eq!(
            decide(true, Some(&mac(true)), Some(PC1)),
            route(Target::Mac, MAC)
        );
        assert_eq!(
            decide(true, Some(&mac(true)), None),
            route(Target::Mac, MAC)
        );
        assert_eq!(
            decide(false, Some(&mac(true)), Some(PC1)),
            route(Target::Pc1, PC1)
        );
        assert_eq!(
            decide(true, Some(&mac(false)), Some(PC1)),
            route(Target::Pc1, PC1)
        );
        assert_eq!(decide(true, None, Some(PC1)), route(Target::Pc1, PC1));
        // Nothing known: the pairing stays as it is.
        assert_eq!(decide(false, Some(&mac(true)), None), None);
        assert_eq!(decide(true, Some(&mac(false)), None), None);
    }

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

    #[test]
    fn reads_the_registry_with_a_bom_and_skips_what_does_not_read() {
        let dir = temp_dir("registry");
        let file = dir.join("chrome-mac.json");
        std::fs::write(
            &file,
            format!(
                "\u{feff}{{\"Contact@AriaSolutions.fr\": {{\"deviceId\": \"{MAC}\", \"ready\": true, \"at\": 5}},\
                 \"bad@x.fr\": {{\"deviceId\": \"NOT-AN-ID\", \"ready\": true}},\
                 \"odd@x.fr\": 3, \"late@x.fr\": {{\"deviceId\": \"{PC1}\"}}}}"
            ),
        )
        .unwrap();
        let table = parse_registry(read_object(&file));
        assert_eq!(
            table.get("contact@ariasolutions.fr"),
            Some(&MacDevice {
                device_id: MAC.into(),
                ready: true,
            })
        );
        assert_eq!(table.get("late@x.fr").map(|d| d.ready), Some(false));
        assert_eq!(table.len(), 2);

        std::fs::write(&file, "garbage").unwrap();
        assert!(parse_registry(read_object(&file)).is_empty());
        assert!(parse_registry(read_object(&dir.join("missing.json"))).is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn records_a_mac_browser_and_keeps_the_others() {
        let dir = temp_dir("set");
        let file = dir.join("chrome-mac.json");
        set_mac_device_in(&file, "A@x.fr", MAC, false, 1).unwrap();
        set_mac_device_in(&file, "b@x.fr", PC1, true, 2).unwrap();
        set_mac_device_in(&file, "a@x.fr", MAC, true, 3).unwrap();
        assert!(set_mac_device_in(&file, "c@x.fr", "nope", true, 4).is_err());
        let table = parse_registry(read_object(&file));
        assert_eq!(table.len(), 2);
        assert_eq!(
            table["a@x.fr"],
            MacDevice {
                device_id: MAC.into(),
                ready: true
            }
        );
        assert_eq!(table["b@x.fr"].device_id, PC1);
        assert_eq!(read_object(&file)["a@x.fr"]["at"], 3);
        let _ = std::fs::remove_dir_all(dir);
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
    fn the_pc1_window_follows_the_session_s_engagement_first() {
        assert!(runs_pc1_window(Some("pc1"), Target::Mac));
        assert!(runs_pc1_window(Some("pc1"), Target::Pc1));
        assert!(!runs_pc1_window(Some("mac"), Target::Pc1));
        assert!(!runs_pc1_window(Some("mac"), Target::Mac));
        assert!(runs_pc1_window(None, Target::Pc1));
        assert!(!runs_pc1_window(None, Target::Mac));
        // An engagement it does not know counts as none.
        assert!(runs_pc1_window(Some("other"), Target::Pc1));
    }

    #[test]
    fn a_pairing_holds_the_mac_only_with_a_mac_id_of_the_registry() {
        let registry: BTreeMap<String, MacDevice> = [("a@x.fr".to_owned(), mac(false))].into();
        assert_eq!(held_target(Some(MAC), &registry), Target::Mac);
        assert_eq!(held_target(Some(PC1), &registry), Target::Pc1);
        assert_eq!(held_target(None, &registry), Target::Pc1);
        assert_eq!(held_target(Some(MAC), &BTreeMap::new()), Target::Pc1);
    }

    #[test]
    fn the_lab_wants_the_pairing_the_file_holds() {
        let facts = |current: Option<&str>| Facts {
            file: None,
            who: "a@x.fr".into(),
            registry: [("a@x.fr".to_owned(), mac(true))].into(),
            mac: Some(mac(true)),
            current: current.map(str::to_owned),
            present: false,
        };
        // The daily app paired the Mac: the Lab never wants pc1 back.
        assert_eq!(
            facts(Some(MAC)).as_held(),
            Routed {
                target: Target::Mac,
                wanted: Some(MAC.into()),
                mac: Some(MAC.into())
            }
        );
        assert_eq!(
            facts(None).as_held(),
            Routed {
                target: Target::Pc1,
                wanted: None,
                mac: Some(MAC.into())
            }
        );
    }

    #[test]
    fn the_mac_browser_is_the_registrys_else_a_mac_pairing() {
        let facts = |entry: Option<MacDevice>, current: Option<&str>| Facts {
            file: None,
            who: "a@x.fr".into(),
            registry: [("b@x.fr".to_owned(), mac(true))].into(),
            mac: entry,
            current: current.map(str::to_owned),
            present: false,
        };
        assert_eq!(
            facts(Some(mac(false)), Some(PC1)).mac_device(),
            Some(MAC.into())
        );
        // Not in the registry under its email, but paired with a Mac's id.
        assert_eq!(facts(None, Some(MAC)).mac_device(), Some(MAC.into()));
        assert_eq!(facts(None, Some(PC1)).mac_device(), None);
        assert_eq!(facts(None, None).mac_device(), None);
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
    fn a_cached_id_is_read_again_only_when_the_pairing_holds_another_pc1_id() {
        let other = "b1602f70-c710-4c6a-93b3-c1f136d4d3f6";
        assert!(suspect(Some(PC1), Some(other), Some(MAC)));
        assert!(!suspect(Some(PC1), Some(PC1), Some(MAC)));
        // Coming back from the Mac: nothing to doubt.
        assert!(!suspect(Some(PC1), Some(MAC), Some(MAC)));
        // Never paired, or nothing cached: no read more.
        assert!(!suspect(Some(PC1), None, None));
        assert!(!suspect(None, Some(other), None));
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

    const UUID_A: &str = "0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
    const UUID_B: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    fn reported(account_uuid: &str, device_id: &str) -> Reported {
        Reported {
            account_uuid: account_uuid.into(),
            device_id: device_id.into(),
        }
    }

    #[test]
    fn a_report_keeps_lowercase_uuids_and_sixteen_entries_at_most() {
        let profiles = json!([
            { "accountUuid": UUID_A, "deviceId": MAC, "dir": "Profile 1" },
            { "accountUuid": UUID_B.to_uppercase(), "deviceId": PC1 },
            { "accountUuid": UUID_B, "deviceId": "nope" },
            { "accountUuid": UUID_B },
            { "accountUuid": null, "deviceId": PC1 },
            "Profile 2",
            { "accountUuid": UUID_B, "deviceId": PC1 },
        ]);
        assert_eq!(
            parse_report(&profiles),
            vec![reported(UUID_A, MAC), reported(UUID_B, PC1)]
        );
        assert!(parse_report(&json!({ "accountUuid": UUID_A })).is_empty());
        assert!(parse_report(&Value::Null).is_empty());

        // The 17th entry is not read.
        let mut many = vec![json!({ "x": 1 }); MAX_REPORTED];
        many.push(json!({ "accountUuid": UUID_A, "deviceId": MAC }));
        assert!(parse_report(&Value::Array(many.clone())).is_empty());
        many[0] = json!({ "accountUuid": UUID_A, "deviceId": MAC });
        assert_eq!(parse_report(&Value::Array(many)).len(), 1);
    }

    #[test]
    fn a_reported_profile_counts_for_its_pc1_account_only() {
        let accounts: BTreeMap<String, String> = [
            (UUID_A.to_owned(), "a@x.fr".to_owned()),
            (UUID_B.to_owned(), "b@x.fr".to_owned()),
        ]
        .into();
        let other = "b1602f70-c710-4c6a-93b3-c1f136d4d3f6";
        let devices = reported_devices(
            &[
                reported(UUID_A, MAC),
                // An account pc1 does not have.
                reported(other, PC1),
                // A second profile on account A: the first stays.
                reported(UUID_A, other),
            ],
            &accounts,
        );
        assert_eq!(
            devices,
            [("a@x.fr".to_owned(), MAC.to_owned())]
                .into_iter()
                .collect()
        );
    }

    #[test]
    fn a_report_readies_its_browsers_and_unreadies_the_others_keeping_their_id() {
        let dir = temp_dir("report");
        let file = dir.join("chrome-mac.json");
        set_mac_device_in(&file, "gone@x.fr", PC1, true, 1).unwrap();
        set_mac_device_in(&file, "idle@x.fr", PC1, false, 1).unwrap();
        let devices: BTreeMap<String, String> = [("a@x.fr".to_owned(), MAC.to_owned())].into();
        let applied = report_in(false, &file, &devices, true, 5).unwrap();
        assert_eq!(
            applied,
            Applied {
                ready: vec!["a@x.fr".into()],
                gone: vec!["gone@x.fr".into()],
                renamed: vec![],
            }
        );
        let table = read_object(&file);
        assert_eq!(
            table["a@x.fr"],
            json!({ "deviceId": MAC, "ready": true, "at": 5 })
        );
        assert_eq!(
            table["gone@x.fr"],
            json!({ "deviceId": PC1, "ready": false, "at": 5 })
        );
        // Not ready already: untouched, `at` included.
        assert_eq!(table["idle@x.fr"]["at"], 1);

        // The same report again: nothing changes, nothing is written.
        let before = std::fs::read_to_string(&file).unwrap();
        assert!(!report_in(false, &file, &devices, true, 9)
            .unwrap()
            .changed());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before);

        // Another id for the account, then the account back after a gap.
        let other = "b1602f70-c710-4c6a-93b3-c1f136d4d3f6";
        let moved: BTreeMap<String, String> = [("a@x.fr".to_owned(), other.to_owned())].into();
        assert_eq!(
            report_in(false, &file, &moved, true, 10).unwrap().ready,
            vec!["a@x.fr".to_owned()]
        );
        assert_eq!(read_object(&file)["a@x.fr"]["deviceId"], other);
        let back: BTreeMap<String, String> = [("gone@x.fr".to_owned(), PC1.to_owned())].into();
        let applied = report_in(false, &file, &back, true, 11).unwrap();
        assert_eq!(applied.ready, vec!["gone@x.fr".to_owned()]);
        assert_eq!(applied.gone, vec!["a@x.fr".to_owned()]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_report_leaves_an_entry_that_does_not_read_alone() {
        let mut table: Map<String, Value> = serde_json::from_value(json!({
            "odd@x.fr": 3,
            "Mixed@X.fr": { "deviceId": MAC, "ready": true, "at": 1 },
        }))
        .unwrap();
        let devices: BTreeMap<String, String> = [("mixed@x.fr".to_owned(), MAC.to_owned())].into();
        let applied = apply_report(&mut table, &devices, true, 2);
        // The key as written counts for its email: not unreadied, and it
        // gives way to the lowercase one, its entry kept.
        assert_eq!(
            applied,
            Applied {
                renamed: vec!["mixed@x.fr".into()],
                ..Applied::default()
            }
        );
        assert!(!applied.changed());
        assert_eq!(table["odd@x.fr"], 3);
        assert_eq!(
            table["mixed@x.fr"],
            json!({ "deviceId": MAC, "ready": true, "at": 1 })
        );
        assert_eq!(table.len(), 2);
    }

    #[test]
    fn a_reported_email_written_with_capitals_is_recorded_once_lowercased() {
        let dir = temp_dir("report-case");
        let file = dir.join("chrome-mac.json");
        std::fs::write(
            &file,
            json!({
                "Mixed@X.fr": { "deviceId": PC1, "ready": false, "at": 1 },
                "MIXED@x.fr": { "deviceId": PC1, "ready": true, "at": 1 },
            })
            .to_string(),
        )
        .unwrap();
        let devices: BTreeMap<String, String> = [("mixed@x.fr".to_owned(), MAC.to_owned())].into();
        let applied = report_in(false, &file, &devices, true, 4).unwrap();
        assert_eq!(applied.ready, vec!["mixed@x.fr".to_owned()]);
        let table = read_object(&file);
        assert_eq!(table.len(), 1);
        assert_eq!(
            table["mixed@x.fr"],
            json!({ "deviceId": MAC, "ready": true, "at": 4 })
        );

        // Ready already under capitals: renamed, written, nothing to pair.
        std::fs::write(
            &file,
            json!({ "Mixed@X.fr": { "deviceId": MAC, "ready": true, "at": 1 } }).to_string(),
        )
        .unwrap();
        let applied = report_in(false, &file, &devices, true, 6).unwrap();
        assert!(!applied.changed());
        assert_eq!(
            read_object(&file),
            serde_json::from_value::<Map<String, Value>>(json!({
                "mixed@x.fr": { "deviceId": MAC, "ready": true, "at": 1 },
            }))
            .unwrap()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_report_with_an_account_unread_unreadies_nothing_but_readies_its_own() {
        let dir = temp_dir("report-unread");
        let file = dir.join("chrome-mac.json");
        set_mac_device_in(&file, "kept@x.fr", PC1, true, 1).unwrap();
        let devices: BTreeMap<String, String> = [("a@x.fr".to_owned(), MAC.to_owned())].into();
        let applied = report_in(false, &file, &devices, false, 5).unwrap();
        assert_eq!(applied.ready, vec!["a@x.fr".to_owned()]);
        assert!(applied.gone.is_empty());
        let table = read_object(&file);
        assert_eq!(
            table["kept@x.fr"],
            json!({ "deviceId": PC1, "ready": true, "at": 1 })
        );
        assert_eq!(table["a@x.fr"]["ready"], true);

        // An empty report then: still nothing unreadied.
        let before = std::fs::read_to_string(&file).unwrap();
        let applied = report_in(false, &file, &BTreeMap::new(), false, 6).unwrap();
        assert!(!applied.written());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_unread_claude_json_marks_the_accounts_not_all_read() {
        let signed_in = |uuid: &str, email: &str| {
            Some(json!({ "oauthAccount": { "accountUuid": uuid, "emailAddress": email } }))
        };
        let all = pc1_accounts([
            signed_in(UUID_A, " A@X.fr "),
            // Signed out: read, no account.
            Some(json!({ "numStartups": 3 })),
            Some(json!({ "oauthAccount": { "accountUuid": UUID_B } })),
            // No file at all (`account_uuids`): no account, not unread.
            Some(Value::Null),
        ]);
        assert!(all.all_read);
        assert_eq!(
            all.by_uuid,
            [(UUID_A.to_owned(), "a@x.fr".to_owned())].into()
        );

        let one_unread = pc1_accounts([signed_in(UUID_A, "a@x.fr"), None]);
        assert!(!one_unread.all_read);
        assert_eq!(one_unread.by_uuid.len(), 1);
        assert!(pc1_accounts([]).all_read);
    }

    #[test]
    fn the_lab_writes_nothing_of_a_report() {
        let dir = temp_dir("lab-report");
        let file = dir.join("chrome-mac.json");
        let devices: BTreeMap<String, String> = [("a@x.fr".to_owned(), MAC.to_owned())].into();
        assert_eq!(
            report_in(true, &file, &devices, true, 1),
            Ok(Applied::default())
        );
        assert!(!file.exists());
        set_mac_device_in(&file, "b@x.fr", PC1, true, 1).unwrap();
        let before = std::fs::read_to_string(&file).unwrap();
        assert!(!report_in(true, &file, &devices, true, 2).unwrap().changed());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_mac_profile_is_asked_for_once_per_ten_minutes_and_email() {
        let mut asked = BTreeMap::new();
        let t = Instant::now();
        let ask = |asked: &mut BTreeMap<String, Instant>, email: &str, at: Instant| {
            should_ask_setup(false, true, None, asked, email, at)
        };
        assert!(ask(&mut asked, "a@x.fr", t));
        assert!(!ask(&mut asked, "a@x.fr", t + Duration::from_secs(599)));
        assert!(ask(&mut asked, "b@x.fr", t + Duration::from_secs(1)));
        assert!(ask(&mut asked, "a@x.fr", t + SETUP_GAP));
        assert!(!ask(
            &mut asked,
            "a@x.fr",
            t + SETUP_GAP + Duration::from_secs(1)
        ));
    }

    #[test]
    fn the_mac_profile_is_asked_for_only_when_alexis_is_there_without_a_ready_browser() {
        let t = Instant::now();
        let ask = |lab: bool, present: bool, mac: Option<&MacDevice>| {
            should_ask_setup(lab, present, mac, &mut BTreeMap::new(), "a@x.fr", t)
        };
        assert!(ask(false, true, None));
        // Signed out, or its profile closed: asked again.
        assert!(ask(false, true, Some(&mac(false))));
        assert!(!ask(false, true, Some(&mac(true))));
        assert!(!ask(false, false, None));
        // Never in the Lab, and a no is not counted.
        let mut asked = BTreeMap::new();
        assert!(!should_ask_setup(true, true, None, &mut asked, "a@x.fr", t));
        assert!(asked.is_empty());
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

    // ─── Unified Mac app (peer link) ────────────────────────────────

    const ACCOUNT: &str = "0e66a1b2-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
    const OTHER: &str = "6df14d86-3c4d-4e5f-8a9b-0c1d2e3f4a5b";

    fn signed_in_as(uuid: &str, paired: Option<&str>) -> String {
        let extension = paired.map_or(String::new(), |id| {
            format!(r#","chromeExtension":{{"pairedDeviceId":"{id}"}}"#)
        });
        format!(r#"{{"oauthAccount":{{"accountUuid":"{uuid}"}}{extension}}}"#)
    }

    #[test]
    fn only_the_mac_s_sockets_report_its_chrome() {
        assert!(speaks_for_the_mac("client"));
        assert!(speaks_for_the_mac("peer"));
        for other in ["main", "popup-1", "artifact-0", "", "Peer", "peer "] {
            assert!(!speaks_for_the_mac(other), "{other:?}");
        }
    }

    #[test]
    fn one_app_sets_a_mac_profile_up_the_thin_client_first() {
        use crate::remote::mac::ForChrome;
        let both = ForChrome {
            thin: true,
            link: true,
        };
        assert_eq!(setup_event(both), Some(MAC_SETUP_EVENT));
        let thin = ForChrome {
            thin: true,
            link: false,
        };
        assert_eq!(setup_event(thin), Some(MAC_SETUP_EVENT));
        let link = ForChrome {
            thin: false,
            link: true,
        };
        assert_eq!(setup_event(link), Some(LINK_SETUP_EVENT));
        assert_eq!(setup_event(ForChrome::default()), None);
    }

    #[test]
    fn the_mac_hears_each_account_s_wanted_browser() {
        let told = link_pairing(vec![
            (Some(ACCOUNT.into()), Some(MAC.into())),
            // No uuid, or nothing wanted: not told.
            (None, Some(PC1.into())),
            (Some(OTHER.into()), None),
        ]);
        assert_eq!(told, vec![json!({"accountUuid": ACCOUNT, "deviceId": MAC})]);
        let many = (0..40)
            .map(|_| (Some(ACCOUNT.to_owned()), Some(PC1.to_owned())))
            .collect();
        assert_eq!(link_pairing(many).len(), MAX_REPORTED);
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
    fn the_mac_reads_pc1_s_pairing_from_lowercase_uuids_only() {
        let payload = json!([
            {"accountUuid": ACCOUNT, "deviceId": MAC},
            {"accountUuid": ACCOUNT, "deviceId": PC1},
            {"accountUuid": OTHER, "deviceId": "../../etc"},
            {"accountUuid": "not-a-uuid", "deviceId": PC1},
            {"accountUuid": OTHER.to_uppercase(), "deviceId": PC1},
            {"deviceId": PC1},
            "junk",
        ]);
        let wanted = parse_link_pairing(&payload);
        // The first entry of an account stays.
        assert_eq!(
            wanted,
            BTreeMap::from([(ACCOUNT.to_owned(), MAC.to_owned())])
        );
        assert!(parse_link_pairing(&json!({"accountUuid": ACCOUNT})).is_empty());
    }

    #[test]
    fn the_mac_s_own_accounts_follow_pc1_s_pairing() {
        let dir = temp_dir("link");
        let (a, b, c) = (dir.join("a"), dir.join("b"), dir.join("c"));
        for d in [&a, &b, &c] {
            std::fs::create_dir_all(d).unwrap();
        }
        // Paired with pc1's browser: moves to the Mac's.
        let named = claude_json(&a, &signed_in_as(ACCOUNT, Some(PC1)));
        // An account pc1 did not name: left alone.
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
        // Already there: nothing written again. Away: back to pc1's.
        assert!(pair_files(&files, &wanted).is_empty());
        let away = BTreeMap::from([(ACCOUNT.to_owned(), PC1.to_owned())]);
        assert_eq!(
            pair_files(&files, &away),
            vec![(named.clone(), PC1.to_owned())]
        );
        assert_eq!(read(&named)["chromeExtension"]["pairedDeviceId"], PC1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
