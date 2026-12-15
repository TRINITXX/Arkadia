//! Several Claude subscriptions side by side, one per pane.
//!
//! The main account is plain `~/.claude` (+ `~/.claude.json`) and is launched
//! WITHOUT `CLAUDE_CONFIG_DIR`: pointing the variable at `~/.claude` would make
//! Claude Code read `~/.claude/.claude.json` instead of `~/.claude.json`.
//! Every other account lives in `~/.claude-accounts/<id>/`, a config dir whose
//! entries are links back into `~/.claude` (skills, mods, settings, memory,
//! transcripts…) except the per-account ones listed in [`NOT_SHARED`]. Its
//! `.claude.json` cannot be linked (it holds the signed-in identity), so the
//! shareable parts — MCP servers, project trust, onboarding flags — are merged
//! both ways before each launch, as are the MCP OAuth logins of
//! `.credentials.json`.
//!
//! Usage (5-hour / weekly %) lands in `%LOCALAPPDATA%\Arkadia\usage\<id>.json`:
//! written live by a running session (a terminal's status-line script, a
//! chat through [`account_report_usage`]), otherwise polled from the
//! subscription usage endpoint every 30 min. A signed-in
//! account with no 5-hour window running gets a one-word headless message,
//! so its next window starts at once instead of at its next real message.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const MAIN_ID: &str = "main";
const MAX_ACCOUNTS: usize = 6;
/// Account colours, one per account slot (sized by MAX_ACCOUNTS, so raising
/// the cap without a new colour does not compile). Green and amber already
/// mean "idle" / "working" on the agent badges, red is the close button:
/// none of them here.
const PALETTE: [&str; MAX_ACCOUNTS] = [
    "#a78bfa", "#f472b6", "#22d3ee", "#818cf8", "#d4d4d8", "#e879f9",
];
/// Top-level entries of `~/.claude` that belong to one account or one process.
const NOT_SHARED: &[&str] = &[
    ".credentials.json",
    ".claude.json",
    "backups",
    "session-env",
    "statsig",
    "stats-cache.json",
    "daemon",
    "daemon.lock",
    "daemon.log",
    "daemon.status.json",
    ".last-cleanup",
    ".last-update-result.json",
    // Per-account state of the status-line reset notifier.
    "claude-reset-last.txt",
    "claude-reset-notified.txt",
];
/// `.claude.json` preferences seeded into a new account so its first launch
/// skips the onboarding the user already went through.
const SEEDED_PREFS: &[&str] = &[
    "hasCompletedOnboarding",
    "lastOnboardingVersion",
    "installMethod",
    "autoUpdates",
    "autoUpdatesProtectedForNative",
    "verbose",
    "showSpinnerTree",
    "shiftEnterKeyBindingInstalled",
    "hasIdeOnboardingBeenShown",
    "claudeInChromeDefaultEnabled",
    "hasCompletedClaudeInChromeOnboarding",
    "remoteControlAtStartup",
    "prStatusFooterEnabled",
    "agentPushNotifEnabled",
    "effortCalloutDismissed",
    "effortCalloutV2Dismissed",
    "diffSidebarOpen",
    "workflowSizeGuideline",
];
const POLL_EVERY: Duration = Duration::from_secs(30 * 60);
/// Live data older than this no longer counts as live (the UI greys it).
const STALE_AFTER_MS: i64 = 40 * 60 * 1000;
/// A reset counts only this long after its announced time: a hello sent at
/// that very second could land in the window that is ending.
const RESET_MARGIN_S: f64 = 60.0;
/// Pause after a hello whose window no fresh read confirms (refused, signed
/// out, endpoint down): it doubles with each miss in a row, up to the max.
const HELLO_RETRY: Duration = Duration::from_secs(10 * 60);
const HELLO_RETRY_MAX: Duration = Duration::from_secs(5 * 3600);
const HELLO_TIMEOUT: Duration = Duration::from_secs(60);
/// The usage endpoint lists a new window a few seconds late (measured: not
/// yet 4 s after the hello, there 20 s after): one read every this long, for
/// about 30 s in all.
const READ_BACK_EVERY: Duration = Duration::from_secs(10);
const READ_BACK_TRIES: u32 = 3;
/// How long `sync_global` waits for Claude Code's lock on each of its two
/// files that needs a change: it runs under `LOCK`, which synchronous
/// commands on the main thread take too (`accounts_state`), so 300 ms in
/// all at most.
const SYNC_LOCK_WAIT: Duration = Duration::from_millis(150);

/// Serialises every read-modify-write of the registry and of the shared files.
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Account {
    id: String,
    /// Empty = derived from the signed-in plan (see `auto_label`).
    #[serde(default)]
    label: String,
    color: String,
    /// Whether the limit switch may move a chat or a terminal onto this
    /// account (the user's toggle of 28/11/2026). Off, it is only left, never
    /// picked: a chat kept on it (its input's lock) still stays.
    #[serde(default = "default_rotation")]
    rotation: bool,
}

fn default_rotation() -> bool {
    true
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registry {
    current: String,
    accounts: Vec<Account>,
}

#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub pct: f64,
    /// Unix seconds (a float: the status line may send fractions).
    pub resets_at: Option<f64>,
}

/// The week's share one model may use (`limits`, kind `weekly_scoped`):
/// Fable on the plans of 12/11/2026, with its own figure and reset.
#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelWindow {
    /// As the endpoint names it (`Fable`).
    pub model: String,
    pub pct: f64,
    /// Unix seconds.
    pub resets_at: Option<f64>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub five_hour: Option<UsageWindow>,
    pub seven_day: Option<UsageWindow>,
    /// Per-model weekly shares: only the poll knows them, so they live in
    /// their own file (`models_path`), which a live report never rewrites
    /// (the status line script writes the usage file whole).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<ModelWindow>,
    /// Unix milliseconds.
    pub updated_at: i64,
    /// "live" (status line of a running session) or "poll".
    #[serde(default)]
    pub source: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    id: String,
    label: String,
    custom_label: bool,
    color: String,
    rotation: bool,
    email: Option<String>,
    plan: Option<String>,
    logged_in: bool,
    usage: Option<Usage>,
    stale: bool,
}

/// The local model's pseudo-account (`local_model`), offered beside the
/// accounts, never among them: the rotation, the usage and the limit switch
/// never see it.
#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LocalAccountView {
    id: String,
    label: String,
    color: String,
}

/// Antigravity's pseudo-account (`antigravity`), offered beside the
/// subscription accounts, never among them: rotation, Claude usage and
/// limit switch never see it.
#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityAccountView {
    id: String,
    label: String,
    color: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountsState {
    current: String,
    max: usize,
    accounts: Vec<AccountView>,
    /// `None` while the local mode is unavailable (no valid `local-model.json`).
    local: Option<LocalAccountView>,
    /// `None` while the `agy` CLI is not found on this machine.
    antigravity: Option<AntigravityAccountView>,
}

// ─── Paths ──────────────────────────────────────────────────────────

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

fn main_root() -> PathBuf {
    home().join(".claude")
}

fn accounts_root() -> PathBuf {
    home().join(".claude-accounts")
}

fn arkadia_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Arkadia")
}

fn registry_path() -> PathBuf {
    arkadia_dir().join("accounts.json")
}

fn models_path(id: &str) -> PathBuf {
    arkadia_dir().join("usage").join(format!("{id}.models.json"))
}

fn usage_path(id: &str) -> PathBuf {
    arkadia_dir().join("usage").join(format!("{id}.json"))
}

/// A subscription account's id. Never a pseudo-account, the credits' or the
/// local model's: no login, no usage, no hello, no config dir of its own.
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 16
        && id.chars().all(|c| c.is_ascii_alphanumeric())
        && id != crate::credits::ACCOUNT
        && id != crate::local_model::ACCOUNT
        && id != crate::antigravity::ACCOUNT
}

/// Config dir of a secondary account (`None` for the main one).
fn secondary_dir(id: &str) -> Option<PathBuf> {
    (id != MAIN_ID && valid_id(id)).then(|| accounts_root().join(id))
}

fn config_root(id: &str) -> PathBuf {
    secondary_dir(id).unwrap_or_else(main_root)
}

fn global_json(id: &str) -> PathBuf {
    match secondary_dir(id) {
        Some(dir) => dir.join(".claude.json"),
        None => home().join(".claude.json"),
    }
}

/// The `.claude.json` of subscription account `id`, for a writer outside
/// this module (`chrome_pairing`). None for a pseudo-account or a bad id:
/// `global_json` maps those to the main account's file.
pub(crate) fn claude_json_of(id: &str) -> Option<PathBuf> {
    valid_id(id).then(|| global_json(id))
}

/// Every account's id, the main one included.
pub(crate) fn account_ids() -> Vec<String> {
    load_registry().accounts.into_iter().map(|a| a.id).collect()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ─── JSON files ─────────────────────────────────────────────────────

fn read_json(path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()
}

/// Temp file, flush to disk, rename (`durable_file::write_whole`). A rename
/// without the flush is not enough: after the 2026-12-01 crash accounts.json
/// came back empty and Arkadia fell back to the main account alone.
fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    crate::durable_file::write_whole(path, &text).map_err(|e| e.to_string())
}

// ─── Registry ───────────────────────────────────────────────────────

