//! The local model (pseudo-account [`ACCOUNT`]): a chat whose Claude Code
//! talks to a model served on this PC (Strata, an Anthropic-compatible
//! server) instead of Anthropic. Its chat server runs on the main config
//! dir, as the credits' one does (`chat::server_command`): the user's
//! skills, CLAUDE.md, memories and sessions. Never a terminal: a pane on
//! this account launches on the main one (`accounts::prepare_launch`).
//!
//! `%LOCALAPPDATA%\Arkadia\local-model.json` says what to run ([`Config`]);
//! missing or unreadable, the mode is unavailable. The server starts when a
//! local chat first needs the model, and that message waits for it
//! ([`before_command`]); the chat's later commands wait behind it. Arkadia
//! stops the server it started itself when the last local chat closes,
//! after `idleMinutes` with no message sent and no chat at work (the chat
//! server's [`busy_report`]), and when it exits; a server found already
//! running is used, never stopped. Arkadia Lab never starts nor stops one:
//! it only uses a server already answering. The page follows it through
//! [`local_model_state`] and the `local-model-state` event ([`View`]).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::sync::{watch, Mutex as Queue, OwnedMutexGuard};

use crate::popup::log_line;

/// The pseudo-account of a chat on the local model: never in the registry.
pub const ACCOUNT: &str = "local";
/// Its colour, apart from the accounts', the credits' and the agent states'.
pub const COLOR: &str = "#a3e635";
/// Every change of [`View`] goes out as this event.
const EVENT: &str = "local-model-state";
/// Claude Code needs a token to send one; the local server checks none.
const AUTH_TOKEN: &str = "local";
/// The model's id goes to all of these: the session's, the subagents', the
/// small model's, and every alias an agent may ask for.
const MODEL_VARS: [&str; 7] = [
    "ANTHROPIC_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    crate::credits::OPUS_ALIAS_VAR,
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    crate::credits::FABLE_ALIAS_VAR,
    "CLAUDE_CODE_SUBAGENT_MODEL",
];
/// The commands that make Claude Code call the model: they wait for it.
const NEEDS_MODEL: [&str; 4] = ["send", "answer", "elicit_answer", "artifact_reply"];
/// The commands that go at once, past a message of their chat still waiting
/// for the model: a (re)start, the user's stop and close (they drop it), a
/// wake (on the local model `wakeFromInput` prepares no handoff), and what
/// only reads the chat. Any other waits for its turn in the chat's queue.
const PASSES: [&str; 19] = [
    "start",
    "interrupt",
    "close",
    "wake",
    "history",
    "agent_history",
    "phone_replay",
    "older",
    "sessions",
    "rewind_points",
    "session_prompt",
    "task_output",
    "context_detail",
    "mcp_status",
    "refresh_branch",
    "visual_html",
    "visual_open",
    "visual_report",
    "sleep_after",
];
/// How the local chat server's word on its chats starts (`busyLine` in
/// `chat-server/pseudoAccount.ts`).
const BUSY_LINE: &str = r#"{"type":"model_busy","#;
/// How often a start, then a running server, is looked at.
const POLL_EVERY: Duration = Duration::from_secs(2);
/// A server Arkadia did not start, once up: one look every this many polls.
const FOREIGN_POLLS: u64 = 5;
/// The most of the engine log read in one look.
const LOG_READ_MAX: u64 = 1 << 20;

const SLOW: &str = "Pas assez de RAM libre au démarrage : le modèle local tourne en mode lent.";
const STOPPED: &str = "Le modèle local a été arrêté.";
/// The page reads its start (`droppedWhileWaiting` in `chatErrors.ts`).
const CANCELLED: &str = "Message non envoyé : le modèle local n'était pas encore prêt.";
const FOREIGN: &str =
    "Ce serveur n'a pas été lancé par Arkadia : il reste ouvert, arrêtez-le là où il a été lancé.";
const GONE: &str = "Le serveur du modèle local s'est arrêté.";
const LAB_NO_SERVER: &str =
    "Aucun modèle local ouvert : Arkadia Lab ne le lance pas, démarrez-le depuis Arkadia.";
const LAB_NO_STOP: &str =
    "Arkadia Lab n'arrête pas le modèle local : arrêtez-le là où il a été lancé.";
const NOT_READ: &str = "Mode local indisponible : local-model.json pas encore lu";

// ─── Config ─────────────────────────────────────────────────────────

/// `local-model.json`. Only `model` and the four paths have no default.
#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// The model's short name, in the pseudo-account's label.
    #[serde(default)]
    pub label: String,
    /// Its id, as the server lists it and Claude Code asks for it.
    pub model: String,
    #[serde(default = "default_port")]
    pub port: u16,
    pub python: PathBuf,
    /// Strata's `serve/server.py`.
    pub server: PathBuf,
    /// The folder it runs from.
    pub cwd: PathBuf,
    /// The engine's run config (`--config`).
    pub config: PathBuf,
    /// The engine's own log, where it says it lacks RAM.
    #[serde(default)]
    pub engine_log: Option<PathBuf>,
    /// That line. Empty: never looked for.
    #[serde(default = "default_slow_marker")]
    pub slow_marker: String,
    #[serde(default = "default_idle_minutes")]
    pub idle_minutes: u64,
    #[serde(default = "default_start_timeout")]
    pub start_timeout_seconds: u64,
    #[serde(default = "default_context_tokens")]
    pub context_tokens: u64,
    #[serde(default = "default_max_output_tokens")]
    pub max_output_tokens: u64,
}

fn default_port() -> u16 {
    8086
}

fn default_slow_marker() -> String {
    "not enough RAM for the expert arena".into()
}

fn default_idle_minutes() -> u64 {
    15
}

fn default_start_timeout() -> u64 {
    300
}

fn default_context_tokens() -> u64 {
    262_144
}

fn default_max_output_tokens() -> u64 {
    32_768
}

impl Config {
    /// « Local (Flash-Next) »: the model's id when the file names no label.
    pub fn account_label(&self) -> String {
        let name = self.label.trim();
        format!(
            "Local ({})",
            if name.is_empty() { &self.model } else { name }
        )
    }

    fn idle(&self) -> Duration {
        Duration::from_secs(self.idle_minutes.saturating_mul(60))
    }

    fn start_timeout(&self) -> Duration {
        Duration::from_secs(self.start_timeout_seconds)
    }
}

/// The file's config, if it can run: a model id in one token, every path
/// named, a port, delays and sizes above zero.
fn parse(raw: &str) -> Result<Config, String> {
    let config: Config = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("Mode local indisponible : local-model.json illisible ({e})"))?;
    let named = |path: &Path| !path.as_os_str().is_empty();
    let checks = [
        (
            "model",
            !config.model.is_empty()
                && !config
                    .model
                    .chars()
                    .any(|c| c.is_whitespace() || c.is_control()),
        ),
        ("port", config.port != 0),
        ("python", named(&config.python)),
        ("server", named(&config.server)),
        ("cwd", named(&config.cwd)),
        ("config", named(&config.config)),
        ("idleMinutes", config.idle_minutes > 0),
        ("startTimeoutSeconds", config.start_timeout_seconds > 0),
        ("contextTokens", config.context_tokens > 0),
        ("maxOutputTokens", config.max_output_tokens > 0),
    ];
    match checks.iter().find(|(_, ok)| !ok) {
        Some((field, _)) => Err(format!(
            "Mode local indisponible : « {field} » invalide dans local-model.json"
        )),
        None => Ok(config),
    }
}

fn arkadia_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Arkadia")
}

fn config_file() -> PathBuf {
    arkadia_dir().join("local-model.json")
}

/// The server's own output. The Lab keeps its own.
fn log_file() -> PathBuf {
    let name = if crate::lab::LAB {
        "local-model-lab.log"
    } else {
        "local-model.log"
    };
    arkadia_dir().join(name)
}

/// The config as last read, and the file's date and size then.
struct Known {
    stamp: Option<(SystemTime, u64)>,
    config: Result<Config, String>,
}

static KNOWN: LazyLock<Mutex<Option<Known>>> = LazyLock::new(Mutex::default);
/// A look at the file asked by [`known_config`] is under way.
static LOOKING: AtomicBool = AtomicBool::new(false);

/// The file's date and size: a change makes [`config`] read it again.
fn stamp() -> Option<(SystemTime, u64)> {
    let meta = fs::metadata(config_file()).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

/// The local mode's config: `Err`, in French for the page, when the mode is
/// unavailable. Read again only when the file changed since the last look,
/// a look at the disk all the same: never on the main thread, which has
/// [`known_config`].
pub fn config() -> Result<Config, String> {
    cached(&KNOWN, stamp(), read_config)
}

/// The config for the file as `stamp` saw it: the one known for that stamp,
/// else `read` and kept. Read with no lock held: [`known_config`] serves the
/// main thread's commands from `known` meanwhile, and the lifecycle emits
/// under its own lock (`Pc::emit`). Two reads at once: the last kept wins,
/// and a stamp that no longer matches is read again at the next call.
fn cached(
    known: &Mutex<Option<Known>>,
    stamp: Option<(SystemTime, u64)>,
    read: impl FnOnce() -> Result<Config, String>,
) -> Result<Config, String> {
    if let Some(known) = known.lock().as_ref().filter(|k| k.stamp == stamp) {
        return known.config.clone();
    }
    let config = read();
    *known.lock() = Some(Known {
        stamp,
        config: config.clone(),
    });
    config
}

/// The config as last read, with no disk access: for the main thread's
/// commands (`accounts_state`, `account_set_current`, polled by the page).
/// The look at the file goes to a thread of its own, for the next call.
pub fn known_config() -> Result<Config, String> {
    if !LOOKING.swap(true, Ordering::AcqRel) {
        std::thread::spawn(|| {
            let _ = config();
            LOOKING.store(false, Ordering::Release);
        });
    }
    KNOWN
        .lock()
        .as_ref()
        .map_or_else(|| Err(NOT_READ.into()), |known| known.config.clone())
}

/// The file, read and checked now.
fn read_config() -> Result<Config, String> {
    match fs::read_to_string(config_file()) {
        Ok(raw) => parse(&raw),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Err("Mode local indisponible : pas de local-model.json".into())
        }
        Err(e) => Err(format!(
            "Mode local indisponible : local-model.json illisible ({e})"
        )),
    }
}