fn load_registry() -> Registry {
    let reg: Registry = fs::read_to_string(registry_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or(Registry {
            current: MAIN_ID.into(),
            accounts: Vec::new(),
        });
    checked_registry(reg)
}

/// The registry as read, made whole: valid ids only, the main account in,
/// and a current account that exists.
fn checked_registry(mut reg: Registry) -> Registry {
    reg.accounts.retain(|a| valid_id(&a.id));
    if !reg.accounts.iter().any(|a| a.id == MAIN_ID) {
        reg.accounts.insert(
            0,
            Account {
                id: MAIN_ID.into(),
                label: String::new(),
                color: PALETTE[0].into(),
                rotation: true,
            },
        );
    }
    // Local and Antigravity pseudo-accounts stay current: whether they can
    // still run is checked when the state is shown (`with_local`,
    // `with_antigravity`), and any terminal falls back to main (`prepare_launch`).
    if reg.current != crate::local_model::ACCOUNT
        && reg.current != crate::antigravity::ACCOUNT
        && !reg.accounts.iter().any(|a| a.id == reg.current)
    {
        reg.current = MAIN_ID.into();
    }
    reg
}

fn save_registry(reg: &Registry) -> Result<(), String> {
    let value = serde_json::to_value(reg).map_err(|e| e.to_string())?;
    write_json(&registry_path(), &value)
}

// ─── Identity ───────────────────────────────────────────────────────

struct Identity {
    email: Option<String>,
    plan: Option<String>,
}

fn identity(id: &str) -> Option<Identity> {
    let json = read_json(&global_json(id))?;
    let acc = json.get("oauthAccount")?;
    let s = |k: &str| acc.get(k).and_then(Value::as_str).map(str::to_string);
    let org_type = s("organizationType").unwrap_or_default();
    let tier = s("organizationRateLimitTier").unwrap_or_default();
    let plan = if org_type.contains("team") || org_type.contains("enterprise") {
        let name = s("organizationName").unwrap_or_else(|| "Team".into());
        Some(name.trim_end_matches("'s Organization").to_string())
    } else if org_type.contains("max") {
        Some(if tier.contains("20x") { "Max 20x" } else { "Max 5x" }.into())
    } else if org_type.contains("pro") {
        Some("Pro".into())
    } else {
        None
    };
    Some(Identity {
        email: s("emailAddress"),
        plan,
    })
}

/// The Claude account's email, as its `.claude.json` records it.
pub fn account_email(id: &str) -> Option<String> {
    identity(id)?.email
}

/// Whether credentials hold a subscription sign-in.
fn signed_in(creds: &Value) -> bool {
    creds.get("claudeAiOauth").is_some()
}

/// Cheap enough for the main thread (`accounts_state`): the file, else on
/// macOS the Keychain as last read off this thread ([`keychain_signed_in`]).
fn logged_in(id: &str) -> bool {
    match read_existing(&config_root(id).join(".credentials.json")) {
        Ok(Some(creds)) => signed_in(&creds),
        Ok(None) => keychain_signed_in(id),
        Err(()) => false,
    }
}

// ─── Credentials ────────────────────────────────────────────────────

/// An account's Claude Code credentials (`claudeAiOauth`, `mcpOAuth`): its
/// `.credentials.json` while there is one, on every platform; on macOS,
/// where Claude Code keeps them in the login Keychain, the item it writes
/// there. Never written back, logged or handed to the page. Off the main
/// thread: on macOS it runs `security`.
fn credentials(id: &str) -> Option<Value> {
    match read_existing(&config_root(id).join(".credentials.json")) {
        Ok(Some(creds)) => Some(creds),
        Ok(None) => keychain_credentials(id),
        Err(()) => None,
    }
}

const KEYCHAIN_SERVICE: &str = "Claude Code-credentials";

/// The Keychain service Claude Code files an account's credentials under on
/// macOS: [`KEYCHAIN_SERVICE`] for the default config dir (the main account,
/// launched without `CLAUDE_CONFIG_DIR`), else `-` and the first 8 hex digits
/// of the SHA-256 of `CLAUDE_CONFIG_DIR` as given. Read on the Mac on
/// 15/12/2026: each `~/.claude-accounts/<id>` matched its item.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn keychain_service(config_dir: Option<&Path>) -> String {
    use sha2::{Digest, Sha256};
    match config_dir {
        None => KEYCHAIN_SERVICE.into(),
        Some(dir) => {
            let digest = Sha256::digest(dir.to_string_lossy().as_bytes());
            let hex: String = digest.iter().take(4).map(|b| format!("{b:02x}")).collect();
            format!("{KEYCHAIN_SERVICE}-{hex}")
        }
    }
}

/// The Keychain item's text, the JSON `.credentials.json` holds. `security
/// -w` prints a secret with a byte it deems unprintable in hex instead: that
/// is decoded first (JSON itself never reads as hex digits only).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_credentials(raw: &[u8]) -> Option<Value> {
    let text = std::str::from_utf8(raw).ok()?.trim();
    let bytes = unhex(text).unwrap_or_else(|| text.as_bytes().to_vec());
    let text = std::str::from_utf8(&bytes).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

/// `text` decoded from hex digits, `None` when it is anything else.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn unhex(text: &str) -> Option<Vec<u8>> {
    let digits = text.bytes().all(|b| b.is_ascii_hexdigit());
    if text.is_empty() || !text.len().is_multiple_of(2) || !digits {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}

/// How long `security` may take: a locked Keychain must not hold the poller.
#[cfg(target_os = "macos")]
const KEYCHAIN_TIMEOUT: Duration = Duration::from_secs(5);
/// After a read that neither found the item nor said it is missing (a locked
/// Keychain asks for its password, then times out): no read for this long,
/// so that password request never comes back every few seconds.
#[cfg(target_os = "macos")]
const KEYCHAIN_BACKOFF: Duration = Duration::from_secs(10 * 60);
#[cfg(target_os = "macos")]
static KEYCHAIN_FAILED_AT: Mutex<Option<Instant>> = Mutex::new(None);

/// One Keychain read: the item's credentials, no item (`security` exit 44),
/// or no answer (locked, timed out, backing off).
#[cfg(target_os = "macos")]
enum KeychainRead {
    Found(Option<Value>),
    Missing,
    Failed,
}

/// The credentials Claude Code keeps in the login Keychain for account `id`.
#[cfg(target_os = "macos")]
fn keychain_credentials(id: &str) -> Option<Value> {
    match read_keychain(id) {
        KeychainRead::Found(creds) => creds,
        KeychainRead::Missing | KeychainRead::Failed => None,
    }
}

/// Read through `/usr/bin/security`, the tool Claude Code writes the items
/// with and the one each item's access list trusts, so no Keychain prompt
/// shows (checked on the Mac on 15/12/2026). Read only: Arkadia never writes
/// there.
#[cfg(target_os = "macos")]
fn read_keychain(id: &str) -> KeychainRead {
    use std::io::Read;
    {
        let failed = KEYCHAIN_FAILED_AT.lock().unwrap_or_else(|e| e.into_inner());
        if failed.is_some_and(|t| t.elapsed() < KEYCHAIN_BACKOFF) {
            return KeychainRead::Failed;
        }
    }
    let failed = || {
        *KEYCHAIN_FAILED_AT.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
        KeychainRead::Failed
    };
    let service = keychain_service(secondary_dir(id).as_deref());
    let Ok(mut child) = Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", &service, "-w"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return failed();
    };
    let Some(mut stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return failed();
    };
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut raw = Vec::new();
        let _ = stdout.read_to_end(&mut raw);
        let _ = tx.send(raw);
    });
    let Ok(raw) = rx.recv_timeout(KEYCHAIN_TIMEOUT) else {
        let _ = child.kill();
        let _ = child.wait();
        return failed();
    };
    match child.wait().ok().and_then(|s| s.code()) {
        Some(0) => KeychainRead::Found(parse_credentials(&raw)),
        // errSecItemNotFound: this account never signed in on this Mac.
        Some(44) => KeychainRead::Missing,
        _ => failed(),
    }
}

#[cfg(not(target_os = "macos"))]
fn keychain_credentials(_id: &str) -> Option<Value> {
    None
}

/// Whether each account's Keychain item holds a sign-in, as last read: the
/// main thread (`accounts_state`) may not run `security`. Booleans only, no
/// credential is kept.
#[cfg(target_os = "macos")]
static KEYCHAIN_SIGNED_IN: Mutex<Vec<(String, bool)>> = Mutex::new(Vec::new());
#[cfg(target_os = "macos")]
static KEYCHAIN_READING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
#[cfg(target_os = "macos")]
static KEYCHAIN_READ_AT: Mutex<Option<Instant>> = Mutex::new(None);
/// One round of `security` per this long at most (the page asks every 15 s).
#[cfg(target_os = "macos")]
const KEYCHAIN_REREAD: Duration = Duration::from_secs(30);

/// macOS: the last read of the account's Keychain sign-in, with a new read
/// started off this thread when due. Elsewhere: no Keychain, never signed in.
#[cfg(target_os = "macos")]
fn keychain_signed_in(id: &str) -> bool {
    reread_keychain();
    KEYCHAIN_SIGNED_IN
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|(known, yes)| known == id && *yes)
}

#[cfg(not(target_os = "macos"))]
fn keychain_signed_in(_id: &str) -> bool {
    false
}

/// Reads every account's Keychain sign-in on a thread, unless a read runs or
/// the last one is recent. An account the Keychain did not answer for keeps
/// its last state.
#[cfg(target_os = "macos")]
fn reread_keychain() {
    use std::sync::atomic::Ordering;
    {
        let at = KEYCHAIN_READ_AT.lock().unwrap_or_else(|e| e.into_inner());
        if at.is_some_and(|t| t.elapsed() < KEYCHAIN_REREAD) {
            return;
        }
    }
    if KEYCHAIN_READING.swap(true, Ordering::AcqRel) {
        return;
    }
    std::thread::spawn(|| {
        let ids = account_ids_locked();
        let before = KEYCHAIN_SIGNED_IN
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let found: Vec<(String, bool)> = ids
            .into_iter()
            .map(|id| {
                let yes = match read_keychain(&id) {
                    KeychainRead::Found(creds) => creds.is_some_and(|c| signed_in(&c)),
                    KeychainRead::Missing => false,
                    KeychainRead::Failed => before.iter().any(|(k, y)| *k == id && *y),
                };
                (id, yes)
            })
            .collect();
        *KEYCHAIN_SIGNED_IN.lock().unwrap_or_else(|e| e.into_inner()) = found;
        *KEYCHAIN_READ_AT.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
        KEYCHAIN_READING.store(false, Ordering::Release);
    });
}