/// What the local chat server's Claude Code gets on top of the main
/// account's env (`chat::server_command`): the server on this PC, a token
/// it ignores, its model for every role, and its sizes. A `!` command of a
/// local chat goes without them (`bangEnv` in `chat-server/pseudoAccount.ts`).
pub fn claude_env(config: &Config) -> Vec<(&'static str, String)> {
    let mut env = vec![
        // No `/v1`: Claude Code adds it.
        (
            "ANTHROPIC_BASE_URL",
            format!("http://127.0.0.1:{}", config.port),
        ),
        ("ANTHROPIC_AUTH_TOKEN", AUTH_TOKEN.to_string()),
        (
            "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
            config.context_tokens.to_string(),
        ),
        (
            "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
            config.max_output_tokens.to_string(),
        ),
        ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".to_string()),
    ];
    env.extend(MODEL_VARS.iter().map(|var| (*var, config.model.clone())));
    env
}

// ─── State ──────────────────────────────────────────────────────────

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// No valid `local-model.json`: the pseudo-account is not offered.
    Unavailable,
    Stopped,
    /// Started, or found loading: no model loaded yet.
    Starting,
    Ready,
    /// Ready, but the engine lacked RAM for its experts: slow.
    Slow,
    /// A spawn that failed, a server that ended, a start past its timeout.
    Error,
}

/// What the page knows of the local model ([`local_model_state`], the
/// `local-model-state` event).
#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub state: Phase,
    /// Unix ms the current (or failed) start began.
    pub started_at: Option<i64>,
    /// In French, for the page: why it is slow, failed or unavailable.
    pub message: Option<String>,
}

/// A mode that became unavailable shows so, unless a server still runs.
fn shown(view: View, config: &Result<Config, String>) -> View {
    match config {
        Err(why) if view.state == Phase::Stopped => View {
            state: Phase::Unavailable,
            started_at: None,
            message: Some(why.clone()),
        },
        _ => view,
    }
}

/// What a look at the clock found due.
#[derive(Debug, PartialEq, Eq)]
enum Due {
    /// The start ran past `startTimeoutSeconds`.
    Timeout,
    /// Arkadia's server went `idleMinutes` without a message nor a chat at
    /// work.
    Idle,
}

/// The lifecycle's rules, with no process or clock of its own.
struct Machine {
    phase: Phase,
    started_at: Option<i64>,
    message: Option<String>,
    /// When the current start began.
    since: Instant,
    timeout: Duration,
    idle: Duration,
    /// Found running, not started by Arkadia: used, never stopped.
    foreign: bool,
    /// The engine said it lacks RAM.
    slow: bool,
    /// The last message sent to a local chat, or the chat server's last
    /// word that one was at work.
    active_at: Instant,
    /// The local chat server's last word ([`busy_report`]): a chat at work
    /// (a turn, a task, a wakeup) needs the model even with nothing sent.
    busy: bool,
    /// The local chats alive in their server.
    chats: HashSet<String>,
}

impl Machine {
    fn new(now: Instant) -> Self {
        Self {
            phase: Phase::Stopped,
            started_at: None,
            message: None,
            since: now,
            timeout: Duration::from_secs(default_start_timeout()),
            idle: Duration::from_secs(default_idle_minutes() * 60),
            foreign: false,
            slow: false,
            active_at: now,
            busy: false,
            chats: HashSet::new(),
        }
    }

    fn up(&self) -> bool {
        matches!(self.phase, Phase::Starting | Phase::Ready | Phase::Slow)
    }

    fn view(&self) -> View {
        View {
            state: self.phase,
            started_at: self.started_at,
            message: self.message.clone(),
        }
    }

    fn begin(&mut self, now: Instant, now_ms: i64, config: &Config) {
        self.phase = Phase::Starting;
        self.started_at = Some(now_ms);
        self.message = None;
        self.since = now;
        self.timeout = config.start_timeout();
        self.idle = config.idle();
        self.foreign = false;
        self.slow = false;
        self.active_at = now;
    }

    /// The server lists its model as loaded: whether the view changed.
    fn loaded(&mut self, now: Instant) -> bool {
        if self.phase != Phase::Starting {
            return false;
        }
        self.phase = if self.slow { Phase::Slow } else { Phase::Ready };
        self.message = self.slow.then(|| SLOW.to_string());
        // The idle delay counts from here, not from the message that
        // started it minutes ago.
        self.active_at = now;
        true
    }

    /// The engine log says it lacks RAM: said at once, even mid-start.
    fn marker(&mut self) -> bool {
        if self.slow || !self.up() {
            return false;
        }
        self.slow = true;
        if self.phase == Phase::Ready {
            self.phase = Phase::Slow;
        }
        self.message = Some(SLOW.to_string());
        true
    }

    fn failed(&mut self, message: String) {
        self.phase = Phase::Error;
        self.message = Some(message);
        self.foreign = false;
    }

    fn stopped(&mut self) {
        self.phase = Phase::Stopped;
        self.started_at = None;
        self.message = None;
        self.foreign = false;
        self.slow = false;
    }

    /// Nothing answers and this build starts nothing (the Lab): stopped,
    /// and why.
    fn absent(&mut self, message: String) {
        self.stopped();
        self.message = Some(message);
    }

    /// The local chat server's word on its chats: at work, the server stays
    /// up; the idle delay counts from its last word that one was.
    fn report(&mut self, busy: bool, now: Instant) {
        if busy || self.busy {
            self.active_at = now;
        }
        self.busy = busy;
    }

    fn due(&self, now: Instant) -> Option<Due> {
        match self.phase {
            Phase::Starting if now.saturating_duration_since(self.since) >= self.timeout => {
                Some(Due::Timeout)
            }
            Phase::Ready | Phase::Slow
                if !self.foreign
                    && !self.busy
                    && now.saturating_duration_since(self.active_at) >= self.idle =>
            {
                Some(Due::Idle)
            }
            _ => None,
        }
    }

    /// A chat closed: whether Arkadia's server must stop, this being the
    /// last local chat. Any pane's close comes here: an unknown one counts
    /// for nothing.
    fn chat_closed(&mut self, chat: &str) -> bool {
        self.chats.remove(chat) && self.chats.is_empty() && self.up() && !self.foreign
    }
}

// ─── Lifecycle ──────────────────────────────────────────────────────

/// What `GET /v1/models` said.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Probe {
    /// Nothing listens.
    Down,
    /// Something answers, with no model loaded (yet).
    Answers,
    /// Its first model says `loaded`.
    Loaded,
}

/// A server Arkadia started.
trait ServerProcess: Send {
    /// Why it ended, in French for the page, once it has.
    fn ended(&mut self) -> Option<String>;
    /// Ends it and all it started, by pid.
    fn kill(&mut self);
}

/// The world the lifecycle runs in: this PC's, or the tests' fake one.
trait Host: Send + Sync {
    fn now(&self) -> Instant;
    /// Unix ms.
    fn now_ms(&self) -> i64;
    fn spawn(&self, config: &Config) -> Result<Box<dyn ServerProcess>, String>;
    fn probe(&self, port: u16) -> Probe;
    /// A log's size now.
    fn log_len(&self, path: &Path) -> u64;
    /// What a log holds past `from` (from its start if it shrank), and the
    /// offset to read from next.
    fn log_since(&self, path: &Path, from: u64) -> (String, u64);
    /// The page hears of a change.
    fn emit(&self, view: &View);
}

/// A chat's turn in its queue, held while its command goes to its server.
pub type Turn = OwnedMutexGuard<()>;

struct Inner {
    machine: Machine,
    /// Bumped at each start: the monitor of an older one ends.
    generation: u64,
    config: Option<Arc<Config>>,
    process: Option<Box<dyn ServerProcess>>,
    /// Where the engine log is read from next, and the end of the last read
    /// (a marker cut in two is still found).
    log_from: u64,
    log_carry: String,
    looks: u64,
    /// Per chat that sent: bumped by its interrupt or its close, and its
    /// messages still waiting for the model are dropped.
    cancels: HashMap<String, u64>,
    /// Kills of Arkadia's server under way: no start meanwhile, it would
    /// find the dying server answering and take it for someone else's.
    stopping: u32,
}

impl Inner {
    /// Why no start begins now: the server up already, or one still dying.
    fn not_now(&self) -> Option<Started> {
        if self.stopping > 0 {
            Some(Started::Stopping)
        } else if self.machine.up() {
            Some(Started::Nothing)
        } else {
            None
        }
    }

    /// This start still runs: no newer one, no stop since.
    fn current(&self, generation: u64) -> bool {
        self.generation == generation && self.machine.phase == Phase::Starting
    }

    /// Arkadia's server, taken to be killed off the lock
    /// ([`Lifecycle::kill`]): a start waits until it is gone.
    fn take_process(&mut self) -> Option<Box<dyn ServerProcess>> {
        let process = self.process.take();
        if process.is_some() {
            self.stopping += 1;
        }
        process
    }
}

/// What [`Lifecycle::try_start`] did.
#[derive(Debug, PartialEq, Eq)]
enum Started {
    /// Up already, failed, or stopped meanwhile: no monitor to run.
    Nothing,
    /// A start, or a server found answering: its generation, for its
    /// monitor.
    Begun(u64),
    /// Arkadia's server is still being killed: start once it is gone.
    Stopping,
}

struct Lifecycle<H: Host> {
    host: H,
    /// Arkadia Lab: never a server of its own, only one already answering.
    lab: bool,
    inner: Mutex<Inner>,
    /// Bumped at each change: a message waiting for the model looks again.
    pulse: watch::Sender<u64>,
    /// One queue per chat: its commands reach its server in their order, a
    /// wait for the model included ([`PASSES`] aside).
    queues: Mutex<HashMap<String, Arc<Queue<()>>>>,
}

impl<H: Host> Lifecycle<H> {
    fn new(host: H, lab: bool) -> Self {
        let now = host.now();
        Self {
            inner: Mutex::new(Inner {
                machine: Machine::new(now),
                generation: 0,
                config: None,
                process: None,
                log_from: 0,
                log_carry: String::new(),
                looks: 0,
                cancels: HashMap::new(),
                stopping: 0,
            }),
            host,
            lab,
            pulse: watch::channel(0).0,
            queues: Mutex::default(),
        }
    }