/// Every account's id, read under [`LOCK`].
#[cfg(target_os = "macos")]
fn account_ids_locked() -> Vec<String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    account_ids()
}

// ─── Shared files ───────────────────────────────────────────────────

/// Creates a link in `dir` for every shareable entry of `~/.claude` it lacks.
/// Directories get junctions (no privilege needed), files get symlinks: a
/// hard link would be broken by Claude Code's write-then-rename.
fn ensure_links(dir: &Path) {
    let _ = fs::create_dir_all(dir);
    adopt_sessions_dir(dir);
    let Ok(entries) = fs::read_dir(main_root()) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if NOT_SHARED.contains(&name_str.as_ref()) || name_str.ends_with(".arkadia-tmp") {
            continue;
        }
        let link = dir.join(&name);
        if fs::symlink_metadata(&link).is_ok() {
            continue;
        }
        let target = entry.path();
        let is_dir = fs::metadata(&target).map(|m| m.is_dir()).unwrap_or(false);
        let made = if is_dir {
            make_junction(&link, &target)
        } else {
            make_file_link(&link, &target)
        };
        if let Err(e) = made {
            eprintln!("[accounts] link {} failed: {e}", link.display());
        }
    }
}

/// `sessions` (the registry of running sessions, one `<pid>` file each) used to
/// be per-account, which hid each account's sessions from the others' peer
/// messaging. A real folder left by that era is merged into the main one and
/// removed, so that [`ensure_links`] can replace it with a junction.
fn adopt_sessions_dir(dir: &Path) {
    let own = dir.join("sessions");
    let Ok(meta) = fs::symlink_metadata(&own) else {
        return;
    };
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return;
    }
    let shared = main_root().join("sessions");
    let _ = fs::create_dir_all(&shared);
    if let Ok(entries) = fs::read_dir(&own) {
        for entry in entries.flatten() {
            let to = shared.join(entry.file_name());
            if !to.exists() && fs::rename(entry.path(), &to).is_err() {
                let _ = fs::copy(entry.path(), &to);
            }
        }
    }
    if let Err(e) = fs::remove_dir_all(&own) {
        eprintln!("[accounts] adopt {} failed: {e}", own.display());
    }
}

#[cfg(windows)]
fn make_junction(link: &Path, target: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let status = Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        // CREATE_NO_WINDOW: never flash a console over the app.
        .creation_flags(0x0800_0000)
        .output()
        .map_err(|e| e.to_string())?;
    if status.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&status.stderr).trim().to_string())
    }
}