    fn view(&self) -> View {
        self.inner.lock().machine.view()
    }

    /// The page hears of the change, and the waiting messages look again.
    fn publish(&self, inner: &Inner) {
        self.host.emit(&inner.machine.view());
        self.poke();
    }

    fn poke(&self) {
        self.pulse.send_modify(|n| *n = n.wrapping_add(1));
    }

    fn ticket(&self, chat: &str) -> u64 {
        *self
            .inner
            .lock()
            .cancels
            .entry(chat.to_string())
            .or_insert(0)
    }

    fn cancelled(&self, chat: &str, ticket: u64) -> bool {
        self.inner
            .lock()
            .cancels
            .get(chat)
            .is_some_and(|n| *n != ticket)
    }

    /// The chat's messages still waiting for the model are dropped.
    fn cancel(&self, chat: &str) {
        let mut inner = self.inner.lock();
        if let Some(n) = inner.cancels.get_mut(chat) {
            *n += 1;
            drop(inner);
            self.poke();
        }
    }

    fn queue(&self, chat: &str) -> Arc<Queue<()>> {
        self.queues
            .lock()
            .entry(chat.to_string())
            .or_default()
            .clone()
    }

    fn chat_started(&self, chat: &str) {
        self.inner.lock().machine.chats.insert(chat.to_string());
    }

    /// A chat closed (its pane, or its move to another account): its
    /// waiting messages dropped, and Arkadia's server stopped with the last
    /// local chat.
    fn chat_closed(&self, chat: &str) {
        self.cancel(chat);
        self.queues.lock().remove(chat);
        let process = {
            let mut inner = self.inner.lock();
            if !inner.machine.chat_closed(chat) {
                return;
            }
            log_line("local model: the last local chat closed, server stopped");
            let process = inner.take_process();
            inner.machine.stopped();
            self.publish(&inner);
            process
        };
        self.kill(process);
    }

    /// Kills Arkadia's server taken by [`Inner::take_process`], off the
    /// lock; a start waiting for its end goes once it returns.
    fn kill(&self, process: Option<Box<dyn ServerProcess>>) {
        let Some(mut process) = process else {
            return;
        };
        process.kill();
        self.inner.lock().stopping -= 1;
        self.poke();
    }

    /// A message sent: not idle.
    fn activity(&self) {
        let now = self.host.now();
        self.inner.lock().machine.active_at = now;
    }

    /// The local chat server's word on its chats ([`busy_report`]).
    fn chats_busy(&self, busy: bool) {
        let now = self.host.now();
        self.inner.lock().machine.report(busy, now);
    }

    /// The local chat server ended: no chat lives nor works in it any more.
    fn server_gone(&self) {
        let now = self.host.now();
        let mut inner = self.inner.lock();
        inner.machine.chats.clear();
        inner.machine.report(false, now);
    }

    /// Starts the server unless it is up, or uses the one found answering.
    /// `Err` only when the mode is unavailable; a failed spawn shows as
    /// [`Phase::Error`]. The Lab spawns none: nothing answering, it says so
    /// ([`LAB_NO_SERVER`]).
    fn try_start(&self, config: &impl Fn() -> Result<Config, String>) -> Result<Started, String> {
        if let Some(early) = self.inner.lock().not_now() {
            return Ok(early);
        }
        let config = Arc::new(config()?);
        let generation = {
            let mut inner = self.inner.lock();
            // Another chat's message started it meanwhile, or a stop began.
            if let Some(early) = inner.not_now() {
                return Ok(early);
            }
            inner.generation += 1;
            inner
                .machine
                .begin(self.host.now(), self.host.now_ms(), &config);
            inner.log_from = config
                .engine_log
                .as_deref()
                .map_or(0, |log| self.host.log_len(log));
            inner.log_carry.clear();
            inner.looks = 0;
            inner.config = Some(config.clone());
            self.publish(&inner);
            inner.generation
        };
        let found = self.host.probe(config.port);
        if found == Probe::Down && !self.lab {
            return Ok(self.spawn(&config, generation));
        }
        let mut inner = self.inner.lock();
        // Stopped meanwhile: its last chat closed, or the page's button.
        if !inner.current(generation) {
            return Ok(Started::Nothing);
        }
        if found == Probe::Down {
            log_line("local model: nothing answers, and Arkadia Lab starts none");
            inner.machine.absent(LAB_NO_SERVER.into());
            self.publish(&inner);
            return Ok(Started::Nothing);
        }
        log_line(&format!(
            "local model: a server already answers on port {}, used as is",
            config.port
        ));
        inner.machine.foreign = true;
        if found == Probe::Loaded {
            inner.machine.loaded(self.host.now());
            self.publish(&inner);
        }
        Ok(Started::Begun(generation))
    }

    /// Spawns Arkadia's server off the lock (the chat server's reports and
    /// the page's reads take it): one stopped meanwhile is killed at once.
    fn spawn(&self, config: &Config, generation: u64) -> Started {
        let spawned = self.host.spawn(config);
        let mut inner = self.inner.lock();
        let current = inner.current(generation);
        match spawned {
            Ok(process) if current => {
                inner.process = Some(process);
                Started::Begun(generation)
            }
            Ok(process) => {
                log_line("local model: stopped while it spawned, server killed");
                inner.process = Some(process);
                let process = inner.take_process();
                drop(inner);
                self.kill(process);
                Started::Nothing
            }
            Err(e) => {
                let message = format!("Impossible de lancer le serveur du modèle local : {e}");
                log_line(&format!("local model: {message}"));
                if current {
                    inner.machine.failed(message);
                    self.publish(&inner);
                }
                Started::Nothing
            }
        }
    }

    /// [`Self::try_start`] for the tests: the start's generation, if one
    /// begun.
    #[cfg(test)]
    fn start(&self, config: impl Fn() -> Result<Config, String>) -> Result<Option<u64>, String> {
        Ok(match self.try_start(&config)? {
            Started::Begun(generation) => Some(generation),
            Started::Nothing | Started::Stopping => None,
        })
    }

    /// One look at a start, then at the running server, every
    /// [`POLL_EVERY`]: `false` once this start is over (its monitor ends).
    fn step(&self, generation: u64) -> bool {
        let now = self.host.now();
        let (config, probe, from) = {
            let mut inner = self.inner.lock();
            if inner.generation != generation || !inner.machine.up() {
                return false;
            }
            let Some(config) = inner.config.clone() else {
                return false;
            };
            if let Some(why) = inner.process.as_mut().and_then(|p| p.ended()) {
                inner.process = None;
                log_line(&format!("local model: {why}"));
                inner.machine.failed(why);
                self.publish(&inner);
                return false;
            }
            if let Some(due) = inner.machine.due(now) {
                let process = inner.take_process();
                match due {
                    Due::Timeout => {
                        log_line("local model: start timed out");
                        inner.machine.failed(format!(
                            "Le modèle local n'a pas démarré en {} s.",
                            config.start_timeout_seconds
                        ));
                    }
                    Due::Idle => {
                        log_line("local model: idle, server stopped");
                        inner.machine.stopped();
                    }
                }
                self.publish(&inner);
                drop(inner);
                self.kill(process);
                return false;
            }
            inner.looks += 1;
            let probe = inner.machine.phase == Phase::Starting
                || (inner.machine.foreign && inner.looks.is_multiple_of(FOREIGN_POLLS));
            (config, probe, inner.log_from)
        };
        // Off the lock: the chat server's reports and the commands take it.
        let found = probe.then(|| self.host.probe(config.port));
        let read = config
            .engine_log
            .as_deref()
            .filter(|_| !config.slow_marker.is_empty())
            .map(|log| self.host.log_since(log, from));
        let mut inner = self.inner.lock();
        if inner.generation != generation || !inner.machine.up() {
            return false;
        }
        let mut changed = false;
        if let Some((text, next)) = read {
            inner.log_from = next;
            if found_marker(&mut inner.log_carry, &text, &config.slow_marker) {
                changed |= inner.machine.marker();
            }
        }
        match found {
            Some(Probe::Loaded) => changed |= inner.machine.loaded(now),
            // One found running went away: nothing of Arkadia's to stop.
            Some(Probe::Down) if inner.machine.foreign => {
                if inner.machine.phase == Phase::Starting {
                    inner.machine.failed(GONE.into());
                } else {
                    inner.machine.stopped();
                }
                changed = true;
            }
            _ => {}
        }
        if changed {
            self.publish(&inner);
        }
        inner.machine.up()
    }

    /// Stops the server Arkadia started (the page's button, Arkadia's exit).
    /// One found running stays, every one in the Lab: the button hears why.
    fn stop(&self, manual: bool) -> Result<(), String> {
        let process = {
            let mut inner = self.inner.lock();
            if !inner.machine.up() {
                return Ok(());
            }
            if inner.machine.foreign {
                let why = if self.lab { LAB_NO_STOP } else { FOREIGN };
                return if manual { Err(why.into()) } else { Ok(()) };
            }
            log_line(&format!(
                "local model: server stopped ({})",
                if manual {
                    "by the page"
                } else {
                    "Arkadia exits"
                }
            ));
            let process = inner.take_process();
            inner.machine.stopped();
            self.publish(&inner);
            process
        };
        self.kill(process);
        Ok(())
    }

    /// Until `ready` says done from the state, looked at again at each
    /// change: `Err` too once the chat's waiting messages were dropped.
    async fn until(
        &self,
        chat: &str,
        ticket: u64,
        ready: impl Fn(&Inner) -> Option<Result<(), String>>,
    ) -> Result<(), String> {
        let mut pulse = self.pulse.subscribe();
        loop {
            {
                let inner = self.inner.lock();
                if inner.cancels.get(chat).is_some_and(|n| *n != ticket) {
                    return Err(CANCELLED.into());
                }
                if let Some(done) = ready(&inner) {
                    return done;
                }
            }
            if pulse.changed().await.is_err() {
                return Err(STOPPED.into());
            }
        }
    }

    /// Until no server of Arkadia's is being killed.
    async fn settled(&self, chat: &str, ticket: u64) -> Result<(), String> {
        self.until(chat, ticket, |inner| {
            (inner.stopping == 0).then_some(Ok(()))
        })
        .await
    }