#[cfg(windows)]
fn make_file_link(link: &Path, target: &Path) -> Result<(), String> {
    std::os::windows::fs::symlink_file(target, link).map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn make_junction(link: &Path, target: &Path) -> Result<(), String> {
    std::os::unix::fs::symlink(target, link).map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn make_file_link(link: &Path, target: &Path) -> Result<(), String> {
    std::os::unix::fs::symlink(target, link).map_err(|e| e.to_string())
}

fn object_at<'a>(root: &'a mut Value, key: &str) -> Option<&'a mut Map<String, Value>> {
    let obj = root.as_object_mut()?;
    obj.entry(key.to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
}

fn map_at(root: &Value, key: &str) -> Map<String, Value> {
    root.get(key)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

/// Reads a file that may legitimately be absent: `Ok(None)` when it does not
/// exist, `Err` when it exists but cannot be read or parsed — the caller must
/// then leave it alone rather than rebuild it from scratch, which would drop
/// the account's login.
fn read_existing(path: &Path) -> Result<Option<Value>, ()> {
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map(Some)
            .map_err(|_| ()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    }
}

/// Three-way merge of one map against the state both sides had after the last
/// sync (`base`): the side that added, edited or removed a key since wins over
/// the side that did not touch it; when both changed it, main wins.
fn merge3(
    main: &Map<String, Value>,
    acc: &Map<String, Value>,
    base: &Map<String, Value>,
) -> Map<String, Value> {
    let keys: std::collections::BTreeSet<&String> =
        main.keys().chain(acc.keys()).chain(base.keys()).collect();
    let mut out = Map::new();
    for k in keys {
        let (m, a, b) = (main.get(k), acc.get(k), base.get(k));
        let pick = if m == a || a == b {
            m
        } else if m == b {
            a
        } else {
            m.or(a)
        };
        if let Some(v) = pick {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

fn set_servers(target: &mut Value, merged: &Map<String, Value>) -> bool {
    match object_at(target, "mcpServers") {
        Some(slot) if slot != merged => {
            *slot = merged.clone();
            true
        }
        _ => false,
    }
}

/// Adds the projects (trust, allowed tools, project MCP servers) the other
/// side knows and this one does not. Never removes anything.
fn add_projects_from(target: &mut Value, other: &Map<String, Value>) -> bool {
    let Some(projects) = object_at(target, "projects") else {
        return false;
    };
    let mut changed = false;
    for (path, op) in other {
        match projects.get_mut(path) {
            None => {
                projects.insert(path.clone(), op.clone());
                changed = true;
            }
            Some(tp) => {
                let Some(other_servers) = op.get("mcpServers").and_then(Value::as_object) else {
                    continue;
                };
                let Some(servers) = object_at(tp, "mcpServers") else {
                    continue;
                };
                for (k, v) in other_servers {
                    if !servers.contains_key(k) {
                        servers.insert(k.clone(), v.clone());
                        changed = true;
                    }
                }
            }
        }
    }
    changed
}

/// Onboarding preferences the user already went through, so a new account's
/// first launch skips them.
fn seed_prefs(target: &mut Value, main: &Value) -> bool {
    let (Some(m), Some(t)) = (main.as_object(), target.as_object_mut()) else {
        return false;
    };
    let mut changed = false;
    for key in SEEDED_PREFS {
        if let (Some(v), false) = (m.get(*key), t.contains_key(*key)) {
            t.insert((*key).to_string(), v.clone());
            changed = true;
        }
    }
    changed
}

/// Copies into `target` the MCP OAuth logins it lacks. Existing entries are
/// never overwritten (no reliable way to tell which copy is newer) and the
/// subscription login (`claudeAiOauth`) is never touched.
fn add_mcp_logins_from(target: &mut Value, source: &Value) -> bool {
    let logins = map_at(source, "mcpOAuth");
    let Some(slot) = object_at(target, "mcpOAuth") else {
        return false;
    };
    let mut changed = false;
    for (k, v) in logins {
        if !slot.contains_key(&k) {
            slot.insert(k, v);
            changed = true;
        }
    }
    changed
}

/// `.claude.json` of a secondary account against `~/.claude.json`. MCP servers
/// go both ways with deletions (three-way merge against the last synced
/// state), projects are only ever added, prefs only seed the secondary.
fn sync_global(dir: &Path) {
    sync_global_in(&home().join(".claude.json"), dir, SYNC_LOCK_WAIT);
}

/// `sync_global` of `main_path` and `dir`'s files. Both are read without
/// Claude Code's lock (`claude_config`): it is only taken, waited for
/// `wait`, for a file that needs a change, which is then re-read and written
/// under it. Most launches change nothing and wait for no lock; a lock held
/// longer skips that file until the next launch, as a failed write did.
fn sync_global_in(main_path: &Path, dir: &Path, wait: Duration) {
    let acc_path = dir.join(".claude.json");
    let base_path = dir.join(".arkadia-sync.json");
    let Some(main) = read_json(main_path) else {
        return;
    };
    let Ok(acc) = read_existing(&acc_path) else {
        return;
    };
    let mut acc = acc.unwrap_or_else(|| Value::Object(Map::new()));
    let base = read_json(&base_path)
        .map(|b| map_at(&b, "mcpServers"))
        .unwrap_or_default();
    let merged = merge3(
        &map_at(&main, "mcpServers"),
        &map_at(&acc, "mcpServers"),
        &base,
    );
    let (main_projects, acc_projects) = (map_at(&main, "projects"), map_at(&acc, "projects"));
    let to_main = |v: &mut Value| set_servers(v, &merged) | add_projects_from(v, &acc_projects);
    let to_acc = |v: &mut Value| {
        set_servers(v, &merged) | add_projects_from(v, &main_projects) | seed_prefs(v, &main)
    };

    // Tried on what was read first: the lock only for a real change.
    if to_main(&mut main.clone()) {
        let _ = crate::claude_config::with_claude_lock(main_path, wait, || {
            if let Some(mut fresh) = read_json(main_path) {
                if to_main(&mut fresh) {
                    let _ = write_json(main_path, &fresh);
                }
            }
        });
    }
    if to_acc(&mut acc) {
        let _ = crate::claude_config::with_claude_lock(&acc_path, wait, || {
            if let Ok(fresh) = read_existing(&acc_path) {
                let mut fresh = fresh.unwrap_or_else(|| Value::Object(Map::new()));
                if to_acc(&mut fresh) {
                    let _ = write_json(&acc_path, &fresh);
                }
            }
        });
    }
    // The base is what BOTH files hold now, so a write lost to a concurrent
    // Claude Code save is never mistaken for a deletion next time.
    let now_main = read_json(main_path)
        .map(|v| map_at(&v, "mcpServers"))
        .unwrap_or_default();
    let now_acc = read_json(&acc_path)
        .map(|v| map_at(&v, "mcpServers"))
        .unwrap_or_default();
    let agreed: Map<String, Value> = now_main
        .into_iter()
        .filter(|(k, v)| now_acc.get(k) == Some(v))
        .collect();
    let _ = write_json(&base_path, &serde_json::json!({ "mcpServers": agreed }));
}

/// MCP logins flow one way only, main → secondary: `~/.claude/.credentials.json`
/// holds the main subscription's single-use refresh token, and a write racing
/// a running Claude Code's refresh would sign it out. It is never written here.
/// Files only: a macOS Keychain item ([`credentials`]) never feeds a file.
fn sync_mcp_logins(dir: &Path) {
    let acc_creds = dir.join(".credentials.json");
    let Some(main) = read_json(&main_root().join(".credentials.json")) else {
        return;
    };
    // Not signed in yet (nothing to add to) or unreadable (left alone).
    let Ok(Some(acc)) = read_existing(&acc_creds) else {
        return;
    };
    if add_mcp_logins_from(&mut acc.clone(), &main) {
        if let Ok(Some(mut fresh)) = read_existing(&acc_creds) {
            if add_mcp_logins_from(&mut fresh, &main) {
                let _ = write_json(&acc_creds, &fresh);
            }
        }
    }
}

/// Brings a secondary account's per-account files in line with the main ones.
fn sync_account(id: &str) {
    let Some(dir) = secondary_dir(id) else { return };
    ensure_links(&dir);
    sync_global(&dir);
    sync_mcp_logins(&dir);
}

/// Config dir to hand a new pane (`CLAUDE_CONFIG_DIR`), after refreshing its
/// shared files. `None` = main account, launched without the variable: the
/// main id, an invalid one (the credits' and the local model's included: a
/// terminal never runs on them), and a removed account (see [`keeps_own_dir`]).
pub fn prepare_launch(account_id: Option<&str>) -> Option<PathBuf> {
    let id = account_id.unwrap_or(MAIN_ID);
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = secondary_dir(id)?;
    let known = load_registry().accounts.iter().any(|a| a.id == id);
    if !keeps_own_dir(known, &dir) {
        return None;
    }
    sync_account(id);
    Some(dir)
}

/// An account missing from the registry still launches on its own folder
/// while that folder is there. On 2026-12-01 a crash emptied the registry:
/// the chats of 4 accounts were started on the main one, hit its weekly limit,
/// and blocked their own accounts in its place. A removed account has its
/// folder renamed aside ([`set_aside`]), so it alone goes to the main one.
fn keeps_own_dir(known: bool, dir: &Path) -> bool {
    known || dir.is_dir()
}

/// Config dir of the account currently selected for new tabs.
pub fn current_launch_dir() -> Option<PathBuf> {
    let current = {
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_registry().current
    };
    prepare_launch(Some(&current))
}

// ─── Memory folder ──────────────────────────────────────────────────

/// Longest project folder name Claude Code uses as is; past it, it appends a
/// hash this code does not reproduce.
const MAX_SLUG: usize = 200;

/// Claude Code's folder name for a project under `projects/`: every UTF-16
/// unit that is not an ASCII letter or digit becomes `-`.
fn project_slug(root: &str) -> Option<String> {
    let slug: String = root
        .encode_utf16()
        .map(|u| match u {
            0x30..=0x39 | 0x41..=0x5a | 0x61..=0x7a => char::from(u as u8),
            _ => '-',
        })
        .collect();
    (slug.len() <= MAX_SLUG).then_some(slug)
}

/// `fs::canonicalize` without Windows' `\\?\` prefix: the spelling Node's
/// `realpath` hands Claude Code.
fn real_path(p: &Path) -> Option<PathBuf> {
    let canon = fs::canonicalize(p).ok()?;
    let s = canon.to_string_lossy();
    Some(match s.strip_prefix(r"\\?\UNC\") {
        Some(rest) => PathBuf::from(format!(r"\\{rest}")),
        None => PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s)),
    })
}

/// `std::path::absolute` with `.` and `..` folded away, as Node's
/// `path.resolve` does: Windows' version folds them, Unix keeps them.
fn resolve_lexically(p: &Path) -> Option<PathBuf> {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in std::path::absolute(p).ok()?.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    Some(out)
}

/// Main working tree of the linked worktree whose `.git` file sits in `root`
/// (the shared git folder itself for a bare repo), checked the way Claude
/// Code checks it. `None` for a plain repo or a submodule.
fn linked_worktree_main(root: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(root.join(".git")).ok()?;
    let gitdir = text.trim().strip_prefix("gitdir:")?.trim();
    let gitdir = resolve_lexically(&root.join(gitdir))?;
    let common = fs::read_to_string(gitdir.join("commondir")).ok()?;
    let common = resolve_lexically(&gitdir.join(common.trim()))?;
    if gitdir.parent()? != common.join("worktrees") {
        return None;
    }
    let back = fs::read_to_string(gitdir.join("gitdir")).ok()?;
    if real_path(&gitdir.join(back.trim()))? != real_path(root)?.join(".git") {
        return None;
    }
    if common.file_name()? != ".git" {
        return (!common.join(".git").exists()).then_some(common);
    }
    common.parent().map(Path::to_path_buf)
}

/// Folder Claude Code keys a project's memory by, and whether it is a git
/// repo: the nearest folder up from `start` holding a `.git`, a linked
/// worktree standing for its main one; else `start`. Claude Code reads these
/// files rather than asking git, so this does too. `None` when a `.git` is a
/// link, which Claude Code leaves undecided.
fn memory_root(start: &Path) -> Option<(PathBuf, bool)> {
    let mut dir = start;
    loop {
        if let Ok(meta) = fs::symlink_metadata(dir.join(".git")) {
            if meta.file_type().is_symlink() {
                return None;
            }
            let root = linked_worktree_main(dir).unwrap_or_else(|| dir.to_path_buf());
            return Some((root, true));
        }
        match dir.parent() {
            Some(parent) => dir = parent,
            None => return Some((start.to_path_buf(), false)),
        }
    }
}

/// A value [`pin_memory_dir`] wrote: `~/.claude/projects/<folder>/memory`.
fn is_pinned(value: &str) -> bool {
    value
        .strip_prefix("~/.claude/projects/")
        .and_then(|rest| rest.strip_suffix("/memory"))
        .is_some_and(|name| {
            !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

/// Points a project's local settings at `dir`. A value pinned here before
/// follows the folder when it is copied or moved; one the user chose stays.
fn with_memory_dir(settings: &mut Value, dir: &str) -> bool {
    let Some(obj) = settings.as_object_mut() else {
        return false;
    };
    match obj.get("autoMemoryDirectory") {
        None => {}
        Some(Value::String(cur)) if cur != dir && is_pinned(cur) => {}
        Some(_) => return false,
    }
    obj.insert("autoMemoryDirectory".into(), Value::String(dir.into()));
    true
}

/// `git -C <cwd> <args>` without a console window. `None` = git missing.
fn git_in(cwd: &Path, args: &[&str]) -> Option<std::process::Output> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(cwd).args(args);
    // Inherited, these would make git answer for another repo.
    for var in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CEILING_DIRECTORIES"] {
        cmd.env_remove(var);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.output().ok()
}

/// A secondary account reaches the memory folder through its `projects`
/// junction. Claude Code resolves it, lands in `~/.claude` (a folder it always
/// protects, ahead of any allow rule) and asks before every memory write.
/// Pointing `autoMemoryDirectory` at the real folder, in the project's local
/// settings, removes the detour. Never touches a file git would show. The
/// home folder is no exception: Claude Code's user settings are
/// `settings.json` only, so `~/.claude/settings.local.json` is just the home
/// project's local file.
pub fn pin_memory_dir(cwd: &Path) {
    let Some(start) = real_path(cwd) else {
        return;
    };
    let Some((root, in_repo)) = memory_root(&start) else {
        return;
    };
    let Some(slug) = project_slug(&root.to_string_lossy()) else {
        return;
    };
    let path = start.join(".claude").join("settings.local.json");
    let Ok(existing) = read_existing(&path) else {
        return;
    };
    let mut settings = existing.unwrap_or_else(|| Value::Object(Map::new()));
    if !with_memory_dir(&mut settings, &format!("~/.claude/projects/{slug}/memory")) {
        return;
    }
    if in_repo
        && !git_in(&start, &["check-ignore", "-q", ".claude/settings.local.json"])
            .is_some_and(|o| o.status.success())
    {
        return;
    }
    let _ = write_json(&path, &settings);
}

// ─── Usage ──────────────────────────────────────────────────────────

/// The per-model shares as the last poll read them.
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct StoredModels {
    models: Vec<ModelWindow>,
    /// Unix milliseconds of that poll.
    updated_at: i64,
}

fn stored_models(id: &str) -> Option<StoredModels> {
    serde_json::from_value(read_json(&models_path(id))?).ok()
}

fn store_models(id: &str, models: Vec<ModelWindow>) {
    let stored = StoredModels {
        models,
        updated_at: now_ms(),
    };
    if let Ok(value) = serde_json::to_value(&stored) {
        let _ = write_json(&models_path(id), &value);
    }
}

fn read_usage(id: &str) -> Option<Usage> {
    let mut usage: Usage = serde_json::from_value(read_json(&usage_path(id))?).ok()?;
    usage.models = stored_models(id).map(|s| s.models).unwrap_or_default();
    // A window whose reset has passed is back to zero.
    let now_s = (now_ms() / 1000) as f64;
    for w in [&mut usage.five_hour, &mut usage.seven_day].into_iter().flatten() {
        if w.resets_at.is_some_and(|r| r <= now_s) {
            w.pct = 0.0;
            w.resets_at = None;
        }
    }
    for w in &mut usage.models {
        if w.resets_at.is_some_and(|r| r <= now_s) {
            w.pct = 0.0;
            w.resets_at = None;
        }
    }
    Some(usage)
}

/// Why an account's Chrome profile is not started ahead (`chrome_view::prestart`).
#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum AheadHold {
    /// Out of the rotation (the user's toggle): an account he hardly uses.
    Never,
    /// Its week is spent: no session runs on it before this reset (Unix seconds).
    Until(f64),
}

/// Whether an account's Chrome profile waits: each profile started ahead
/// holds ~300 MB all day, and an account off the rotation or with no week
/// left runs no session (Alexis, 14/12/2026). A spent week whose reset is
/// unknown holds nothing: the profile would never come back.
fn ahead_hold(rotation: bool, usage: Option<&Usage>, now_s: f64) -> Option<AheadHold> {
    if !rotation {
        return Some(AheadHold::Never);
    }
    let week = usage?.seven_day.as_ref()?;
    let reset = week.resets_at.filter(|r| *r > now_s)?;
    (week.pct >= 100.0).then_some(AheadHold::Until(reset))
}

/// Each account's id, and what holds its Chrome profile back, if anything.
pub(crate) fn ahead_holds() -> Vec<(String, Option<AheadHold>)> {
    let now_s = (now_ms() / 1000) as f64;
    load_registry()
        .accounts
        .into_iter()
        .map(|a| {
            let hold = ahead_hold(a.rotation, read_usage(&a.id).as_ref(), now_s);
            (a.id, hold)
        })
        .collect()
}

fn parse_reset(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_str)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp() as f64)
}

fn parse_window(v: Option<&Value>) -> Option<UsageWindow> {
    let v = v?;
    let pct = v.get("utilization").and_then(Value::as_f64)?;
    let resets_at = parse_reset(v.get("resets_at"));
    Some(UsageWindow { pct, resets_at })
}

/// The endpoint's per-model weekly shares: `limits` entries of kind
/// `weekly_scoped` naming a model (`scope.model.display_name`).
fn parse_model_windows(body: &Value) -> Vec<ModelWindow> {
    let Some(limits) = body.get("limits").and_then(Value::as_array) else {
        return Vec::new();
    };
    limits
        .iter()
        .filter(|l| l.get("kind").and_then(Value::as_str) == Some("weekly_scoped"))
        .filter_map(|l| {
            let model = l
                .pointer("/scope/model/display_name")
                .and_then(Value::as_str)?
                .trim();
            if model.is_empty() {
                return None;
            }
            Some(ModelWindow {
                model: model.to_string(),
                pct: l.get("percent").and_then(Value::as_f64)?,
                resets_at: parse_reset(l.get("resets_at")),
            })
        })
        .collect()
}

/// The usage endpoint's request, with no API key in its env.
fn usage_command(token: &str) -> Command {
    let mut cmd = Command::new(crate::credits::CURL);
    cmd.args(["-s", "-m", "15", "https://api.anthropic.com/api/oauth/usage"])
        .args(["-H", &format!("Authorization: Bearer {token}")])
        .args(["-H", "anthropic-beta: oauth-2025-04-20"])
        .args(["-H", "anthropic-version: 2023-06-01"])
        .args(["-H", "User-Agent: claude-code/2.1.292"]);
    crate::credits::scrub(&mut cmd);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

/// One call to the subscription usage endpoint, with the account's current
/// access token. Never refreshes the token: the refresh token is single-use,
/// and spending it here would sign out the running Claude Code.
fn poll_usage(id: &str) -> Option<Usage> {
    let creds = credentials(id)?;
    let oauth = creds.get("claudeAiOauth")?;
    let token = oauth.get("accessToken").and_then(Value::as_str)?;
    if oauth.get("expiresAt").and_then(Value::as_i64).unwrap_or(0) <= now_ms() {
        return None;
    }
    let out = usage_command(token).output().ok()?;
    let body: Value = serde_json::from_slice(&out.stdout).ok()?;
    let five_hour = parse_window(body.get("five_hour"));
    let seven_day = parse_window(body.get("seven_day"));
    if five_hour.is_none() && seven_day.is_none() {
        return None;
    }
    Some(Usage {
        five_hour,
        seven_day,
        models: parse_model_windows(&body),
        updated_at: now_ms(),
        source: "poll".into(),
    })
}

/// Usage as last stored, passed resets included.
fn stored_usage(id: &str) -> Option<Usage> {
    serde_json::from_value(read_json(&usage_path(id))?).ok()
}

fn store_usage(id: &str, usage: &Usage) {
    if let Ok(value) = serde_json::to_value(usage) {
        let _ = write_json(&usage_path(id), &value);
    }
}

/// Whether a live 5-hour figure may replace the stored one. Within a window
/// usage only climbs: a lower figure for the same window, or an older
/// window, comes from a session that hasn't seen the latest (the status-line
/// script's rule, after 52 % shown instead of 100 % on 26/10/2026). Windows
/// start on 20-minute steps: resets less than 10 min apart are one window.
fn takes_live(old: Option<&UsageWindow>, new: &UsageWindow) -> bool {
    let Some(old) = old else {
        return true;
    };
    let (Some(was), Some(is)) = (old.resets_at, new.resets_at) else {
        return true;
    };
    let gap = is - was;
    !(gap < -600.0 || (gap.abs() <= 600.0 && new.pct < old.pct))
}

/// One window of a live report against the stored one, each window on its
/// own: the live one when it may replace it ([`takes_live`]), else the
/// stored one. A window the chat doesn't know yet keeps the stored one (a
/// chat with no weekly figure erased the poll's).
fn merge_live(old: Option<UsageWindow>, new: Option<UsageWindow>) -> Option<UsageWindow> {
    match new {
        Some(new) if takes_live(old.as_ref(), &new) => Some(new),
        _ => old,
    }
}

/// Whether the account has no 5-hour window running. No data counts as no
/// window: a hello sent where one already runs costs next to nothing. The
/// weekly limit is not checked (the endpoint leaves `seven_day` empty): a
/// hello it refuses is a miss, and misses space out (see [`hello_pause_ms`]).
fn needs_window(usage: Option<&Usage>, now_s: f64) -> bool {
    let resets_at = usage.and_then(|u| u.five_hour.as_ref()).and_then(|w| w.resets_at);
    !resets_at.is_some_and(|r| r + RESET_MARGIN_S > now_s)
}

/// Whether this machine sends the quota hellos: pc1 only, never the Mac
/// (Alexis's choice of 15/12/2026, `docs/portage-mac.md`), whose poll still
/// reads the usage the accounts menu shows.
const SENDS_HELLOS: bool = cfg!(not(target_os = "macos"));

/// Pause before the next hello after `misses` hellos in a row opened no window.
fn hello_pause_ms(misses: u32) -> i64 {
    let first = HELLO_RETRY.as_millis() as i64;
    let doublings = misses.saturating_sub(1).min(16);
    (first << doublings).min(HELLO_RETRY_MAX.as_millis() as i64)
}

/// One tiny headless message as account `id`: the first message after a reset
/// opens the next 5-hour window. Hooks are off (the Stop hook would ring
/// "Claude finished"), and so are tools, MCP servers and the transcript.
fn send_hello(id: &str) -> bool {
    let Some(bin) = crate::claude_cli::claude_binary() else {
        return false;
    };
    let cwd = arkadia_dir().join("quota-ping");
    let _ = fs::create_dir_all(&cwd);
    let mut cmd = hello_command(&bin, id, &cwd);
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let deadline = Instant::now() + HELLO_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(500))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// The hello's `claude -p`, on the account's subscription: never an API key,
/// which Claude Code would take over the claude.ai sign-in.
fn hello_command(bin: &Path, id: &str, cwd: &Path) -> Command {
    let mut cmd = Command::new(bin);
    match secondary_dir(id) {
        Some(dir) => cmd.env("CLAUDE_CONFIG_DIR", dir),
        None => cmd.env_remove("CLAUDE_CONFIG_DIR"),
    };
    crate::credits::scrub(&mut cmd);
    cmd.current_dir(cwd)
        .args(["-p", "--model", "haiku", "--no-session-persistence"])
        .args(["--tools", "", "--strict-mcp-config", "--mcp-config"])
        .arg(r#"{"mcpServers":{}}"#)
        .args(["--settings", r#"{"disableAllHooks":true}"#])
        // The prompt follows a one-value option: after a list option such as
        // `--tools`, it would be read as one more item of the list.
        .args(["--system-prompt", "Reply with one word.", "hello"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

/// Reads the usage back after a hello until the new window shows, so the
/// account displays its next reset. False when it never shows.
fn read_back_window(id: &str) -> bool {
    for _ in 0..READ_BACK_TRIES {
        std::thread::sleep(READ_BACK_EVERY);
        if let Some(mut usage) = poll_usage(id) {
            store_models(id, std::mem::take(&mut usage.models));
            store_usage(id, &usage);
            if !needs_window(Some(&usage), (now_ms() / 1000) as f64) {
                return true;
            }
        }
    }
    false
}

/// Background loop: every account whose usage is older than 30 min (no live
/// session reporting it), or whose per-model shares are (only a poll reads
/// them), gets one poll, at most once per 30 min per account.
/// Then every signed-in account with no 5-hour window running gets a hello.
/// `should_run` is asked each minute: Arkadia Lab stands in only while the
/// daily Arkadia is closed, else the hellos would go out twice. No hello on
/// macOS ([`SENDS_HELLOS`]).
pub fn spawn_usage_poller(should_run: fn() -> bool) {
    // The accounts menu's first read finds the Keychain sign-ins read.
    #[cfg(target_os = "macos")]
    reread_keychain();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(15));
        let mut last_attempt: HashMap<String, i64> = HashMap::new();
        // Per account: time of the last missed hello, misses in a row.
        let mut hello_misses: HashMap<String, (i64, u32)> = HashMap::new();
        loop {
            if !should_run() {
                std::thread::sleep(Duration::from_secs(60));
                continue;
            }
            let ids: Vec<String> = {
                let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
                load_registry().accounts.into_iter().map(|a| a.id).collect()
            };
            let now = now_ms();
            let every = POLL_EVERY.as_millis() as i64;
            for id in &ids {
                let fresh = stored_usage(id).is_some_and(|u| now - u.updated_at < every);
                // A live session keeps the usage fresh, never the per-model
                // shares: those ask for a poll on their own.
                let models_fresh =
                    stored_models(id).is_some_and(|m| now - m.updated_at < every);
                let tried = last_attempt.get(id).is_some_and(|t| now - t < every);
                if (fresh && models_fresh) || tried {
                    continue;
                }
                last_attempt.insert(id.clone(), now);
                if let Some(mut usage) = poll_usage(id) {
                    store_models(id, std::mem::take(&mut usage.models));
                    // Live figures, fresher than a poll, keep their place.
                    if !fresh {
                        store_usage(id, &usage);
                    }
                }
            }
            let hello_ids: &[String] = if SENDS_HELLOS { &ids } else { &[] };
            for id in hello_ids {
                // A hello and its read-back can take two minutes: the clock is
                // read per account.
                let now = now_ms();
                if !needs_window(stored_usage(id).as_ref(), (now / 1000) as f64) {
                    hello_misses.remove(id);
                    continue;
                }
                let misses = hello_misses.get(id).copied();
                let waiting = misses.is_some_and(|(at, n)| now - at < hello_pause_ms(n));
                if waiting || !logged_in(id) {
                    continue;
                }
                // A round can last minutes: the daily Arkadia opened since
                // takes over now, not after a second hello.
                if !should_run() {
                    break;
                }
                let opened = send_hello(id) && read_back_window(id);
                if opened {
                    hello_misses.remove(id);
                } else {
                    let n = misses.map_or(0, |(_, n)| n);
                    hello_misses.insert(id.clone(), (now, n + 1));
                }
            }
            std::thread::sleep(Duration::from_secs(60));
        }
    });
}

// ─── Commands ───────────────────────────────────────────────────────

fn auto_label(id: &str, ident: Option<&Identity>) -> String {
    match ident.and_then(|i| i.plan.clone()) {
        Some(plan) => plan,
        None if id == MAIN_ID => "Principal".into(),
        None => "Non connecté".into(),
    }
}

/// The current account as shown, and the local model's pseudo-account while
/// its mode can run: unavailable, a current `local` shows as the main one.
fn with_local(
    current: String,
    config: Result<crate::local_model::Config, String>,
) -> (String, Option<LocalAccountView>) {
    let local = config.ok().map(|config| LocalAccountView {
        id: crate::local_model::ACCOUNT.into(),
        label: config.account_label(),
        color: crate::local_model::COLOR.into(),
    });
    let current = if current == crate::local_model::ACCOUNT && local.is_none() {
        MAIN_ID.into()
    } else {
        current
    };
    (current, local)
}

/// The current account as shown, and Antigravity's pseudo-account while `agy`
/// is installed: unavailable, a current `antigravity` shows as the main one.
fn with_antigravity(
    current: String,
    available: bool,
) -> (String, Option<AntigravityAccountView>) {
    let antigravity = available.then(|| AntigravityAccountView {
        id: crate::antigravity::ACCOUNT.into(),
        label: crate::antigravity::LABEL.into(),
        color: crate::antigravity::COLOR.into(),
    });
    let current = if current == crate::antigravity::ACCOUNT && antigravity.is_none() {
        MAIN_ID.into()
    } else {
        current
    };
    (current, antigravity)
}

#[tauri::command]
pub fn accounts_state() -> AccountsState {
    let reg = {
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_registry()
    };
    // On the main thread: cached availability only, no disk access.
    let (current, local) = with_local(reg.current, crate::local_model::known_config());
    let (current, antigravity) =
        with_antigravity(current, crate::antigravity::known_binary().is_ok());
    let now = now_ms();
    let accounts = reg
        .accounts
        .iter()
        .map(|a| {
            let ident = identity(&a.id);
            let usage = read_usage(&a.id);
            let stale = usage
                .as_ref()
                .is_none_or(|u| now - u.updated_at > STALE_AFTER_MS);
            AccountView {
                id: a.id.clone(),
                label: if a.label.is_empty() {
                    auto_label(&a.id, ident.as_ref())
                } else {
                    a.label.clone()
                },
                custom_label: !a.label.is_empty(),
                color: a.color.clone(),
                rotation: a.rotation,
                email: ident.as_ref().and_then(|i| i.email.clone()),
                plan: ident.as_ref().and_then(|i| i.plan.clone()),
                logged_in: logged_in(&a.id),
                usage,
                stale,
            }
        })
        .collect();
    AccountsState {
        current,
        max: MAX_ACCOUNTS,
        accounts,
        local,
        antigravity,
    }
}

/// A chat's live usage of its account (its rate limits), stored as the
/// status line of a terminal session stores it: since the chats replaced the
/// terminals (01/11/2026), the Comptes menu only had the 30-min poll, 64 %
/// shown for an account at 100 % (02/11/2026).
/// Off the main thread (it reads and writes files), so concurrent with
/// itself: one lock over the check, the read and the write, or two chats of
/// one account reporting at once could write the lower figure last.
#[tauri::command(async)]
pub fn account_report_usage(
    id: String,
    five_hour: Option<UsageWindow>,
    seven_day: Option<UsageWindow>,
) -> Result<(), String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if !valid_id(&id) || !load_registry().accounts.iter().any(|a| a.id == id) {
        return Err(format!("compte inconnu : {id}"));
    }
    let old = stored_usage(&id).unwrap_or_default();
    let five_hour = merge_live(old.five_hour.clone(), five_hour);
    let seven_day = merge_live(old.seven_day.clone(), seven_day);
    // Nothing new: the stored figure keeps its age, and the poll its turn.
    if five_hour == old.five_hour && seven_day == old.seven_day {
        return Ok(());
    }
    store_usage(
        &id,
        &Usage {
            five_hour,
            seven_day,
            // Kept in their own file (`store_models`): only the poll has them.
            models: Vec::new(),
            updated_at: now_ms(),
            source: "live".into(),
        },
    );
    Ok(())
}

/// Registers a new account and prepares its config dir. It does NOT become
/// current: the UI does that once the login tab is actually open, so an
/// aborted add never leaves new tabs on a signed-out account. Async so the
/// first sync (one `mklink` per shared folder) runs off the main thread.
#[tauri::command]
pub async fn account_add() -> Result<String, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut reg = load_registry();
    if reg.accounts.len() >= MAX_ACCOUNTS {
        return Err(format!("{MAX_ACCOUNTS} comptes au maximum"));
    }
    let id: String = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
    let color = PALETTE
        .iter()
        .find(|c| !reg.accounts.iter().any(|a| a.color == **c))
        .unwrap_or(&PALETTE[0])
        .to_string();
    reg.accounts.push(Account {
        id: id.clone(),
        label: String::new(),
        color,
        rotation: true,
    });
    sync_account(&id);
    save_registry(&reg)?;
    Ok(id)
}

/// Forgets an account. Its config dir is renamed aside, never deleted: it is
/// full of junctions into `~/.claude`, and a recursive delete that followed
/// one would wipe the shared data.
#[tauri::command]
pub async fn account_remove(id: String) -> Result<(), String> {
    if id == MAIN_ID {
        return Err("le compte principal ne se retire pas".into());
    }
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // The folder goes aside first and must: a launch keeps a folder still
    // there (`keeps_own_dir`), so a failed rename leaves the account listed.
    let aside = match secondary_dir(&id) {
        Some(_) => set_aside(&accounts_root(), &id)
            .map_err(|e| format!("dossier du compte occupé, réessayer : {e}"))?,
        None => None,
    };
    let mut reg = load_registry();
    reg.accounts.retain(|a| a.id != id);
    if reg.current == id {
        reg.current = MAIN_ID.into();
    }
    if let Err(e) = save_registry(&reg) {
        if let Some(aside) = aside {
            let _ = fs::rename(aside, accounts_root().join(&id));
        }
        return Err(e);
    }
    let _ = fs::remove_file(usage_path(&id));
    Ok(())
}

/// Renames `<root>/<id>` to `<id>.removed-<ms>`, a name `valid_id` refuses,
/// so it never reads as an account again. `Ok(None)`: no folder to move.
fn set_aside(root: &Path, id: &str) -> std::io::Result<Option<PathBuf>> {
    let dir = root.join(id);
    if !dir.exists() {
        return Ok(None);
    }
    let aside = root.join(format!("{id}.removed-{}", now_ms()));
    fs::rename(&dir, &aside)?;
    Ok(Some(aside))
}

#[tauri::command]
pub fn account_update(
    id: String,
    label: Option<String>,
    color: Option<String>,
    rotation: Option<bool>,
) -> Result<(), String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut reg = load_registry();
    let acc = reg
        .accounts
        .iter_mut()
        .find(|a| a.id == id)
        .ok_or("compte inconnu")?;
    if let Some(label) = label {
        acc.label = label.trim().chars().take(24).collect();
    }
    if let Some(color) = color {
        if PALETTE.contains(&color.as_str()) {
            acc.color = color;
        }
    }
    if let Some(rotation) = rotation {
        acc.rotation = rotation;
    }
    save_registry(&reg)
}

/// The account of new tabs. Local and Antigravity only while available:
/// their `Err` says why not.
#[tauri::command]
pub fn account_set_current(id: String) -> Result<(), String> {
    let local = id == crate::local_model::ACCOUNT;
    let antigravity = id == crate::antigravity::ACCOUNT;
    if local {
        // On the main thread: the config as last read, no disk access.
        crate::local_model::known_config()?;
    }
    if antigravity {
        // On the main thread: cached binary check only, no disk access.
        crate::antigravity::known_binary()?;
    }
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut reg = load_registry();
    if !local && !antigravity && !reg.accounts.iter().any(|a| a.id == id) {
        return Err("compte inconnu".into());
    }
    reg.current = id;
    save_registry(&reg)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn holds_the_chrome_of_an_account_that_runs_no_session() {
        let week = |pct, resets_at| Usage {
            seven_day: Some(UsageWindow { pct, resets_at }),
            ..Usage::default()
        };
        // Off the rotation: never, whatever its week.
        assert_eq!(ahead_hold(false, None, 100.0), Some(AheadHold::Never));
        // Its week spent: until the reset.
        assert_eq!(
            ahead_hold(true, Some(&week(100.0, Some(500.0))), 100.0),
            Some(AheadHold::Until(500.0))
        );
        // Some week left, a reset passed or unknown, no usage read: started ahead.
        assert_eq!(ahead_hold(true, Some(&week(99.0, Some(500.0))), 100.0), None);
        assert_eq!(ahead_hold(true, Some(&week(100.0, Some(50.0))), 100.0), None);
        assert_eq!(ahead_hold(true, Some(&week(100.0, None)), 100.0), None);
        assert_eq!(ahead_hold(true, None, 100.0), None);
    }

    fn m(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap()
    }

    #[test]
    fn an_account_saved_before_the_rotation_toggle_stays_in_rotation() {
        let reg: Registry = serde_json::from_value(json!({
            "current": "main",
            "accounts": [
                { "id": "main", "color": "#a78bfa" },
                { "id": "b", "color": "#f472b6", "rotation": false },
            ],
        }))
        .unwrap();
        assert!(reg.accounts[0].rotation);
        assert!(!reg.accounts[1].rotation);
    }

    #[test]
    fn merge3_keeps_additions_from_both_sides_on_first_sync() {
        let out = merge3(&m(json!({"exa": 1})), &m(json!({"stripe": 2})), &Map::new());
        assert_eq!(Value::Object(out), json!({"exa": 1, "stripe": 2}));
    }

    #[test]
    fn merge3_propagates_a_deletion_and_an_edit() {
        let base = m(json!({"exa": 1, "stripe": 2}));
        // exa removed on main, stripe edited on the secondary.
        let out = merge3(&m(json!({"stripe": 2})), &m(json!({"exa": 1, "stripe": 3})), &base);
        assert_eq!(Value::Object(out), json!({"stripe": 3}));
    }

    #[test]
    fn merge3_lets_main_win_a_conflict() {
        let base = m(json!({"exa": 1}));
        let out = merge3(&m(json!({"exa": 2})), &m(json!({"exa": 3})), &base);
        assert_eq!(Value::Object(out), json!({"exa": 2}));
    }

    #[test]
    fn mcp_logins_only_fill_gaps_and_never_touch_the_subscription() {
        let main = json!({
            "claudeAiOauth": {"accessToken": "main"},
            "mcpOAuth": {"cf": {"accessToken": "new"}, "only-main": {}}
        });
        let mut acc = json!({
            "claudeAiOauth": {"accessToken": "acc"},
            "mcpOAuth": {"cf": {"accessToken": "old"}}
        });
        assert!(add_mcp_logins_from(&mut acc, &main));
        assert_eq!(acc["mcpOAuth"]["cf"]["accessToken"], "old");
        assert!(acc["mcpOAuth"].get("only-main").is_some());
        assert_eq!(acc["claudeAiOauth"]["accessToken"], "acc");
        assert!(!add_mcp_logins_from(&mut acc, &main));
    }

    #[test]
    fn projects_and_prefs_are_added_never_removed() {
        let main = json!({
            "projects": {"C:/p": {"hasTrustDialogAccepted": true}},
            "hasCompletedOnboarding": true,
            "oauthAccount": {"emailAddress": "a@x"}
        });
        let mut acc = json!({
            "projects": {"C:/q": {}},
            "oauthAccount": {"emailAddress": "b@x"}
        });
        assert!(add_projects_from(&mut acc, &map_at(&main, "projects")));
        assert!(seed_prefs(&mut acc, &main));
        assert!(acc["projects"].get("C:/q").is_some());
        assert_eq!(acc["projects"]["C:/p"]["hasTrustDialogAccepted"], true);
        assert_eq!(acc["hasCompletedOnboarding"], true);
        assert_eq!(acc["oauthAccount"]["emailAddress"], "b@x");
    }

    #[test]
    fn project_slug_matches_claude_code_folder_names() {
        assert_eq!(
            project_slug(r"C:\Users\TRINITX\Desktop\Claude Desktop\Assets IA").as_deref(),
            Some("C--Users-TRINITX-Desktop-Claude-Desktop-Assets-IA")
        );
        // One dash per UTF-16 unit: two for an emoji.
        assert_eq!(project_slug("C:/Données/😀").as_deref(), Some("C--Donn-es---"));
        assert_eq!(project_slug(&"a".repeat(201)), None);
    }

    /// A linked worktree: `<meta>` is its folder under the shared git folder.
    fn fake_worktree(tree: &Path, meta: &Path) {
        fs::create_dir_all(meta).unwrap();
        fs::create_dir_all(tree.join("sub")).unwrap();
        fs::write(meta.join("commondir"), "../..\n").unwrap();
        let back = format!("{}\n", tree.join(".git").display());
        fs::write(meta.join("gitdir"), back).unwrap();
        fs::write(tree.join(".git"), format!("gitdir: {}\n", meta.display())).unwrap();
    }

    #[test]
    fn linked_worktrees_share_the_main_repo_memory() {
        let tmp = std::env::temp_dir().join(format!("arkadia-memroot-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let app_git = tmp.join("app").join(".git");
        fake_worktree(&tmp.join("app-feat"), &app_git.join("worktrees").join("feat"));
        let bare = tmp.join("proj").join(".bare");
        fake_worktree(&tmp.join("proj").join("main"), &bare.join("worktrees").join("main"));

        let from_sub = memory_root(&tmp.join("app-feat").join("sub"));
        assert_eq!(from_sub, Some((tmp.join("app"), true)));
        // Bare repo: the shared git folder itself, as Claude Code keys it.
        assert_eq!(memory_root(&tmp.join("proj").join("main")), Some((bare, true)));
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn syncs_without_claude_code_s_lock_until_a_file_needs_a_change() {
        let tmp = std::env::temp_dir().join(format!("arkadia-synclock-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let acc_dir = tmp.join("acc");
        fs::create_dir_all(&acc_dir).unwrap();
        let (main_path, acc_path) = (tmp.join(".claude.json"), acc_dir.join(".claude.json"));
        let synced = json!({"mcpServers": {"a": {"command": "x"}}, "projects": {}});
        write_json(&main_path, &synced).unwrap();
        write_json(&acc_path, &synced).unwrap();
        // Claude Code holds both locks.
        let locks = [&main_path, &acc_path].map(|p| crate::claude_config::lock_dir(p));
        for lock in &locks {
            fs::create_dir(lock).unwrap();
        }
        let started = Instant::now();
        sync_global_in(&main_path, &acc_dir, Duration::from_secs(3));
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "nothing to change, no wait"
        );

        // A server added on main: the secondary waits for its lock.
        let added =
            json!({"mcpServers": {"a": {"command": "x"}, "b": {"command": "y"}}, "projects": {}});
        write_json(&main_path, &added).unwrap();
        sync_global_in(&main_path, &acc_dir, Duration::from_millis(100));
        assert_eq!(read_json(&acc_path), Some(synced));
        fs::remove_dir(&locks[1]).unwrap();
        sync_global_in(&main_path, &acc_dir, Duration::from_millis(100));
        assert_eq!(read_json(&acc_path), Some(added));
        assert!(locks[0].is_dir() && !locks[1].exists());
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn an_account_missing_from_a_lost_registry_keeps_its_own_folder() {
        let tmp = std::env::temp_dir().join(format!("arkadia-owndir-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        for id in ["6c78197d", "1e37cada"] {
            fs::create_dir_all(tmp.join(id)).unwrap();
        }
        assert!(keeps_own_dir(true, &tmp.join("6c78197d")));
        assert!(keeps_own_dir(false, &tmp.join("6c78197d")));

        // A removed account: its folder set aside, under a name no id takes.
        let aside = set_aside(&tmp, "1e37cada").unwrap().unwrap();
        assert!(!keeps_own_dir(false, &tmp.join("1e37cada")));
        assert!(!valid_id(&aside.file_name().unwrap().to_string_lossy()));
        assert_eq!(set_aside(&tmp, "1e37cada").unwrap(), None);
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn a_pinned_memory_dir_follows_the_folder_but_a_user_choice_stays() {
        let (a, b) = ("~/.claude/projects/C--a/memory", "~/.claude/projects/C--b/memory");
        let mut s = json!({"enabledMcpjsonServers": ["blender"]});
        assert!(with_memory_dir(&mut s, a));
        assert!(!with_memory_dir(&mut s, a));
        assert!(with_memory_dir(&mut s, b));
        assert_eq!(s["autoMemoryDirectory"], b);
        assert_eq!(s["enabledMcpjsonServers"][0], "blender");
        let mut own = json!({"autoMemoryDirectory": "D:/notes"});
        assert!(!with_memory_dir(&mut own, b));
        assert_eq!(own["autoMemoryDirectory"], "D:/notes");
    }

    #[test]
    fn a_live_figure_never_goes_back_within_its_window() {
        let w = |pct, resets_at| UsageWindow {
            pct,
            resets_at: Some(resets_at),
        };
        let now = 1_000_000.0;
        // The poll's 64 %, then the chat's 100 % of the same window.
        assert!(takes_live(Some(&w(64.0, now)), &w(100.0, now + 1.0)));
        // A chat that hadn't seen the latest: lower, same window.
        assert!(!takes_live(Some(&w(100.0, now)), &w(64.0, now)));
        // An older window, a newer one.
        assert!(!takes_live(Some(&w(10.0, now)), &w(90.0, now - 18_000.0)));
        assert!(takes_live(Some(&w(100.0, now)), &w(2.0, now + 18_000.0)));
        // Nothing stored, or no reset to compare.
        assert!(takes_live(None, &w(5.0, now)));
        let unknown = UsageWindow {
            pct: 50.0,
            resets_at: None,
        };
        assert!(takes_live(Some(&unknown), &w(5.0, now)));
    }

    #[test]
    fn a_window_the_chat_doesnt_know_keeps_the_stored_one() {
        let week = UsageWindow {
            pct: 40.0,
            resets_at: Some(2_000_000.0),
        };
        assert_eq!(merge_live(Some(week.clone()), None), Some(week.clone()));
        let lower = UsageWindow {
            pct: 10.0,
            ..week.clone()
        };
        assert_eq!(merge_live(Some(week.clone()), Some(lower)), Some(week));
    }

    #[test]
    fn the_polls_model_shares_come_from_the_scoped_weekly_limits() {
        // Shaped like the endpoint's answer of 12/11/2026 (account 3).
        let body = serde_json::json!({
            "limits": [
                { "kind": "session", "percent": 64, "scope": null,
                  "resets_at": "2026-11-12T14:10:00.221218+00:00" },
                { "kind": "weekly_all", "percent": 54, "scope": null,
                  "resets_at": "2026-11-15T06:59:59.221240+00:00" },
                { "kind": "weekly_scoped", "percent": 33,
                  "resets_at": "2026-11-15T07:00:00.221404+00:00",
                  "scope": { "model": { "id": null, "display_name": "Fable" }, "surface": null } },
                { "kind": "weekly_scoped", "percent": 10,
                  "scope": { "model": null, "surface": "cowork" } }
            ]
        });
        assert_eq!(
            parse_model_windows(&body),
            vec![ModelWindow {
                model: "Fable".into(),
                pct: 33.0,
                resets_at: Some(1_794_726_000.0),
            }]
        );
        assert!(parse_model_windows(&serde_json::json!({ "limits": null })).is_empty());
    }

    #[test]
    fn a_hello_is_due_only_with_no_window_running() {
        let usage = |pct, resets_at| Usage {
            five_hour: Some(UsageWindow { pct, resets_at }),
            ..Default::default()
        };
        let now = 1_000_000.0;
        assert!(needs_window(None, now));
        assert!(needs_window(Some(&Usage::default()), now));
        assert!(needs_window(Some(&usage(0.0, None)), now));
        assert!(!needs_window(Some(&usage(100.0, Some(now + 600.0))), now));
        // Reset ten seconds ago: the margin is not over yet.
        assert!(!needs_window(Some(&usage(100.0, Some(now - 10.0))), now));
        assert!(needs_window(Some(&usage(100.0, Some(now - 120.0))), now));
    }

    #[test]
    fn missed_hellos_space_out_up_to_five_hours() {
        let min = 60 * 1000;
        assert_eq!(hello_pause_ms(1), 10 * min);
        assert_eq!(hello_pause_ms(2), 20 * min);
        assert_eq!(hello_pause_ms(5), 160 * min);
        assert_eq!(hello_pause_ms(6), 300 * min);
        assert_eq!(hello_pause_ms(u32::MAX), 300 * min);
    }

    #[test]
    fn only_pc1_sends_the_quota_hellos() {
        assert_eq!(SENDS_HELLOS, !cfg!(target_os = "macos"));
    }

    #[test]
    fn keychain_services_follow_claude_code_s_naming() {
        assert_eq!(keychain_service(None), "Claude Code-credentials");
        // Read on the Mac: the item of the account launched with this dir.
        let dir = Path::new("/Users/trinitx/.claude-accounts/1e37cada");
        assert_eq!(
            keychain_service(Some(dir)),
            "Claude Code-credentials-bdce38a7"
        );
        // Hashed as given: a trailing slash names another item.
        let slashed = Path::new("/Users/trinitx/.claude-accounts/1e37cada/");
        assert_ne!(keychain_service(Some(slashed)), keychain_service(Some(dir)));
    }

    #[test]
    fn a_keychain_item_parses_like_the_credentials_file() {
        let raw = br#"{"claudeAiOauth":{"accessToken":"t","expiresAt":1},"mcpOAuth":{}}
"#;
        let creds = parse_credentials(raw).unwrap();
        assert!(signed_in(&creds));
        assert_eq!(creds["claudeAiOauth"]["expiresAt"], 1);
        assert!(!signed_in(
            &parse_credentials(br#"{"mcpOAuth":{}}"#).unwrap()
        ));
        assert!(parse_credentials(b"").is_none());
        // Printed in hex by `security` (a non-ASCII byte): decoded.
        let hex: String = r#"{"claudeAiOauth":{},"mcpOAuth":{"é":1}}"#
            .bytes()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert!(signed_in(&parse_credentials(hex.as_bytes()).unwrap()));
        assert!(parse_credentials(b"7b2263").is_none());
        assert!(parse_credentials(&[0xff, 0xfe]).is_none());
    }

    #[test]
    fn the_credits_account_is_no_subscription_and_pays_no_hello() {
        // Never in the registry: no hello, no usage poll, no login check.
        assert!(!valid_id(crate::credits::ACCOUNT));
        assert!(secondary_dir(crate::credits::ACCOUNT).is_none());
        assert!(valid_id("1e37cada"));
        let removed = |cmd: &Command| {
            cmd.get_envs()
                .any(|(k, v)| k == crate::credits::KEY_VAR && v.is_none())
        };
        // A key Arkadia inherited never reaches the hello nor the poll.
        let hello = hello_command(Path::new("claude"), "1e37cada", Path::new("."));
        assert!(removed(&hello));
        assert!(!hello.get_args().any(|a| a.to_string_lossy().contains("sk-ant")));
        assert!(removed(&usage_command("token")));
    }

    #[test]
    fn the_local_model_is_no_subscription_and_never_runs_a_terminal() {
        let local = crate::local_model::ACCOUNT;
        assert!(!valid_id(local));
        assert!(secondary_dir(local).is_none());
        // A terminal on it launches on the main account.
        assert_eq!(prepare_launch(Some(local)), None);
        // Never in the list, but it stays current; an unknown id does not.
        let reg = |current: &str| {
            checked_registry(
                serde_json::from_value(json!({
                    "current": current,
                    "accounts": [
                        { "id": "main", "color": "#a78bfa" },
                        { "id": "local", "color": "#a3e635" },
                    ],
                }))
                .unwrap(),
            )
        };
        let kept = reg(local);
        assert_eq!(kept.current, local);
        assert!(kept.accounts.iter().all(|a| a.id != local));
        assert_eq!(reg("gone").current, MAIN_ID);
    }

    #[test]
    fn the_local_model_shows_beside_the_accounts_only_while_it_can_run() {
        let local = crate::local_model::ACCOUNT;
        let config: crate::local_model::Config = serde_json::from_value(json!({
            "label": "Flash-Next",
            "model": "qwen-local",
            "python": "C:/Strata/python.exe",
            "server": "C:/Strata/serve/server.py",
            "cwd": "C:/Strata",
            "config": "C:/Strata/run.json",
        }))
        .unwrap();
        let (current, view) = with_local(local.into(), Ok(config.clone()));
        assert_eq!(current, local);
        assert_eq!(
            view,
            Some(LocalAccountView {
                id: local.into(),
                label: "Local (Flash-Next)".into(),
                color: crate::local_model::COLOR.into(),
            })
        );
        assert_eq!(with_local("1e37cada".into(), Ok(config)).0, "1e37cada");
        // Unavailable: not offered, and a current local shows as the main one.
        let missing = || Err("Mode local indisponible : pas de local-model.json".to_string());
        assert_eq!(
            with_local(local.into(), missing()),
            (MAIN_ID.to_string(), None)
        );
        assert_eq!(with_local("1e37cada".into(), missing()).0, "1e37cada");
    }

    #[test]
    fn antigravity_is_no_subscription_and_never_runs_a_terminal() {
        let ag = crate::antigravity::ACCOUNT;
        assert!(!valid_id(ag));
        assert!(secondary_dir(ag).is_none());
        assert_eq!(prepare_launch(Some(ag)), None);
        let reg = checked_registry(
            serde_json::from_value(json!({
                "current": ag,
                "accounts": [
                    { "id": "main", "color": "#a78bfa" },
                    { "id": "antigravity", "color": "#38bdf8" },
                ],
            }))
            .unwrap(),
        );
        assert_eq!(reg.current, ag);
        assert!(reg.accounts.iter().all(|a| a.id != ag));
        let (cur, view) = with_antigravity(ag.into(), true);
        assert_eq!(cur, ag);
        assert_eq!(
            view,
            Some(AntigravityAccountView {
                id: ag.into(),
                label: crate::antigravity::LABEL.into(),
                color: crate::antigravity::COLOR.into(),
            })
        );
        assert_eq!(with_antigravity(ag.into(), false), (MAIN_ID.into(), None));
    }

    /// Sends one real message. Run it on an account with no window running
    /// (right after its reset): `ARKADIA_HELLO_ACCOUNT=<id> cargo test --release
    /// --lib -- --ignored --nocapture real_hello_opens_a_window` (main by default).
    #[test]
    #[ignore]
    fn real_hello_opens_a_window() {
        let id = std::env::var("ARKADIA_HELLO_ACCOUNT").unwrap_or_else(|_| MAIN_ID.into());
        let sent_at = (now_ms() / 1000) as f64;
        assert!(send_hello(&id), "the CLI did not answer");
        assert!(read_back_window(&id), "no window after the hello");
        let usage = stored_usage(&id).expect("usage not stored");
        let resets_at = usage.five_hour.and_then(|w| w.resets_at).unwrap();
        let hours = (resets_at - sent_at) / 3600.0;
        println!("hello at {sent_at}, next reset {resets_at} ({hours:.3} h later)");
        // A window starts at the 20-minute slot of its first message: its
        // reset comes 4 h 40 to 5 h after the hello.
        assert!(hours > 4.6, "the hello opened no new window");
    }
}