    /// Until the model answers: `Err` when its start failed, it was
    /// stopped, or the chat's waiting messages were dropped.
    async fn wait_ready(&self, chat: &str, ticket: u64) -> Result<(), String> {
        self.until(chat, ticket, |inner| {
            let message = || inner.machine.message.clone();
            match inner.machine.phase {
                Phase::Ready | Phase::Slow => Some(Ok(())),
                Phase::Starting => None,
                Phase::Error => Some(Err(message().unwrap_or_else(|| GONE.into()))),
                // The Lab with nothing answering says why.
                Phase::Stopped | Phase::Unavailable => {
                    Some(Err(message().unwrap_or_else(|| STOPPED.into())))
                }
            }
        })
        .await
    }

    /// What a local chat's command does before its server gets it: its
    /// chat counted in or out, a message that needs the model held until it
    /// answers, and every other command but [`PASSES`] behind it, in its
    /// chat's queue. The [`Turn`] is held while the command goes out.
    async fn before(
        &self,
        command: &Value,
        config: impl Fn() -> Result<Config, String>,
        monitor: impl FnOnce(u64),
    ) -> Result<Option<Turn>, String> {
        let chat = command["chatId"].as_str().unwrap_or_default();
        let kind = command["type"].as_str().unwrap_or_default();
        match kind {
            "start" => self.chat_started(chat),
            "close" => self.chat_closed(chat),
            // Esc while the model starts: the message is dropped.
            "interrupt" => self.cancel(chat),
            _ => {}
        }
        if PASSES.contains(&kind) {
            return Ok(None);
        }
        // A mode, a `!` command, a relaunch: its turn alone, model or not.
        if !NEEDS_MODEL.contains(&kind) {
            return Ok(Some(self.queue(chat).lock_owned().await));
        }
        self.activity();
        let ticket = self.ticket(chat);
        let turn = self.queue(chat).lock_owned().await;
        if self.cancelled(chat, ticket) {
            return Err(CANCELLED.into());
        }
        let started = loop {
            self.settled(chat, ticket).await?;
            match self.try_start(&config)? {
                Started::Stopping => continue,
                started => break started,
            }
        };
        if let Started::Begun(generation) = started {
            monitor(generation);
        }
        self.wait_ready(chat, ticket).await?;
        Ok(Some(turn))
    }
}

/// Whether `marker` shows in `text`, or across the end of the last read
/// (`carry`, kept for the next one).
fn found_marker(carry: &mut String, text: &str, marker: &str) -> bool {
    let seen = format!("{carry}{text}");
    let found = seen.contains(marker);
    let mut cut = seen.len().saturating_sub(marker.len());
    while !seen.is_char_boundary(cut) {
        cut += 1;
    }
    *carry = seen[cut..].to_string();
    found
}

// ─── This PC ────────────────────────────────────────────────────────

static LOCAL: LazyLock<Lifecycle<Pc>> = LazyLock::new(|| Lifecycle::new(Pc, crate::lab::LAB));
static APP: OnceLock<AppHandle> = OnceLock::new();

/// Arkadia's handle, for the `local-model-state` event, and the config read
/// once before any window asks for it ([`known_config`]).
pub fn init(app: AppHandle) {
    let _ = APP.set(app);
    let _ = config();
}

/// What a local chat's command does before `chat::chat_command` sends it:
/// a message that needs the model starts it if it is down, and waits until
/// it answers; the chat's other commands wait behind it. The [`Turn`] is
/// held while the command goes out.
pub async fn before_command(command: &Value) -> Result<Option<Turn>, String> {
    LOCAL.before(command, config, monitor).await
}

/// The local chat server's word on whether one of its chats is at work
/// (`busyLine` in `chat-server/pseudoAccount.ts`), `None` for any other of
/// its lines.
pub fn busy_report(line: &str) -> Option<bool> {
    if !line.starts_with(BUSY_LINE) {
        return None;
    }
    serde_json::from_str::<Value>(line).ok()?["busy"].as_bool()
}

/// That word heard: a chat at work holds Arkadia's server up.
pub fn chats_busy(busy: bool) {
    LOCAL.chats_busy(busy);
}

/// Looks at a start, then at its server, until it is over.
fn monitor(generation: u64) {
    std::thread::spawn(move || loop {
        std::thread::sleep(POLL_EVERY);
        if !LOCAL.step(generation) {
            break;
        }
    });
}

/// A pane closed (`chat::ChatServers::close_chat`), local chat or not.
pub fn chat_closed(chat: &str) {
    LOCAL.chat_closed(chat);
}

/// The local chat server ended.
pub fn server_gone() {
    LOCAL.server_gone();
}

/// Arkadia exits: the server it started goes with it.
pub fn on_exit() {
    let _ = LOCAL.stop(false);
}

#[tauri::command(async)]
pub fn local_model_state() -> View {
    shown(LOCAL.view(), &config())
}

/// The page's stop: only a server Arkadia started.
#[tauri::command(async)]
pub fn local_model_stop() -> Result<(), String> {
    LOCAL.stop(true)
}

struct Pc;

impl Host for Pc {
    fn now(&self) -> Instant {
        Instant::now()
    }

    fn now_ms(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    fn spawn(&self, config: &Config) -> Result<Box<dyn ServerProcess>, String> {
        spawn_server(config)
    }

    fn probe(&self, port: u16) -> Probe {
        probe(port)
    }

    fn log_len(&self, path: &Path) -> u64 {
        fs::metadata(path).map_or(0, |m| m.len())
    }

    fn log_since(&self, path: &Path, from: u64) -> (String, u64) {
        read_since(path, from)
    }

    fn emit(&self, view: &View) {
        if let Some(app) = APP.get() {
            // Under the lifecycle's lock: no disk read here.
            let _ = app.emit(EVENT, shown(view.clone(), &known_config()));
        }
    }
}

/// `<python> <server> --engine strata --config <config> --port <port>`,
/// hidden, its output in Arkadia's `local-model.log`.
fn spawn_server(config: &Config) -> Result<Box<dyn ServerProcess>, String> {
    let log = log_file();
    let out = fs::File::create(&log).map_err(|e| format!("journal {} : {e}", log.display()))?;
    let err = out.try_clone().map_err(|e| e.to_string())?;
    let mut cmd = Command::new(&config.python);
    cmd.arg(&config.server)
        .args(["--engine", "strata", "--config"])
        .arg(&config.config)
        .arg("--port")
        .arg(config.port.to_string())
        .current_dir(&config.cwd)
        // A file is no console: its lines as they come, any character in them.
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err);
    // No Claude here, but nothing Arkadia starts carries the credits' key.
    crate::credits::scrub(&mut cmd);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: never flash a console over the app.
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(not(target_os = "macos"))]
    let child = cmd
        .spawn()
        .map_err(|e| format!("{} : {e}", config.python.display()))?;
    #[cfg(windows)]
    tie_to_arkadia(&child);
    #[cfg(target_os = "macos")]
    let (child, group) =
        mac_group::spawn(&mut cmd).map_err(|e| format!("{} : {e}", config.python.display()))?;
    log_line(&format!(
        "local model: server started (pid {}, port {})",
        child.id(),
        config.port
    ));
    Ok(Box::new(Server {
        child,
        log,
        #[cfg(target_os = "macos")]
        group,
    }))
}

struct Server {
    child: Child,
    log: PathBuf,
    #[cfg(target_os = "macos")]
    group: mac_group::Group,
}

impl ServerProcess for Server {
    fn ended(&mut self) -> Option<String> {
        let status = match self.child.try_wait() {
            Ok(None) => return None,
            Ok(Some(status)) => status
                .code()
                .map_or_else(|| "sans code".to_string(), |c| format!("code {c}")),
            Err(e) => e.to_string(),
        };
        let why = last_line(&self.log)
            .map(|line| format!(" : {}", crate::sessions::truncate_for_ui(&line, 200)))
            .unwrap_or_default();
        Some(format!("{} ({status}){why}", GONE.trim_end_matches('.')))
    }

    fn kill(&mut self) {
        // Its handle is held: the pid cannot have gone to another process.
        #[cfg(not(target_os = "macos"))]
        kill_tree(self.child.id());
        #[cfg(target_os = "macos")]
        self.group.kill(self.child.id());
        // The tree kill missed or was refused: the server alone, by its handle.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The server and the engine it started, by pid: never by image name,
/// another Python or another Strata stays.
#[cfg(not(target_os = "macos"))]
fn kill_tree(pid: u32) {
    let mut cmd = Command::new("taskkill");
    cmd.args(["/F", "/T", "/PID", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: never flash a console over the app.
        cmd.creation_flags(0x0800_0000);
    }
    match cmd.status() {
        Ok(status) => log_line(&format!("local model: taskkill pid {pid} ({status})")),
        Err(e) => log_line(&format!("local model: taskkill pid {pid}: {e}")),
    }
}

/// The server joins a job that kills what it holds once Arkadia's process
/// ends, however it ends: a crash or a forced end never leaves the model's
/// tens of GB behind, nor a server the next Arkadia would take for someone
/// else's. Strata ties its engine to the server the same way.
#[cfg(windows)]
fn tie_to_arkadia(child: &Child) {
    use std::os::windows::io::AsRawHandle;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    // Its handle, never closed: the job lives as long as Arkadia.
    static JOB: OnceLock<Option<usize>> = OnceLock::new();
    let job = JOB.get_or_init(|| unsafe {
        let job = CreateJobObjectW(None, PCWSTR::null()).ok()?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
        .ok()?;
        Some(job.0 as usize)
    });
    let Some(job) = job else {
        log_line("local model: no job, the server may outlive a crash");
        return;
    };
    let process = HANDLE(child.as_raw_handle());
    if let Err(e) = unsafe { AssignProcessToJobObject(HANDLE(*job as *mut _), process) } {
        log_line(&format!("local model: job not joined ({e})"));
    }
}

/// The Mac has no job: the server joins the process group of a keeper, a
/// shell waiting on a pipe only Arkadia holds. However Arkadia ends, the pipe
/// closes and the keeper ends the group, TERM first, KILL 2 s later: a crash
/// never leaves the model's memory behind either.
#[cfg(target_os = "macos")]
mod mac_group {
    use std::os::unix::process::CommandExt;
    use std::process::{Child, ChildStdin, Command, Stdio};

    use crate::popup::log_line;

    /// Ignores the signals meant for Arkadia, waits for its input's end, then
    /// ends its group.
    const KEEPER: &str = "trap '' HUP INT TERM; read _; kill -TERM 0; sleep 2; kill -KILL 0";

    /// A keeper: its pipe, and its process, reaped once it ends.
    struct Keeper {
        child: Option<Child>,
        pipe: Option<ChildStdin>,
    }

    impl Keeper {
        fn pid(&self) -> u32 {
            self.child.as_ref().map_or(0, Child::id)
        }
    }

    /// Dropped (server killed, server ended by itself, failed start), its
    /// pipe closes: the keeper ends its group, then is waited for off this
    /// thread, never left a zombie.
    impl Drop for Keeper {
        fn drop(&mut self) {
            drop(self.pipe.take());
            if let Some(mut child) = self.child.take() {
                std::thread::spawn(move || child.wait());
            }
        }
    }

    /// The server's process group, and the keeper leading it if one started.
    pub(super) struct Group {
        pgid: u32,
        #[allow(dead_code)] // Held for its pipe; dropped with the server.
        keeper: Option<Keeper>,
    }

    fn start_keeper() -> std::io::Result<(Child, Option<ChildStdin>)> {
        let mut child = Command::new("/bin/sh")
            .args(["-c", KEEPER])
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let pipe = child.stdin.take();
        Ok((child, pipe))
    }

    /// Starts `cmd` in a keeper's group; with no keeper, or one gone before
    /// (`EPERM`), in a group of its own, still killed whole by [`Group::kill`].
    pub(super) fn spawn(cmd: &mut Command) -> std::io::Result<(Child, Group)> {
        let keeper = start_keeper()
            .inspect_err(|e| log_line(&format!("local model: no keeper ({e})")))
            .ok()
            .map(|(child, pipe)| Keeper {
                child: Some(child),
                pipe,
            });
        if let Some(k) = &keeper {
            cmd.process_group(k.pid() as i32);
            match cmd.spawn() {
                Ok(child) => {
                    let pgid = k.pid();
                    return Ok((child, Group { pgid, keeper }));
                }
                Err(e) if e.kind() != std::io::ErrorKind::PermissionDenied => return Err(e),
                Err(_) => {}
            }
        }
        // A keeper that leads no server ends itself, reaped.
        drop(keeper);
        let child = cmd.process_group(0).spawn()?;
        let pgid = child.id();
        Ok((child, Group { pgid, keeper: None }))
    }

    impl Group {
        /// The server's descendants that left the group (`setsid`), listed
        /// before anything dies and goes to launchd and killed while their
        /// pids are surely theirs, then the group.
        pub(super) fn kill(&mut self, server: u32) {
            let others = std::process::Command::new("/bin/ps")
                .args(["-axo", "pid=,ppid="])
                .output()
                .map(|out| super::descendants(&String::from_utf8_lossy(&out.stdout), server))
                .unwrap_or_default();
            if !others.is_empty() {
                let pids: Vec<String> = others.iter().map(u32::to_string).collect();
                let mut args = vec!["-KILL"];
                args.extend(pids.iter().map(String::as_str));
                kill(&args);
            }
            let group = format!("-{}", self.pgid);
            kill(&["-KILL", "--", &group]);
            log_line(&format!(
                "local model: group {} killed, {} descendant(s)",
                self.pgid,
                others.len()
            ));
        }
    }

    fn kill(args: &[&str]) {
        let _ = std::process::Command::new("/bin/kill")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::time::{Duration, Instant};

        /// Arkadia gone (its pipe closed), the server goes with the keeper.
        #[test]
        fn a_closed_pipe_ends_the_server() {
            let (mut keeper, pipe) = start_keeper().unwrap();
            let mut server = Command::new("sleep")
                .arg("30")
                .process_group(keeper.id() as i32)
                .spawn()
                .unwrap();
            drop(pipe);
            let until = Instant::now() + Duration::from_secs(4);
            let ended = loop {
                if server.try_wait().unwrap().is_some() {
                    break true;
                }
                if Instant::now() > until {
                    break false;
                }
                std::thread::sleep(Duration::from_millis(50));
            };
            if !ended {
                let _ = server.kill();
            }
            let _ = server.wait();
            let _ = keeper.wait();
            assert!(ended, "the server outlived Arkadia's pipe");
        }

        /// Stopping the server ends what it started with it.
        #[test]
        fn a_stopped_server_takes_its_children_along() {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", "sleep 30 & echo $!; wait"])
                .stdout(Stdio::piped());
            let (mut server, mut group) = spawn(&mut cmd).unwrap();
            let mut line = String::new();
            std::io::BufRead::read_line(
                &mut std::io::BufReader::new(server.stdout.take().unwrap()),
                &mut line,
            )
            .unwrap();
            let sleep = line.trim().to_string();
            group.kill(server.id());
            let _ = server.wait();
            std::thread::sleep(Duration::from_millis(200));
            let alive = Command::new("/bin/kill")
                .args(["-0", &sleep])
                .stderr(Stdio::null())
                .status()
                .unwrap()
                .success();
            assert!(!alive, "sleep {sleep} outlived its server");
        }
    }
}

/// Every process below `root` in `ps -axo pid=,ppid=`'s list, `root` aside.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn descendants(ps: &str, root: u32) -> Vec<u32> {
    let pairs: Vec<(u32, u32)> = ps
        .lines()
        .filter_map(|line| {
            let mut cols = line.split_whitespace();
            Some((cols.next()?.parse().ok()?, cols.next()?.parse().ok()?))
        })
        .collect();
    let mut found = Vec::new();
    let mut parents = vec![root];
    while let Some(parent) = parents.pop() {
        for &(pid, ppid) in &pairs {
            if ppid == parent && pid != root && !found.contains(&pid) {
                found.push(pid);
                parents.push(pid);
            }
        }
    }
    found
}

/// `GET /v1/models`, over plain HTTP/1.0 (Strata closes after its answer).
fn probe(port: u16) -> Probe {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_secs(1)) else {
        return Probe::Down;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let request = format!(
        "GET /v1/models HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return Probe::Answers;
    }
    let mut raw = Vec::new();
    let _ = stream.take(LOG_READ_MAX).read_to_end(&mut raw);
    models_answer(&raw)
}

/// Strata's answer: loaded once its first model says so (`data` is empty
/// while the engine loads).
fn models_answer(raw: &[u8]) -> Probe {
    let text = String::from_utf8_lossy(raw);
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return Probe::Answers;
    };
    let ok = head.starts_with("HTTP/") && head.split_whitespace().nth(1) == Some("200");
    let loaded = ok
        && serde_json::from_str::<Value>(body)
            .is_ok_and(|json| json["data"][0]["status"]["value"] == "loaded");
    if loaded {
        Probe::Loaded
    } else {
        Probe::Answers
    }
}

/// What a log holds past `from`, [`LOG_READ_MAX`] at most, and the offset to
/// read from next. A log that shrank (rewritten) is read from its start.
fn read_since(path: &Path, from: u64) -> (String, u64) {
    let Ok(mut file) = fs::File::open(path) else {
        return (String::new(), from);
    };
    let len = file.metadata().map_or(0, |m| m.len());
    let from = if len < from { 0 } else { from };
    if file.seek(SeekFrom::Start(from)).is_err() {
        return (String::new(), from);
    }
    let mut bytes = Vec::new();
    let _ = file.take(LOG_READ_MAX).read_to_end(&mut bytes);
    let next = from + bytes.len() as u64;
    (String::from_utf8_lossy(&bytes).into_owned(), next)
}

/// The last line the server wrote: why it ended, most often.
fn last_line(path: &Path) -> Option<String> {
    let len = fs::metadata(path).ok()?.len();
    let (text, _) = read_since(path, len.saturating_sub(4096));
    text.lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::mpsc;

    const FILE: &str = r#"{
  "label": "Flash-Next",
  "model": "qwen3.8-flash-next-iq3_s",
  "port": 8086,
  "python": "C:\\Strata\\python\\python.exe",
  "server": "C:\\Strata\\serve\\server.py",
  "cwd": "C:\\Strata",
  "config": "C:\\IA Locale\\strata-flashnext.json",
  "engineLog": "C:\\Strata\\install\\strata-flashnext.log",
  "slowMarker": "not enough RAM for the expert arena",
  "idleMinutes": 15,
  "startTimeoutSeconds": 300,
  "contextTokens": 262144,
  "maxOutputTokens": 32768
}"#;

    fn sample() -> Config {
        parse(FILE).unwrap()
    }

    #[test]
    fn the_config_reads_the_file_and_fills_what_it_leaves_out() {
        let config = sample();
        assert_eq!(config.model, "qwen3.8-flash-next-iq3_s");
        assert_eq!(config.port, 8086);
        assert_eq!(
            config.config,
            PathBuf::from("C:\\IA Locale\\strata-flashnext.json")
        );
        assert_eq!(
            config.engine_log.as_deref(),
            Some(Path::new("C:\\Strata\\install\\strata-flashnext.log"))
        );
        assert_eq!(config.account_label(), "Local (Flash-Next)");
        assert_eq!(config.idle(), Duration::from_secs(15 * 60));
        assert_eq!(config.start_timeout(), Duration::from_secs(300));

        let bare = parse(
            "\u{feff}{\"model\":\"m\",\"python\":\"p\",\"server\":\"s\",\"cwd\":\"c\",\"config\":\"j\"}",
        )
        .unwrap();
        assert_eq!(bare.port, 8086);
        assert_eq!(bare.engine_log, None);
        assert_eq!(bare.slow_marker, "not enough RAM for the expert arena");
        assert_eq!((bare.idle_minutes, bare.start_timeout_seconds), (15, 300));
        assert_eq!(
            (bare.context_tokens, bare.max_output_tokens),
            (262_144, 32_768)
        );
        // No label: the model's id.
        assert_eq!(bare.account_label(), "Local (m)");
    }

    #[test]
    fn the_config_file_is_read_with_no_lock_held() {
        let known = Mutex::new(None);
        let stamp = Some((UNIX_EPOCH, 1));
        let read = || {
            // `known_config` answers the main thread meanwhile.
            assert!(known.try_lock().is_some(), "lock held during the read");
            Ok(sample())
        };
        assert_eq!(cached(&known, stamp, read), Ok(sample()));
        // Kept for that stamp: not read again.
        let again = cached(&known, stamp, || unreachable!("read twice"));
        assert_eq!(again, Ok(sample()));
        // The file changed: read again, the new one kept.
        let gone = || Err("Mode local indisponible : pas de local-model.json".to_string());
        assert!(cached(&known, Some((UNIX_EPOCH, 2)), gone).is_err());
        assert!(known.lock().as_ref().is_some_and(|k| k.config.is_err()));
    }

    #[test]
    fn a_config_that_cannot_run_makes_the_mode_unavailable() {
        let with = |key: &str, value: Value| {
            let mut file: Value = serde_json::from_str(FILE).unwrap();
            file[key] = value;
            parse(&file.to_string())
        };
        assert!(with("model", json!("")).unwrap_err().contains("« model »"));
        assert!(with("model", json!("a b")).is_err());
        assert!(with("python", json!(""))
            .unwrap_err()
            .contains("« python »"));
        assert!(with("port", json!(0)).is_err());
        assert!(with("idleMinutes", json!(0)).is_err());
        assert!(with("startTimeoutSeconds", json!(0)).is_err());
        assert!(with("port", json!("8086")).is_err());
        assert!(parse("{\"model\":\"m\"}").is_err());
        assert!(parse("not json")
            .unwrap_err()
            .starts_with("Mode local indisponible"));
        // Unavailable shows only while no server runs.
        let stopped = View {
            state: Phase::Stopped,
            started_at: None,
            message: None,
        };
        let missing = Err("Mode local indisponible : pas de local-model.json".to_string());
        assert_eq!(shown(stopped.clone(), &missing).state, Phase::Unavailable);
        assert_eq!(shown(stopped.clone(), &Ok(sample())), stopped);
        let ready = View {
            state: Phase::Ready,
            ..stopped
        };
        assert_eq!(shown(ready.clone(), &missing), ready);
    }

    #[test]
    fn claude_code_gets_the_local_server_and_its_model_for_every_role() {
        let env: HashMap<_, _> = claude_env(&sample()).into_iter().collect();
        assert_eq!(env["ANTHROPIC_BASE_URL"], "http://127.0.0.1:8086");
        assert_eq!(env["ANTHROPIC_AUTH_TOKEN"], "local");
        for var in MODEL_VARS {
            assert_eq!(env[var], "qwen3.8-flash-next-iq3_s", "{var}");
        }
        assert!(env.contains_key("ANTHROPIC_DEFAULT_FABLE_MODEL"));
        assert_eq!(env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "262144");
        assert_eq!(env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "32768");
        assert_eq!(env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1");
        assert!(!env.contains_key(crate::credits::KEY_VAR));
    }

    /// Strata's answers, as `serve/server.py` writes them.
    #[test]
    fn the_model_is_up_once_strata_lists_it_loaded() {
        let answer =
            |body: &str| format!("HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{body}");
        let loaded = answer(
            r#"{"object":"list","data":[{"id":"qwen3.8-flash-next-iq3_s","object":"model","status":{"value":"loaded"}}]}"#,
        );
        assert_eq!(models_answer(loaded.as_bytes()), Probe::Loaded);
        let loading = answer(r#"{"object":"list","data":[]}"#);
        assert_eq!(models_answer(loading.as_bytes()), Probe::Answers);
        let unloaded =
            answer(r#"{"object":"list","data":[{"id":"m","status":{"value":"unloaded"}}]}"#);
        assert_eq!(models_answer(unloaded.as_bytes()), Probe::Answers);
        let refused =
            "HTTP/1.0 401 Unauthorized\r\n\r\n{\"data\":[{\"status\":{\"value\":\"loaded\"}}]}";
        assert_eq!(models_answer(refused.as_bytes()), Probe::Answers);
        assert_eq!(models_answer(b"garbage"), Probe::Answers);
    }

    #[test]
    fn the_slow_marker_is_found_even_cut_across_two_reads() {
        let marker = "not enough RAM for the expert arena";
        let mut carry = String::new();
        assert!(!found_marker(
            &mut carry,
            "strata: loading\nstrata: not enough RAM",
            marker
        ));
        assert!(found_marker(
            &mut carry,
            " for the expert arena, 12 GiB on SSD\n",
            marker
        ));
        let mut carry = String::new();
        assert!(!found_marker(&mut carry, "é".repeat(40).as_str(), marker));
        assert!(carry.len() <= marker.len() + 1);
    }

    // ─── Lifecycle, with a fake clock, server and log ───────────────

    #[derive(Default)]
    struct FakeServer {
        ended: Option<String>,
        killed: u32,
        /// Set: the next kill lasts until the test says so.
        dying: Option<mpsc::Receiver<()>>,
    }

    struct FakeProcess(Arc<Mutex<FakeServer>>);

    impl ServerProcess for FakeProcess {
        fn ended(&mut self) -> Option<String> {
            self.0.lock().ended.clone()
        }
        fn kill(&mut self) {
            let dying = self.0.lock().dying.take();
            if let Some(dying) = dying {
                let _ = dying.recv();
            }
            self.0.lock().killed += 1;
        }
    }

    struct Fake {
        base: Instant,
        elapsed: Mutex<Duration>,
        probe: Mutex<Probe>,
        spawns: Mutex<u32>,
        spawn_error: Mutex<Option<String>>,
        /// Set: the next spawn lasts until the test says so.
        spawning: Mutex<Option<mpsc::Receiver<()>>>,
        server: Arc<Mutex<FakeServer>>,
        log: Mutex<String>,
        views: Mutex<Vec<View>>,
    }

    impl Fake {
        fn new() -> Self {
            Self {
                base: Instant::now(),
                elapsed: Mutex::default(),
                probe: Mutex::new(Probe::Down),
                spawns: Mutex::default(),
                spawn_error: Mutex::default(),
                spawning: Mutex::default(),
                server: Arc::default(),
                log: Mutex::default(),
                views: Mutex::default(),
            }
        }
    }

    impl Host for Fake {
        fn now(&self) -> Instant {
            self.base + *self.elapsed.lock()
        }
        fn now_ms(&self) -> i64 {
            1_000 + self.elapsed.lock().as_millis() as i64
        }
        fn spawn(&self, _config: &Config) -> Result<Box<dyn ServerProcess>, String> {
            let spawning = self.spawning.lock().take();
            if let Some(spawning) = spawning {
                let _ = spawning.recv();
            }
            if let Some(e) = self.spawn_error.lock().clone() {
                return Err(e);
            }
            *self.spawns.lock() += 1;
            Ok(Box::new(FakeProcess(self.server.clone())))
        }
        fn probe(&self, _port: u16) -> Probe {
            *self.probe.lock()
        }
        fn log_len(&self, _path: &Path) -> u64 {
            self.log.lock().len() as u64
        }
        fn log_since(&self, _path: &Path, from: u64) -> (String, u64) {
            let log = self.log.lock();
            let from = (from as usize).min(log.len());
            (log[from..].to_string(), log.len() as u64)
        }
        fn emit(&self, view: &View) {
            self.views.lock().push(view.clone());
        }
    }

    type Model = Lifecycle<Fake>;

    fn model() -> Model {
        Lifecycle::new(Fake::new(), false)
    }

    fn ok() -> Result<Config, String> {
        Ok(sample())
    }

    impl Model {
        fn wait(&self, by: Duration) {
            *self.host.elapsed.lock() += by;
        }
        fn answers(&self, probe: Probe) {
            *self.host.probe.lock() = probe;
        }
        fn phase(&self) -> Phase {
            self.view().state
        }
        fn kills(&self) -> u32 {
            self.host.server.lock().killed
        }
        fn spawns(&self) -> u32 {
            *self.host.spawns.lock()
        }
        /// Started from a message, then loaded: up and Arkadia's.
        fn ready(&self) -> u64 {
            let generation = self.start(ok).unwrap().unwrap();
            self.answers(Probe::Loaded);
            assert!(self.step(generation));
            assert_eq!(self.phase(), Phase::Ready);
            generation
        }
    }

    #[test]
    fn a_start_spawns_the_server_and_is_ready_once_the_model_is_loaded() {
        let m = model();
        assert_eq!(m.phase(), Phase::Stopped);
        let generation = m.start(ok).unwrap().expect("a start");
        assert_eq!(m.spawns(), 1);
        let starting = m.view();
        assert_eq!(starting.state, Phase::Starting);
        assert_eq!(starting.started_at, Some(1_000));
        // Up already: no second spawn.
        assert_eq!(m.start(ok).unwrap(), None);
        // The port answers before the model is loaded.
        m.answers(Probe::Answers);
        m.wait(POLL_EVERY);
        assert!(m.step(generation));
        assert_eq!(m.phase(), Phase::Starting);
        m.answers(Probe::Loaded);
        m.wait(POLL_EVERY);
        assert!(m.step(generation));
        assert_eq!(m.phase(), Phase::Ready);
        let states: Vec<Phase> = m.host.views.lock().iter().map(|v| v.state).collect();
        assert_eq!(states, [Phase::Starting, Phase::Ready]);
        // An older start's monitor ends.
        assert!(!m.step(generation - 1));
    }

    #[test]
    fn an_unavailable_mode_starts_nothing() {
        let m = model();
        let err = m.start(|| Err("Mode local indisponible : x".into()));
        assert_eq!(err, Err("Mode local indisponible : x".into()));
        assert_eq!(m.phase(), Phase::Stopped);
        assert_eq!(m.spawns(), 0);
    }

    #[test]
    fn a_server_found_running_is_used_and_never_stopped() {
        let m = model();
        m.answers(Probe::Loaded);
        let generation = m.start(ok).unwrap().unwrap();
        assert_eq!(m.spawns(), 0);
        assert_eq!(m.phase(), Phase::Ready);
        m.chat_started("a");
        m.chat_closed("a");
        assert_eq!(m.phase(), Phase::Ready);
        m.wait(Duration::from_secs(3600));
        assert!(m.step(generation));
        assert_eq!(m.phase(), Phase::Ready);
        assert!(m
            .stop(true)
            .unwrap_err()
            .contains("pas été lancé par Arkadia"));
        assert!(m.stop(false).is_ok());
        assert_eq!(m.phase(), Phase::Ready);
        // It goes away: stopped, nothing killed.
        m.answers(Probe::Down);
        let looks = (1..=FOREIGN_POLLS).map(|_| m.step(generation)).last();
        assert_eq!(looks, Some(false));
        assert_eq!(m.phase(), Phase::Stopped);
        assert_eq!(m.kills(), 0);
    }

    #[test]
    fn one_found_loading_is_waited_for_without_a_spawn() {
        let m = model();
        m.answers(Probe::Answers);
        let generation = m.start(ok).unwrap().unwrap();
        assert_eq!(m.spawns(), 0);
        assert_eq!(m.phase(), Phase::Starting);
        m.answers(Probe::Loaded);
        assert!(m.step(generation));
        assert_eq!(m.phase(), Phase::Ready);
        assert!(m.stop(true).is_err());
    }

    #[test]
    fn a_start_past_its_timeout_is_killed_and_said() {
        let m = model();
        let generation = m.start(ok).unwrap().unwrap();
        m.answers(Probe::Answers);
        m.wait(Duration::from_secs(299));
        assert!(m.step(generation));
        m.wait(Duration::from_secs(1));
        assert!(!m.step(generation));
        let view = m.view();
        assert_eq!(view.state, Phase::Error);
        assert_eq!(
            view.message.as_deref(),
            Some("Le modèle local n'a pas démarré en 300 s.")
        );
        assert_eq!(m.kills(), 1);
        // The next message starts it again.
        m.answers(Probe::Down);
        assert!(m.start(ok).unwrap().is_some());
        assert_eq!(m.spawns(), 2);
    }

    #[test]
    fn a_server_that_ends_or_never_spawns_is_an_error() {
        let m = model();
        let generation = m.ready();
        m.host.server.lock().ended =
            Some("Le serveur du modèle local s'est arrêté (code 1)".into());
        assert!(!m.step(generation));
        let view = m.view();
        assert_eq!(view.state, Phase::Error);
        assert_eq!(
            view.message.as_deref(),
            Some("Le serveur du modèle local s'est arrêté (code 1)")
        );
        assert_eq!(m.kills(), 0);

        let m = model();
        *m.host.spawn_error.lock() = Some("introuvable".into());
        assert_eq!(m.start(ok).unwrap(), None);
        let view = m.view();
        assert_eq!(view.state, Phase::Error);
        assert!(view.message.unwrap().ends_with("introuvable"));
    }

    #[test]
    fn arkadias_server_stops_after_its_idle_delay_not_before() {
        let m = model();
        let generation = m.ready();
        m.wait(Duration::from_secs(14 * 60));
        assert!(m.step(generation));
        // A message holds it up.
        m.activity();
        m.wait(Duration::from_secs(14 * 60));
        assert!(m.step(generation));
        assert_eq!(m.kills(), 0);
        m.wait(Duration::from_secs(60));
        assert!(!m.step(generation));
        assert_eq!(m.phase(), Phase::Stopped);
        assert_eq!(m.kills(), 1);
        // A start never times out as idle.
        let m = model();
        let generation = m.start(ok).unwrap().unwrap();
        m.answers(Probe::Answers);
        m.wait(Duration::from_secs(290));
        assert!(m.step(generation));
        assert_eq!(m.phase(), Phase::Starting);
    }

    #[test]
    fn arkadias_server_stops_with_the_last_local_chat() {
        let m = model();
        m.chat_started("a");
        m.chat_started("b");
        m.ready();
        m.chat_closed("a");
        // Another pane closing (a terminal, a chat on another account).
        m.chat_closed("terminal");
        assert_eq!(m.phase(), Phase::Ready);
        m.chat_closed("b");
        assert_eq!(m.phase(), Phase::Stopped);
        assert_eq!(m.kills(), 1);
        // Mid-start too.
        let m = model();
        m.chat_started("a");
        m.start(ok).unwrap().unwrap();
        m.chat_closed("a");
        assert_eq!(m.phase(), Phase::Stopped);
        assert_eq!(m.kills(), 1);
        // A server that ended takes its chats along: none left to close.
        let m = model();
        m.chat_started("a");
        m.ready();
        m.server_gone();
        m.chat_closed("a");
        assert_eq!(m.phase(), Phase::Ready);
    }

    #[test]
    fn the_engine_lacking_ram_shows_slow_from_mid_start_on() {
        let m = model();
        m.host
            .log
            .lock()
            .push_str("old run: not enough RAM for the expert arena\n");
        let generation = m.start(ok).unwrap().unwrap();
        m.answers(Probe::Answers);
        assert!(m.step(generation));
        // An earlier start's line counts for nothing.
        assert_eq!(m.view().message, None);
        m.host.log.lock().push_str("strata: not enough RAM for");
        assert!(m.step(generation));
        m.host.log.lock().push_str(" the expert arena\n");
        assert!(m.step(generation));
        let view = m.view();
        assert_eq!(view.state, Phase::Starting);
        assert_eq!(view.message.as_deref(), Some(SLOW));
        m.answers(Probe::Loaded);
        assert!(m.step(generation));
        assert_eq!(m.phase(), Phase::Slow);
        // Stopped: the next start is not slow until its own log says so.
        m.stop(true).unwrap();
        m.answers(Probe::Down);
        let generation = m.start(ok).unwrap().unwrap();
        m.answers(Probe::Loaded);
        assert!(m.step(generation));
        assert_eq!(m.phase(), Phase::Ready);
    }

    #[test]
    fn exit_stops_only_arkadias_server() {
        let m = model();
        m.ready();
        m.stop(false).unwrap();
        assert_eq!((m.phase(), m.kills()), (Phase::Stopped, 1));
        // Nothing up: nothing to do.
        m.stop(true).unwrap();
        assert_eq!(m.kills(), 1);
    }

    // ─── Commands waiting for the model ─────────────────────────────

    fn cmd(kind: &str, chat: &str) -> Value {
        json!({ "type": kind, "chatId": chat })
    }

    async fn settle() {
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn a_message_waits_for_the_model_and_keeps_its_order() {
        let m = Arc::new(model());
        let monitors = Arc::new(Mutex::new(Vec::new()));
        let order = Arc::new(Mutex::new(Vec::new()));
        // A start goes at once and starts nothing.
        assert!(m
            .before(&cmd("start", "a"), ok, |_| {})
            .await
            .unwrap()
            .is_none());
        assert_eq!(m.phase(), Phase::Stopped);
        let send = |text: &'static str| {
            let (m, monitors, order) = (m.clone(), monitors.clone(), order.clone());
            tokio::spawn(async move {
                let command = json!({ "type": "send", "chatId": "a", "text": text });
                let turn = m.before(&command, ok, |g| monitors.lock().push(g)).await?;
                order.lock().push(text);
                drop(turn);
                Ok::<(), String>(())
            })
        };
        let first = send("1");
        settle().await;
        let second = send("2");
        settle().await;
        assert_eq!(m.phase(), Phase::Starting);
        assert_eq!(m.spawns(), 1);
        assert_eq!(*monitors.lock(), [1]);
        assert!(order.lock().is_empty());
        // A look at the chat goes at once, model or not.
        assert!(m
            .before(&cmd("context_detail", "a"), ok, |_| {})
            .await
            .unwrap()
            .is_none());
        m.answers(Probe::Loaded);
        assert!(m.step(1));
        first.await.unwrap().unwrap();
        second.await.unwrap().unwrap();
        assert_eq!(*order.lock(), ["1", "2"]);
        // Up: the next message goes at once.
        let turn = m.before(&cmd("send", "a"), ok, |_| {}).await.unwrap();
        assert!(turn.is_some());
    }

    #[tokio::test]
    async fn an_interrupt_drops_the_waiting_message_and_a_close_stops_the_start() {
        let m = Arc::new(model());
        m.before(&cmd("start", "a"), ok, |_| {}).await.unwrap();
        let waiting = |m: &Arc<Model>| {
            let m = m.clone();
            tokio::spawn(async move {
                m.before(&cmd("send", "a"), ok, |_| {})
                    .await
                    .map(|t| t.is_some())
            })
        };
        let first = waiting(&m);
        settle().await;
        m.before(&cmd("interrupt", "a"), ok, |_| {}).await.unwrap();
        assert_eq!(first.await.unwrap(), Err(CANCELLED.to_string()));
        // The start goes on for the next message.
        assert_eq!(m.phase(), Phase::Starting);
        let second = waiting(&m);
        settle().await;
        m.before(&cmd("close", "a"), ok, |_| {}).await.unwrap();
        assert_eq!(second.await.unwrap(), Err(CANCELLED.to_string()));
        assert_eq!((m.phase(), m.kills()), (Phase::Stopped, 1));
    }

    #[tokio::test]
    async fn a_failed_start_answers_the_waiting_message_with_why() {
        let m = Arc::new(model());
        m.before(&cmd("start", "a"), ok, |_| {}).await.unwrap();
        let waiting = {
            let m = m.clone();
            tokio::spawn(async move { m.before(&cmd("send", "a"), ok, |_| {}).await.map(|_| ()) })
        };
        settle().await;
        m.wait(Duration::from_secs(300));
        assert!(!m.step(1));
        assert_eq!(
            waiting.await.unwrap(),
            Err("Le modèle local n'a pas démarré en 300 s.".to_string())
        );
        // Stopped by the page mid-start: said too.
        let waiting = {
            let m = m.clone();
            tokio::spawn(async move { m.before(&cmd("send", "a"), ok, |_| {}).await.map(|_| ()) })
        };
        settle().await;
        m.stop(true).unwrap();
        assert_eq!(waiting.await.unwrap(), Err(STOPPED.to_string()));
    }

    #[test]
    fn a_chat_at_work_holds_arkadias_server_up() {
        let m = model();
        let generation = m.ready();
        // A turn Claude Code opened by itself (a /loop, a task's end, another
        // session's message): no command, only the chat server's word.
        m.chats_busy(true);
        m.wait(Duration::from_secs(60 * 60));
        assert!(m.step(generation));
        assert_eq!(m.phase(), Phase::Ready);
        // At rest again: the delay counts from its last word.
        m.chats_busy(false);
        m.wait(Duration::from_secs(14 * 60));
        assert!(m.step(generation));
        m.wait(Duration::from_secs(60));
        assert!(!m.step(generation));
        assert_eq!((m.phase(), m.kills()), (Phase::Stopped, 1));

        // A chat server that ended at work: at rest from then.
        let m = model();
        let generation = m.ready();
        m.chats_busy(true);
        m.wait(Duration::from_secs(60 * 60));
        m.server_gone();
        m.wait(Duration::from_secs(14 * 60));
        assert!(m.step(generation));
        m.wait(Duration::from_secs(60));
        assert!(!m.step(generation));
    }

    #[tokio::test]
    async fn reading_a_chat_never_holds_the_model_up() {
        let m = model();
        let generation = m.ready();
        m.wait(Duration::from_secs(14 * 60));
        for kind in [
            "context_detail",
            "older",
            "mcp_status",
            "task_output",
            "phone_replay",
        ] {
            assert!(m
                .before(&cmd(kind, "a"), ok, |_| {})
                .await
                .unwrap()
                .is_none());
        }
        m.wait(Duration::from_secs(60));
        assert!(!m.step(generation));
        assert_eq!(m.phase(), Phase::Stopped);
    }

    #[test]
    fn only_the_chat_servers_word_on_its_chats_is_read() {
        // `busyLine` in `chat-server/pseudoAccount.ts` writes these.
        assert_eq!(
            busy_report(r#"{"type":"model_busy","busy":true}"#),
            Some(true)
        );
        assert_eq!(
            busy_report(r#"{"type":"model_busy","busy":false}"#),
            Some(false)
        );
        // Its other lines go to the page, a message quoting it included.
        let quoted = r#"{"type":"sdk","chatId":"a","message":{"type":"model_busy","busy":true}}"#;
        assert_eq!(busy_report(quoted), None);
        assert_eq!(busy_report(r#"{"type":"model_busy","#), None);
    }

    #[tokio::test]
    async fn a_chats_commands_wait_behind_its_message_and_its_reads_pass() {
        let m = Arc::new(model());
        m.before(&cmd("start", "a"), ok, |_| {}).await.unwrap();
        let order = Arc::new(Mutex::new(Vec::new()));
        let go = |kind: &'static str| {
            let (m, order) = (m.clone(), order.clone());
            tokio::spawn(async move {
                let turn = m.before(&cmd(kind, "a"), ok, |_| {}).await;
                order.lock().push(kind);
                turn.map(|t| t.is_some())
            })
        };
        // Esc drops the message waiting for the model: what waited behind
        // it goes then.
        let send = go("send");
        settle().await;
        let mode = go("set_mode");
        settle().await;
        assert!(order.lock().is_empty());
        m.before(&cmd("interrupt", "a"), ok, |_| {}).await.unwrap();
        assert_eq!(send.await.unwrap(), Err(CANCELLED.to_string()));
        assert_eq!(mode.await.unwrap(), Ok(true));
        assert_eq!(m.phase(), Phase::Starting);

        order.lock().clear();
        let kinds = ["send", "bash", "set_model", "relaunch", "cancel_queued"];
        let mut held = Vec::new();
        for kind in kinds {
            held.push(go(kind));
            settle().await;
        }
        // A look at the chat, a wake and another chat's command go at once.
        for kind in ["context_detail", "older", "wake"] {
            assert!(m
                .before(&cmd(kind, "a"), ok, |_| {})
                .await
                .unwrap()
                .is_none());
        }
        assert!(m
            .before(&cmd("set_mode", "b"), ok, |_| {})
            .await
            .unwrap()
            .is_some());
        assert!(order.lock().is_empty());
        m.answers(Probe::Loaded);
        assert!(m.step(1));
        for (kind, task) in kinds.into_iter().zip(held) {
            assert_eq!(task.await.unwrap(), Ok(true), "{kind}");
        }
        assert_eq!(*order.lock(), kinds);
    }

    #[tokio::test]
    async fn a_start_waits_until_arkadias_server_is_dead() {
        let m = Arc::new(model());
        m.before(&cmd("start", "a"), ok, |_| {}).await.unwrap();
        m.ready();
        let (die, dying) = mpsc::channel();
        m.host.server.lock().dying = Some(dying);
        // The page's stop: said at once, its kill still under way.
        let stop = {
            let m = m.clone();
            std::thread::spawn(move || m.stop(true))
        };
        while m.phase() != Phase::Stopped {
            std::thread::yield_now();
        }
        // The dying server still answers: never taken for someone else's.
        let waiting = {
            let m = m.clone();
            tokio::spawn(async move {
                m.before(&cmd("send", "a"), ok, |_| {})
                    .await
                    .map(|t| t.is_some())
            })
        };
        settle().await;
        assert_eq!((m.phase(), m.spawns()), (Phase::Stopped, 1));
        assert!(!waiting.is_finished());
        die.send(()).unwrap();
        stop.join().unwrap().unwrap();
        m.answers(Probe::Down);
        settle().await;
        // Gone: a server of Arkadia's own starts.
        assert_eq!((m.phase(), m.spawns(), m.kills()), (Phase::Starting, 2, 1));
        m.answers(Probe::Loaded);
        assert!(m.step(2));
        assert_eq!(waiting.await.unwrap(), Ok(true));

        // An idle stop too.
        m.wait(Duration::from_secs(15 * 60));
        let (die, dying) = mpsc::channel();
        m.host.server.lock().dying = Some(dying);
        let idle = {
            let m = m.clone();
            std::thread::spawn(move || m.step(2))
        };
        while m.phase() != Phase::Stopped {
            std::thread::yield_now();
        }
        assert_eq!(m.start(ok), Ok(None));
        die.send(()).unwrap();
        assert!(!idle.join().unwrap());
        m.answers(Probe::Down);
        assert_eq!(m.start(ok), Ok(Some(3)));
        assert_eq!(m.spawns(), 3);
    }

    #[test]
    fn a_server_stopped_while_it_spawns_is_killed_and_the_lock_stays_free() {
        let m = Arc::new(model());
        let (spawned, spawning) = mpsc::channel();
        *m.host.spawning.lock() = Some(spawning);
        let start = {
            let m = m.clone();
            std::thread::spawn(move || m.start(ok))
        };
        while m.phase() != Phase::Starting {
            std::thread::yield_now();
        }
        // The lock is free while it spawns: the page's stop goes through.
        m.stop(true).unwrap();
        assert_eq!(m.phase(), Phase::Stopped);
        spawned.send(()).unwrap();
        assert_eq!(start.join().unwrap(), Ok(None));
        assert_eq!((m.spawns(), m.kills()), (1, 1));
        assert_eq!(m.inner.lock().stopping, 0);
    }

    #[tokio::test]
    async fn the_lab_never_starts_nor_stops_a_server() {
        let m = Arc::new(Lifecycle::new(Fake::new(), true));
        m.before(&cmd("start", "a"), ok, |_| {}).await.unwrap();
        // Nothing answers: the message hears why, nothing spawned.
        let refused = m.before(&cmd("send", "a"), ok, |_| {}).await.map(|_| ());
        assert_eq!(refused, Err(LAB_NO_SERVER.to_string()));
        assert_eq!(m.spawns(), 0);
        let view = m.view();
        assert_eq!(view.state, Phase::Stopped);
        assert_eq!(view.message.as_deref(), Some(LAB_NO_SERVER));
        // The daily Arkadia's server: used, never stopped.
        m.answers(Probe::Loaded);
        let sent = m.before(&cmd("send", "a"), ok, |_| {}).await;
        assert!(sent.unwrap().is_some());
        assert_eq!(m.phase(), Phase::Ready);
        m.wait(Duration::from_secs(60 * 60));
        assert!(m.step(2));
        m.before(&cmd("close", "a"), ok, |_| {}).await.unwrap();
        assert_eq!(m.stop(true), Err(LAB_NO_STOP.to_string()));
        m.stop(false).unwrap();
        assert_eq!((m.phase(), m.kills()), (Phase::Ready, 0));
    }

    #[test]
    fn a_dropped_message_says_what_the_page_reads() {
        // `droppedWhileWaiting` (`src/lib/chat/chatErrors.ts`) knows it by
        // these words: a notice, never an error.
        assert!(CANCELLED.starts_with("Message non envoyé"));
    }

    /// On the Mac, the engine a server started in a session of its own is
    /// killed too, its children with it; a sibling of the server stays.
    #[test]
    fn the_mac_finds_every_process_below_the_server() {
        let ps = "    1     0\n  500     1\n  600   500\n  601   600\n  602   601\n  700     1\n  701   700\n  bad line\n";
        let mut found = descendants(ps, 500);
        found.sort_unstable();
        assert_eq!(found, [600, 601, 602]);
        assert!(descendants(ps, 999).is_empty());
        assert!(descendants("", 500).is_empty());
    }

    /// Starts the real server from `local-model.json`, waits for it, then
    /// stops it: `cargo test --lib -- --ignored --nocapture
    /// real_server_starts_and_stops`. Loads the model (tens of GB of RAM).
    #[test]
    #[ignore]
    fn real_server_starts_and_stops() {
        let m = Lifecycle::new(Pc, false);
        let started = Instant::now();
        let generation = m.start(config).unwrap().expect("already up");
        loop {
            std::thread::sleep(POLL_EVERY);
            let up = m.step(generation);
            let view = m.view();
            println!(
                "{:>4} s {:?} {:?}",
                started.elapsed().as_secs(),
                view.state,
                view.message
            );
            if !up || matches!(view.state, Phase::Ready | Phase::Slow) {
                break;
            }
        }
        assert!(
            matches!(m.view().state, Phase::Ready | Phase::Slow),
            "{:?}",
            m.view()
        );
        assert_eq!(probe(config().unwrap().port), Probe::Loaded);
        m.stop(true).unwrap();
        assert_eq!(m.view().state, Phase::Stopped);
        std::thread::sleep(Duration::from_secs(3));
        assert_eq!(probe(config().unwrap().port), Probe::Down);
    }
}
