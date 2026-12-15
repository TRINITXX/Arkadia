//! Terminals that run on the Mac itself: Claude Code or a login shell in a
//! project of `~/Projets`, driven by pc1's page with no round trip to pc1.
//!
//! The screen is pc1's own emulator (`terminal_state`) and its frames are
//! pc1's (`render_payload`), both included from `src-tauri/src` by `#[path]`
//! (`main.rs`): the page draws them with pc1's terminal. Frames reach the
//! main window only, as a DOM event (`arkadia-mac-term-render`): 30 a second
//! at most for a pane the page shows (`mac_term_set_shown`), 2 for the others,
//! as on pc1 (`pane_viewers.rs`); a page that (re)loads asks for the current
//! one (`mac_term_frame`).
//!
//! The Mac keeps its own list of sessions (`mac-sessions.json`), so that it
//! knows them with pc1 off. A session of an earlier run of the app is listed
//! as ended: its PTY closed with that run.
//!
//! The page chooses a folder (inside `~/Projets`, checked once resolved), a
//! program among two and an account id; the app builds the command line and
//! the environment. Once a pane is open the page types into it as a user
//! would (`mac_term_input`), as pc1's page types into pc1's panes.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State, Webview};

use crate::notify::{guard, PC1_ORIGIN};
use crate::render_payload::{render_payload, RenderPayload};
use crate::terminal_state::TerminalState;
use crate::MAIN;

const ID_PREFIX: &str = "mac-";
/// The account that runs without `CLAUDE_CONFIG_DIR`, as on pc1
/// (`src-tauri/src/accounts.rs`): set to `~/.claude`, Claude Code would read
/// `~/.claude/.claude.json` instead of `~/.claude.json`.
pub const MAIN_ACCOUNT: &str = "main";
const PROJECTS: &str = "Projets";
const LIST_FILE: &str = "mac-sessions.json";
const ZSH: &str = "/bin/zsh";
/// As pc1's `send_input`: a runaway paste loop cannot flood the PTY.
const MAX_INPUT_BYTES: usize = 65_536;
/// As pc1's `resize_terminal`.
const MAX_TERM_DIM: u16 = 1000;
/// 30 frames a second at most for a pane the page shows.
const FRAME_INTERVAL: Duration = Duration::from_millis(34);
/// Pace of a pane the page does not show, as pc1's (`pane_viewers.rs`): its
/// title, in its tab, stays fresh.
const HIDDEN_FRAME_INTERVAL: Duration = Duration::from_millis(500);
/// Panes open at once, ended ones included: each holds a PTY and up to
/// 20 000 lines of history.
const MAX_PANES: usize = 24;
/// Ids `mac_term_set_shown` takes at once.
const MAX_SHOWN_IDS: usize = 64;
/// How often the wait thread looks whether a pane's program has ended.
const EXIT_POLL: Duration = Duration::from_millis(100);
/// How long an ended program's last bytes may take to come out of the PTY.
const LAST_BYTES_WAIT: Duration = Duration::from_millis(500);
/// Ended sessions the list keeps, the newest.
const MAX_ENDED: usize = 50;
/// How long a closed pane's program has to end after its SIGHUP before it
/// gets SIGKILL: one that ignores the hang-up would hold its PTY for ever.
const KILL_GRACE: Duration = Duration::from_secs(2);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Whether a pane with changes should be sent now, as pc1's `frame_due`.
fn frame_due(shown: bool, since_last: Duration) -> bool {
    shown || since_last >= HIDDEN_FRAME_INTERVAL
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default()
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Program {
    Claude,
    Shell,
}

/// A session as the list keeps it and `mac_term_list` gives it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub id: String,
    /// The folder, resolved (`project_dir`).
    pub dir: String,
    pub program: Program,
    /// `main`, or the id of a folder of `~/.claude-accounts`.
    pub account: String,
    pub title: String,
    pub alive: bool,
    /// Unix time in ms.
    pub created: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended: Option<u64>,
}

#[derive(Default, Deserialize, Serialize)]
struct ListFile {
    sessions: Vec<SessionInfo>,
}

/// The sessions the Mac knows, kept in `mac-sessions.json` (written whole).
struct SessionList {
    path: Option<PathBuf>,
    sessions: Vec<SessionInfo>,
}

impl SessionList {
    /// The list of an earlier run: none of its sessions is alive any more,
    /// and the file says so at once.
    fn load(path: Option<PathBuf>) -> Self {
        let file: ListFile = path
            .as_deref()
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let now = now_ms();
        let mut sessions = file.sessions;
        let read = sessions.len();
        sessions.retain(|s| valid_pane_id(&s.id));
        let mut changed = sessions.len() != read;
        for s in &mut sessions {
            if s.alive {
                s.alive = false;
                s.ended.get_or_insert(now);
                changed = true;
            }
        }
        let mut list = Self { path, sessions };
        let kept = list.sessions.len();
        list.prune();
        if changed || list.sessions.len() != kept {
            list.save();
        }
        list
    }

    fn prune(&mut self) {
        let mut ended: Vec<(u64, &str)> = self
            .sessions
            .iter()
            .filter(|s| !s.alive)
            .map(|s| (s.ended.unwrap_or(s.created), s.id.as_str()))
            .collect();
        let Some(excess) = ended.len().checked_sub(MAX_ENDED) else {
            return;
        };
        ended.sort_unstable();
        let dropped: HashSet<String> = ended[..excess]
            .iter()
            .map(|(_, id)| id.to_string())
            .collect();
        self.sessions.retain(|s| !dropped.contains(&s.id));
    }

    /// Temp file, then rename: a reader never sees half a list.
    fn save(&self) {
        let Some(path) = &self.path else { return };
        let file = ListFile {
            sessions: self.sessions.clone(),
        };
        let Ok(json) = serde_json::to_vec_pretty(&file) else {
            return;
        };
        let tmp = path.with_extension("json.tmp");
        let written = path
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::write(&tmp, json))
            .and_then(|()| std::fs::rename(&tmp, path));
        if let Err(e) = written {
            eprintln!("[arkadia-mac] {LIST_FILE}: {e}");
        }
    }

    fn add(&mut self, info: SessionInfo) {
        self.sessions.push(info);
        self.save();
    }

    fn end(&mut self, id: &str, title: String) {
        let Some(s) = self.sessions.iter_mut().find(|s| s.id == id) else {
            return;
        };
        s.alive = false;
        s.ended = Some(now_ms());
        s.title = title;
        self.prune();
        self.save();
    }

    fn remove(&mut self, id: &str) {
        self.sessions.retain(|s| s.id != id);
        self.save();
    }
}

/// `~/Library/Application Support/Arkadia/mac-sessions.json`.
fn list_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join("Library/Application Support/Arkadia")
            .join(LIST_FILE),
    )
}

fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "dossier personnel introuvable".into())
}

/// The folder a pane opens in: `dir` resolved (links followed, `..` gone)
/// must be a folder inside `root`, never `root` itself.
fn project_dir(root: &Path, dir: &str) -> Result<PathBuf, String> {
    let root = root
        .canonicalize()
        .map_err(|_| "dossier des projets introuvable sur le Mac".to_string())?;
    if !Path::new(dir).is_absolute() {
        return Err("chemin de dossier absolu attendu".into());
    }
    let resolved = Path::new(dir)
        .canonicalize()
        .map_err(|_| format!("dossier introuvable sur le Mac : {dir}"))?;
    if resolved == root || !resolved.starts_with(&root) || !resolved.is_dir() {
        return Err(format!("dossier hors de ~/{PROJECTS} : {dir}"));
    }
    Ok(resolved)
}

/// An account folder name as Arkadia makes them: 8 lowercase hex digits.
fn valid_account_id(id: &str) -> bool {
    id.len() == 8 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The config dir of `account`: None for the main one, else an existing
/// `~/.claude-accounts/<id>`.
fn account_dir(home: &Path, account: &str) -> Result<Option<PathBuf>, String> {
    if account == MAIN_ACCOUNT {
        return Ok(None);
    }
    if !valid_account_id(account) {
        return Err(format!("compte inconnu : {account}"));
    }
    let dir = home.join(".claude-accounts").join(account);
    if !dir.is_dir() {
        return Err(format!("compte absent du Mac : {account}"));
    }
    Ok(Some(dir))
}

/// What a pane runs. Both go through a login shell, for the PATH and the
/// settings Alexis has in Terminal; `exec` then leaves `claude` alone in the
/// pane. Its path is `$0`, never read by the shell as code.
fn argv(program: Program, claude: Option<&Path>) -> Result<Vec<OsString>, String> {
    let mut argv: Vec<OsString> = vec![ZSH.into(), "-l".into()];
    if program == Program::Claude {
        let claude = claude.ok_or("Claude Code introuvable sur le Mac")?;
        argv.extend(["-c".into(), "exec \"$0\"".into(), claude.into()]);
    }
    Ok(argv)
}

/// Variables that must not reach a pane: those of a Claude session (the app
/// started from one, `CLAUDE_CONFIG_DIR` included) lose its transcript
/// (REVIEW.md « Transcript perdu »), and an API key would bill the session
/// instead of its claude.ai account (REVIEW.md « Clé des crédits API »).
fn inherited_to_drop(name: &str) -> bool {
    name.starts_with("CLAUDE") || name == "ANTHROPIC_API_KEY" || name == "ANTHROPIC_AUTH_TOKEN"
}

fn scrub(cmd: &mut CommandBuilder) {
    let names: Vec<String> = cmd
        .iter_full_env_as_str()
        .map(|(name, _)| name)
        .filter(|name| inherited_to_drop(name))
        .map(str::to_string)
        .collect();
    for name in names {
        cmd.env_remove(name);
    }
}

fn command(argv: Vec<OsString>, dir: &Path, config_dir: Option<&Path>) -> CommandBuilder {
    let mut cmd = CommandBuilder::from_argv(argv);
    cmd.cwd(dir);
    scrub(&mut cmd);
    if let Some(config_dir) = config_dir {
        cmd.env("CLAUDE_CONFIG_DIR", config_dir);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if cmd.get_env("LANG").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }
    // An app opened from the Finder has no Homebrew in its PATH; the login
    // shell's profile may set it again.
    let path = cmd
        .get_env("PATH")
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    cmd.env("PATH", format!("/opt/homebrew/bin:/usr/local/bin:{path}"));
    cmd
}

/// A new pane id: `mac-` and hex digits.
fn new_id() -> String {
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let count = COUNT.fetch_add(1, Ordering::Relaxed) & 0xffff;
    format!("{ID_PREFIX}{nanos:x}{count:04x}")
}

fn valid_pane_id(id: &str) -> bool {
    id.strip_prefix(ID_PREFIX)
        .is_some_and(|n| !n.is_empty() && n.len() <= 40 && n.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// What a pane tells the page.
enum PaneEvent {
    Render(RenderPayload),
    Closed(String),
}

type Sink = Arc<dyn Fn(PaneEvent) + Send + Sync>;

/// A pane's program. It is reaped only under its pane's lock (`ended`), so a
/// hang-up never reaches a pid the system has since given to another process.
struct Process {
    child: Box<dyn Child + Send + Sync>,
    /// SIGHUP alone: `Child::kill` follows it with SIGKILL after 200 ms.
    killer: Box<dyn ChildKiller + Send + Sync>,
}

impl Process {
    fn new(child: Box<dyn Child + Send + Sync>) -> Self {
        Self {
            killer: child.clone_killer(),
            child,
        }
    }

    /// Whether the program has ended; it is reaped then.
    fn ended(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(None))
    }

    /// SIGHUP, as a closed terminal window sends, to a program still
    /// running. Whether it was sent.
    fn hang_up(&mut self) -> bool {
        if self.ended() {
            return false;
        }
        let _ = self.killer.kill();
        true
    }

    /// SIGKILL to a program still running after its hang-up (`KILL_GRACE`).
    /// `Child::kill` sends SIGHUP again, waits 200 ms, then SIGKILL, never to
    /// a program already reaped. Whether it was still running.
    fn kill(&mut self) -> bool {
        if self.ended() {
            return false;
        }
        let _ = self.child.kill();
        true
    }
}

struct Pane {
    term: Mutex<TerminalState>,
    scroll_offset: AtomicU32,
    dirty: AtomicBool,
    /// The page shows it (`mac_term_set_shown`): frames at full rate.
    shown: AtomicBool,
    /// The pane has ended: no more frames.
    stop: AtomicBool,
    /// The page was told so (`finish`).
    closed: AtomicBool,
    /// Held while a frame or the end goes to the page, so that no frame
    /// follows the closed event.
    sending: Mutex<()>,
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    process: Mutex<Process>,
}

impl Pane {
    fn frame(&self, id: &str) -> RenderPayload {
        render_payload(id, &mut lock(&self.term), &self.scroll_offset)
    }

    /// The pane's end, seen by the reader (the PTY's last bytes) or by the
    /// wait thread (its program ended while a process it left keeps the PTY
    /// open, so the last bytes never come), whichever comes first: frames
    /// stop, the page gets the last one and the closed event, once.
    fn finish(&self, id: &str, sink: &Sink) {
        let _sending = lock(&self.sending);
        self.stop.store(true, Ordering::Release);
        if !self.closed.swap(true, Ordering::AcqRel) {
            sink(PaneEvent::Render(self.frame(id)));
            sink(PaneEvent::Closed(id.to_string()));
        }
    }

    /// One tick of the frame thread, after its sleep: the pending changes go
    /// to the page if due. False once the pane has ended: the thread stops,
    /// and nothing is sent after the closed event.
    fn flush_tick(&self, id: &str, sink: &Sink, last_sent: &mut Instant) -> bool {
        if self.stop.load(Ordering::Acquire) {
            return false;
        }
        if !page_ready() || !self.dirty.load(Ordering::Acquire) {
            return true;
        }
        let due = frame_due(self.shown.load(Ordering::Acquire), last_sent.elapsed());
        if due && self.dirty.swap(false, Ordering::AcqRel) {
            let _sending = lock(&self.sending);
            if self.stop.load(Ordering::Acquire) {
                return false;
            }
            sink(PaneEvent::Render(self.frame(id)));
            *last_sent = Instant::now();
        }
        true
    }

    fn write(&self, bytes: &[u8]) -> Result<(), String> {
        let mut writer = lock(&self.writer);
        writer
            .write_all(bytes)
            .and_then(|()| writer.flush())
            .map_err(|e| e.to_string())
    }
}

/// What a spawn asks for, checked.
struct Launch {
    argv: Vec<OsString>,
    dir: PathBuf,
    config_dir: Option<PathBuf>,
    program: Program,
    account: String,
    cols: u16,
    rows: u16,
}

/// The open panes, and the places taken by panes still opening.
#[derive(Default)]
struct Panes {
    by_id: HashMap<String, Arc<Pane>>,
    opening: usize,
}

/// A place among the `MAX_PANES`, taken under the lock before the PTY opens
/// (two spawns at once cannot both take the last one), given back if the
/// pane does not open.
struct Slot<'a>(&'a Mutex<Panes>);

impl Slot<'_> {
    fn fill(self, id: String, pane: Arc<Pane>) {
        let mut panes = lock(self.0);
        panes.by_id.insert(id, pane);
        panes.opening -= 1;
        drop(panes);
        std::mem::forget(self);
    }
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        lock(self.0).opening -= 1;
    }
}

/// The Mac's panes, and its list of sessions.
pub struct Terms {
    panes: Mutex<Panes>,
    list: Arc<Mutex<SessionList>>,
}

impl Default for Terms {
    fn default() -> Self {
        Self::load(list_path())
    }
}

impl Terms {
    fn load(path: Option<PathBuf>) -> Self {
        Self {
            panes: Mutex::default(),
            list: Arc::new(Mutex::new(SessionList::load(path))),
        }
    }

    fn pane(&self, id: &str) -> Result<Arc<Pane>, String> {
        lock(&self.panes)
            .by_id
            .get(id)
            .cloned()
            .ok_or_else(|| format!("session du Mac inconnue : {id}"))
    }

    fn reserve(&self) -> Result<Slot<'_>, String> {
        let mut panes = lock(&self.panes);
        if panes.by_id.len() + panes.opening >= MAX_PANES {
            return Err(format!("{MAX_PANES} terminaux du Mac au plus"));
        }
        panes.opening += 1;
        Ok(Slot(&self.panes))
    }

    fn open(&self, launch: Launch, sink: Sink) -> Result<String, String> {
        let slot = self.reserve()?;
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: launch.rows,
                cols: launch.cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
        let cmd = command(launch.argv, &launch.dir, launch.config_dir.as_deref());
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
        drop(pair.slave);
        let opened = pair
            .master
            .try_clone_reader()
            .and_then(|reader| Ok((reader, pair.master.take_writer()?)));
        let (mut reader, writer) = match opened {
            Ok(io) => io,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e.to_string());
            }
        };

        let id = new_id();
        let pane = Arc::new(Pane {
            term: Mutex::new(TerminalState::new(launch.rows, launch.cols)),
            scroll_offset: AtomicU32::new(0),
            dirty: AtomicBool::new(true),
            shown: AtomicBool::new(false),
            stop: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            sending: Mutex::new(()),
            writer: Mutex::new(writer),
            master: Mutex::new(pair.master),
            process: Mutex::new(Process::new(child)),
        });
        slot.fill(id.clone(), pane.clone());
        lock(&self.list).add(SessionInfo {
            id: id.clone(),
            dir: launch.dir.to_string_lossy().into_owned(),
            program: launch.program,
            account: launch.account,
            title: String::new(),
            alive: true,
            created: now_ms(),
            ended: None,
        });

        // Reader: the PTY's bytes into the screen, queries answered as pc1
        // does (`handle_terminal_queries`).
        let read_pane = pane.clone();
        let read_id = id.clone();
        let read_sink = sink.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let chunk = &buf[..n];
                let replies = lock(&read_pane.term).query_replies(chunk);
                if !replies.is_empty() {
                    let _ = read_pane.write(&replies);
                }
                lock(&read_pane.term).advance_bytes(chunk);
                read_pane.dirty.store(true, Ordering::Release);
            }
            read_pane.finish(&read_id, &read_sink);
        });

        // Frames: changes coalesced, 30 a second at most for a shown pane,
        // 2 for the others.
        let flush_pane = pane.clone();
        let flush_id = id.clone();
        let flush_sink = sink.clone();
        std::thread::spawn(move || {
            let mut last_sent = Instant::now();
            loop {
                std::thread::sleep(FRAME_INTERVAL);
                if !flush_pane.flush_tick(&flush_id, &flush_sink, &mut last_sent) {
                    break;
                }
            }
        });

        let wait_id = id.clone();
        let list = self.list.clone();
        std::thread::spawn(move || watch_exit(&pane, &wait_id, &sink, &list));
        Ok(id)
    }

    fn input(&self, id: &str, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > MAX_INPUT_BYTES {
            return Err(format!(
                "saisie trop longue : {} octets ({MAX_INPUT_BYTES} au plus)",
                bytes.len()
            ));
        }
        let pane = self.pane(id)?;
        // Typing brings the screen back to its live bottom, as on pc1.
        if pane.scroll_offset.swap(0, Ordering::AcqRel) != 0 {
            pane.dirty.store(true, Ordering::Release);
        }
        pane.write(bytes)
    }

    fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let (cols, rows) = (cols.clamp(1, MAX_TERM_DIM), rows.clamp(1, MAX_TERM_DIM));
        let pane = self.pane(id)?;
        lock(&pane.master)
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
        lock(&pane.term).set_size(rows, cols);
        pane.dirty.store(true, Ordering::Release);
        Ok(())
    }

    /// pc1's `scroll_terminal`: `delta` lines into the history (positive is
    /// up); on the alternate screen (Claude Code) a page key, one per call,
    /// for the program to scroll itself.
    fn scroll(&self, id: &str, delta: i32) -> Result<(), String> {
        let pane = self.pane(id)?;
        let (on_alt, max) = {
            let term = lock(&pane.term);
            (term.is_on_alt_screen(), term.scrollback_len() as i64)
        };
        if on_alt {
            return match delta {
                0 => Ok(()),
                d if d > 0 => pane.write(b"\x1b[5~"),
                _ => pane.write(b"\x1b[6~"),
            };
        }
        let current = pane.scroll_offset.load(Ordering::Acquire) as i64;
        let next = (current + delta as i64).clamp(0, max) as u32;
        pane.scroll_offset.store(next, Ordering::Release);
        pane.dirty.store(true, Ordering::Release);
        Ok(())
    }

    /// Ends the pane's program if it still runs (`hang_up`, then SIGKILL
    /// after `KILL_GRACE` if it ignored it) and forgets the session.
    fn close(&self, id: &str) -> Result<(), String> {
        let pane = lock(&self.panes).by_id.remove(id);
        lock(&self.list).remove(id);
        if let Some(pane) = pane {
            pane.shown.store(false, Ordering::Release);
            if lock(&pane.process).hang_up() {
                std::thread::spawn(move || {
                    std::thread::sleep(KILL_GRACE);
                    lock(&pane.process).kill();
                });
            }
        }
        Ok(())
    }

    /// The panes the page shows now, the others are not; unknown ids are
    /// ignored. A pane that comes on screen gets a frame on the next tick.
    fn set_shown(&self, ids: &[String]) -> Result<(), String> {
        if ids.len() > MAX_SHOWN_IDS {
            return Err(format!(
                "trop de terminaux affichés : {} ({MAX_SHOWN_IDS} au plus)",
                ids.len()
            ));
        }
        let shown: HashSet<&str> = ids.iter().map(String::as_str).collect();
        for (id, pane) in &lock(&self.panes).by_id {
            let now = shown.contains(id.as_str());
            if !pane.shown.swap(now, Ordering::AcqRel) && now {
                pane.dirty.store(true, Ordering::Release);
            }
        }
        Ok(())
    }

    fn list(&self) -> Vec<SessionInfo> {
        let mut sessions = lock(&self.list).sessions.clone();
        let panes = lock(&self.panes);
        for s in sessions.iter_mut().filter(|s| s.alive) {
            if let Some(pane) = panes.by_id.get(&s.id) {
                s.title = lock(&pane.term).title().to_string();
                // The page heard of its end before the wait thread wrote it
                // in the list (up to `EXIT_POLL` later).
                if pane.closed.load(Ordering::Acquire) {
                    s.alive = false;
                }
            }
        }
        sessions
    }
}

/// The wait thread: once the pane's program has ended, the page and the list
/// say so, with the last title. The PTY's last bytes usually come first; a
/// process the program left may keep the PTY open, and then they never come.
fn watch_exit(pane: &Pane, id: &str, sink: &Sink, list: &Mutex<SessionList>) {
    while !lock(&pane.process).ended() {
        std::thread::sleep(EXIT_POLL);
    }
    let deadline = Instant::now() + LAST_BYTES_WAIT;
    while !pane.stop.load(Ordering::Acquire) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    pane.finish(id, sink);
    let title = lock(&pane.term).title().to_string();
    lock(list).end(id, title);
}

/// Whether pc1's page is loaded in the main window (`page_loading`,
/// `page_loaded` from `main.rs`): frames are built for it alone.
static PAGE_READY: AtomicBool = AtomicBool::new(false);

fn page_ready() -> bool {
    PAGE_READY.load(Ordering::Acquire)
}

/// A page starts loading: until pc1's has loaded, no frame is built.
pub fn page_loading() {
    PAGE_READY.store(false, Ordering::Release);
}

/// pc1's page has loaded; it asks for each pane's frame (`mac_term_frame`).
pub fn page_loaded() {
    PAGE_READY.store(true, Ordering::Release);
}

/// The script that hands `detail` to pc1's page, and to no other page the
/// window may have moved to meanwhile.
fn event_script(name: &str, detail: &str) -> String {
    format!(
        "if (location.origin === {PC1_ORIGIN:?}) window.dispatchEvent(new CustomEvent({name:?}, {{ detail: {detail} }}))"
    )
}

fn page_sink(app: AppHandle) -> Sink {
    Arc::new(move |event| {
        if !page_ready() {
            return;
        }
        let Some(window) = app.get_webview_window(MAIN) else {
            return;
        };
        let script = match event {
            PaneEvent::Render(payload) => match serde_json::to_string(&payload) {
                Ok(json) => event_script("arkadia-mac-term-render", &json),
                Err(_) => return,
            },
            PaneEvent::Closed(id) => event_script(
                "arkadia-mac-term-closed",
                &serde_json::json!({ "paneId": id }).to_string(),
            ),
        };
        let _ = window.eval(script);
    })
}

/// Opens a pane on the Mac: `program` (`claude` or `shell`) in `dir`, a
/// folder inside `~/Projets`, on `account` (`main` or none for the main
/// one). Returns its id.
// Off the main thread: it resolves paths, writes the list, starts a process.
#[tauri::command(async)]
pub fn mac_term_spawn(
    webview: Webview,
    terms: State<'_, Terms>,
    dir: String,
    program: Program,
    account: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<String, String> {
    guard(&webview)?;
    let home = home()?;
    let dir = project_dir(&home.join(PROJECTS), &dir)?;
    let account = account.unwrap_or_else(|| MAIN_ACCOUNT.into());
    let config_dir = account_dir(&home, &account)?;
    let claude = crate::voice::claude_binary();
    let launch = Launch {
        argv: argv(program, claude.as_deref())?,
        dir,
        config_dir,
        program,
        account,
        cols: cols.clamp(1, MAX_TERM_DIM),
        rows: rows.clamp(1, MAX_TERM_DIM),
    };
    terms.open(launch, page_sink(webview.app_handle().clone()))
}

/// Types into a pane: raw bytes, as a terminal needs (64 KiB at most).
#[tauri::command(async)]
pub fn mac_term_input(
    webview: Webview,
    terms: State<'_, Terms>,
    pane_id: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    guard(&webview)?;
    terms.input(&pane_id, &bytes)
}

#[tauri::command(async)]
pub fn mac_term_resize(
    webview: Webview,
    terms: State<'_, Terms>,
    pane_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    guard(&webview)?;
    terms.resize(&pane_id, cols, rows)
}

#[tauri::command(async)]
pub fn mac_term_scroll(
    webview: Webview,
    terms: State<'_, Terms>,
    pane_id: String,
    delta: i32,
) -> Result<(), String> {
    guard(&webview)?;
    terms.scroll(&pane_id, delta)
}

#[tauri::command(async)]
pub fn mac_term_close(
    webview: Webview,
    terms: State<'_, Terms>,
    pane_id: String,
) -> Result<(), String> {
    guard(&webview)?;
    terms.close(&pane_id)
}

/// The panes the page shows now (any other gets 2 frames a second).
#[tauri::command(async)]
pub fn mac_term_set_shown(
    webview: Webview,
    terms: State<'_, Terms>,
    pane_ids: Vec<String>,
) -> Result<(), String> {
    guard(&webview)?;
    terms.set_shown(&pane_ids)
}

/// The Mac's sessions, ended ones included.
#[tauri::command(async)]
pub fn mac_term_list(
    webview: Webview,
    terms: State<'_, Terms>,
) -> Result<Vec<SessionInfo>, String> {
    guard(&webview)?;
    Ok(terms.list())
}

/// A pane's current frame, for a page that just (re)loaded.
#[tauri::command(async)]
pub fn mac_term_frame(
    webview: Webview,
    terms: State<'_, Terms>,
    pane_id: String,
) -> Result<RenderPayload, String> {
    guard(&webview)?;
    Ok(terms.pane(&pane_id)?.frame(&pane_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh folder of the temp dir, resolved (`/var` is `/private/var`).
    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("arkadia-terms-{}", new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn a_pane_opens_only_inside_the_projects() {
        let base = temp();
        let root = base.join(PROJECTS);
        let project = root.join("App");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(base.join("secret")).unwrap();
        std::fs::write(root.join("file.txt"), "x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(base.join("secret"), root.join("escape")).unwrap();

        let path = |p: &Path| p.to_str().unwrap().to_string();
        assert_eq!(project_dir(&root, &path(&project)).unwrap(), project);
        assert_eq!(
            project_dir(&root, &format!("{}/App/../App", path(&root))).unwrap(),
            project
        );
        for bad in [
            path(&root),
            path(&base.join("secret")),
            format!("{}/App/../../secret", path(&root)),
            path(&root.join("escape")),
            path(&root.join("file.txt")),
            path(&root.join("missing")),
            "App".to_string(),
            String::new(),
        ] {
            assert!(project_dir(&root, &bad).is_err(), "{bad}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn an_account_is_main_or_an_existing_folder() {
        let home = temp();
        std::fs::create_dir_all(home.join(".claude-accounts/1e37cada")).unwrap();
        assert_eq!(account_dir(&home, MAIN_ACCOUNT).unwrap(), None);
        assert_eq!(
            account_dir(&home, "1e37cada").unwrap(),
            Some(home.join(".claude-accounts/1e37cada"))
        );
        for bad in [
            "da1b0300",
            "1E37CADA",
            "1e37cad",
            "1e37cada0",
            "../x/ab",
            "",
            "main/",
        ] {
            assert!(account_dir(&home, bad).is_err(), "{bad}");
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_pane_gets_no_claude_session_nor_api_key() {
        let mut cmd = CommandBuilder::new("x");
        for name in [
            "CLAUDECODE",
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_CONFIG_DIR",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
        ] {
            cmd.env(name, "1");
        }
        cmd.env("HOME_LIKE", "kept");
        scrub(&mut cmd);
        let names: Vec<&str> = cmd.iter_full_env_as_str().map(|(k, _)| k).collect();
        assert!(names.contains(&"HOME_LIKE"));
        assert!(!names.iter().any(|n| inherited_to_drop(n)), "{names:?}");

        let dir = Path::new("/tmp");
        let main = command(argv(Program::Shell, None).unwrap(), dir, None);
        assert_eq!(main.get_env("CLAUDE_CONFIG_DIR"), None);
        assert_eq!(main.get_env("ANTHROPIC_API_KEY"), None);
        let other = command(
            vec!["x".into()],
            dir,
            Some(Path::new("/h/.claude-accounts/1e37cada")),
        );
        assert_eq!(
            other.get_env("CLAUDE_CONFIG_DIR"),
            Some(std::ffi::OsStr::new("/h/.claude-accounts/1e37cada"))
        );
        assert!(other
            .get_env("PATH")
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("/opt/homebrew/bin:"));
    }

    #[test]
    fn claude_runs_by_its_path_never_as_shell_code() {
        let claude = Path::new("/opt/homebrew/bin/claude; rm -rf ~");
        assert_eq!(
            argv(Program::Claude, Some(claude)).unwrap(),
            [
                ZSH,
                "-l",
                "-c",
                "exec \"$0\"",
                "/opt/homebrew/bin/claude; rm -rf ~"
            ]
            .map(OsString::from)
        );
        assert_eq!(
            argv(Program::Shell, None).unwrap(),
            [ZSH, "-l"].map(OsString::from)
        );
        assert!(argv(Program::Claude, None).is_err());
        assert!(serde_json::from_str::<Program>(r#""bash""#).is_err());
    }

    #[test]
    fn pane_ids_hold_no_path() {
        assert!(valid_pane_id(&new_id()));
        assert_ne!(new_id(), new_id());
        for bad in ["", "mac-", "mac-../x", "mac-12/3", "voice-1a", "mac-xyz"] {
            assert!(!valid_pane_id(bad), "{bad}");
        }
    }

    fn info(id: &str, alive: bool, created: u64) -> SessionInfo {
        SessionInfo {
            id: id.into(),
            dir: "/Users/x/Projets/App".into(),
            program: Program::Claude,
            account: MAIN_ACCOUNT.into(),
            title: String::new(),
            alive,
            created,
            ended: (!alive).then_some(created + 1),
        }
    }

    #[test]
    fn the_list_survives_a_restart_with_its_sessions_ended() {
        let dir = temp();
        let path = dir.join(LIST_FILE);
        let mut list = SessionList::load(Some(path.clone()));
        assert!(list.sessions.is_empty());
        list.add(info("mac-a1", true, 10));
        list.add(info("mac-b2", true, 20));
        list.end("mac-b2", "fini".into());
        list.add(info("mac-c3", true, 30));
        list.remove("mac-c3");
        assert!(!dir.join("mac-sessions.json.tmp").exists());

        let json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let first = &json["sessions"][0];
        for key in [
            "id", "dir", "program", "account", "title", "alive", "created",
        ] {
            assert!(first.get(key).is_some(), "{key}");
        }
        assert_eq!(first["program"], "claude");

        let again = SessionList::load(Some(path.clone()));
        let ids: Vec<&str> = again.sessions.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["mac-a1", "mac-b2"]);
        assert!(again.sessions.iter().all(|s| !s.alive && s.ended.is_some()));
        assert_eq!(again.sessions[1].title, "fini");
        // The file no longer says the session of the earlier run is alive.
        let saved: ListFile = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved.sessions, again.sessions);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_list_keeps_the_newest_ended_sessions() {
        let mut list = SessionList::load(None);
        list.sessions.push(info("mac-ff", true, 1));
        for i in 0..(MAX_ENDED as u64 + 5) {
            list.sessions
                .push(info(&format!("mac-{i:x}0"), false, 100 + i));
        }
        list.prune();
        assert_eq!(list.sessions.len(), MAX_ENDED + 1);
        assert!(list.sessions.iter().any(|s| s.id == "mac-ff"));
        assert!(!list.sessions.iter().any(|s| s.id == "mac-00"));
        // A file of garbage or with foreign ids lists nothing of them.
        let dir = temp();
        let path = dir.join(LIST_FILE);
        std::fs::write(&path, "not json").unwrap();
        assert!(SessionList::load(Some(path.clone())).sessions.is_empty());
        std::fs::write(&path, r#"{"sessions":[{"id":"../x","dir":"/","program":"shell","account":"main","title":"","alive":true,"created":1}]}"#).unwrap();
        assert!(SessionList::load(Some(path)).sessions.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_page_event_reaches_pc1_alone() {
        assert_eq!(
            event_script("arkadia-mac-term-closed", r#"{"paneId":"mac-1"}"#),
            r#"if (location.origin === "https://pc1.tailc880c9.ts.net") window.dispatchEvent(new CustomEvent("arkadia-mac-term-closed", { detail: {"paneId":"mac-1"} }))"#
        );
    }

    #[test]
    fn two_spawns_cannot_both_take_the_last_place() {
        let terms = Terms::load(None);
        let slots: Vec<Slot> = (0..MAX_PANES).map(|_| terms.reserve().unwrap()).collect();
        assert!(terms.reserve().is_err());
        drop(slots);
        assert_eq!(lock(&terms.panes).opening, 0);
        assert!(terms.reserve().is_ok());
        assert_eq!(lock(&terms.panes).opening, 0);
    }

    /// A pane running `argv` on a real PTY, with no thread reading it.
    #[cfg(unix)]
    fn pane_running(argv: &[&str]) -> Arc<Pane> {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let cmd = CommandBuilder::from_argv(argv.iter().map(OsString::from).collect());
        let child = pair.slave.spawn_command(cmd).unwrap();
        let writer = pair.master.take_writer().unwrap();
        Arc::new(Pane {
            term: Mutex::new(TerminalState::new(24, 80)),
            scroll_offset: AtomicU32::new(0),
            dirty: AtomicBool::new(false),
            shown: AtomicBool::new(false),
            stop: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            sending: Mutex::new(()),
            writer: Mutex::new(writer),
            master: Mutex::new(pair.master),
            process: Mutex::new(Process::new(child)),
        })
    }

    #[derive(Clone, Debug, Default)]
    struct CountingKiller(Arc<AtomicU32>);

    impl ChildKiller for CountingKiller {
        fn kill(&mut self) -> std::io::Result<()> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
            Box::new(self.clone())
        }
    }

    /// Once reaped, the program's pid may belong to any other process: a
    /// pane closed after its end signals nothing.
    #[cfg(unix)]
    #[test]
    fn a_pane_whose_program_ended_is_never_signalled() {
        let terms = Terms::load(None);
        let ended = pane_running(&["/usr/bin/true"]);
        let running = pane_running(&["/bin/sleep", "30"]);
        let kills = CountingKiller::default();
        for pane in [&ended, &running] {
            lock(&pane.process).killer = Box::new(kills.clone());
        }
        // As the wait thread does: polled until reaped.
        let deadline = Instant::now() + Duration::from_secs(5);
        while !lock(&ended.process).ended() {
            assert!(Instant::now() < deadline, "true did not end");
            std::thread::sleep(Duration::from_millis(10));
        }
        {
            let mut panes = lock(&terms.panes);
            panes.by_id.insert("mac-e1".into(), ended.clone());
            panes.by_id.insert("mac-a1".into(), running.clone());
        }
        terms.close("mac-e1").unwrap();
        assert_eq!(kills.0.load(Ordering::SeqCst), 0);
        assert!(!lock(&ended.process).hang_up());
        assert_eq!(kills.0.load(Ordering::SeqCst), 0);
        terms.close("mac-a1").unwrap();
        assert_eq!(kills.0.load(Ordering::SeqCst), 1);
        let mut process = lock(&running.process);
        let _ = process.child.kill();
        let _ = process.child.wait();
    }

    #[cfg(unix)]
    #[test]
    fn only_the_panes_the_page_shows_get_the_full_rate() {
        assert!(frame_due(true, Duration::ZERO));
        assert!(!frame_due(false, Duration::from_millis(100)));
        assert!(frame_due(false, HIDDEN_FRAME_INTERVAL));

        let terms = Terms::load(None);
        let (a, b) = (
            pane_running(&["/usr/bin/true"]),
            pane_running(&["/usr/bin/true"]),
        );
        {
            let mut panes = lock(&terms.panes);
            panes.by_id.insert("mac-a1".into(), a.clone());
            panes.by_id.insert("mac-b2".into(), b.clone());
        }
        let ids = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        terms.set_shown(&ids(&["mac-a1", "mac-ff"])).unwrap();
        // On screen: a frame on the next tick.
        assert!(a.shown.load(Ordering::Acquire) && a.dirty.load(Ordering::Acquire));
        assert!(!b.shown.load(Ordering::Acquire) && !b.dirty.load(Ordering::Acquire));
        // Still shown: no frame of its own.
        a.dirty.store(false, Ordering::Release);
        terms.set_shown(&ids(&["mac-a1"])).unwrap();
        assert!(!a.dirty.load(Ordering::Acquire));
        terms.set_shown(&[]).unwrap();
        assert!(!a.shown.load(Ordering::Acquire));
        let too_many = vec!["mac-a1".to_string(); MAX_SHOWN_IDS + 1];
        assert!(terms.set_shown(&too_many).is_err());
        assert!(!a.shown.load(Ordering::Acquire));
    }

    /// No PTY reader here, as when a process the program left keeps the PTY
    /// open (macOS closes it when the program, its session leader, ends, so
    /// a real one cannot show it): the page and the list hear of the end all
    /// the same, and once only.
    #[cfg(unix)]
    #[test]
    fn a_pane_ends_even_if_its_pty_gives_no_last_bytes() {
        let pane = pane_running(&["/usr/bin/true"]);
        let list = Mutex::new(SessionList::load(None));
        lock(&list).add(info("mac-e1", true, 1));
        let events: Arc<Mutex<Vec<String>>> = Arc::default();
        let seen = events.clone();
        let sink: Sink = Arc::new(move |event| {
            if let PaneEvent::Closed(id) = event {
                lock(&seen).push(id);
            }
        });
        watch_exit(&pane, "mac-e1", &sink, &list);
        assert_eq!(lock(&events).as_slice(), ["mac-e1"]);
        assert!(pane.stop.load(Ordering::Acquire));
        assert!(!lock(&list).sessions[0].alive);
        // The reader's EOF, coming later, tells the page nothing more.
        pane.finish("mac-e1", &sink);
        assert_eq!(lock(&events).len(), 1);
    }

    /// The closed event can come up to `EXIT_POLL` before the wait thread
    /// ends the session in the list: the list already says it ended.
    #[cfg(unix)]
    #[test]
    fn a_pane_the_page_saw_end_is_listed_as_ended() {
        let terms = Terms::load(None);
        let pane = pane_running(&["/usr/bin/true"]);
        lock(&terms.panes)
            .by_id
            .insert("mac-e1".into(), pane.clone());
        lock(&terms.list).add(info("mac-e1", true, 1));
        assert!(terms.list()[0].alive);
        pane.closed.store(true, Ordering::Release);
        assert!(!terms.list()[0].alive);
    }

    /// A program that ignores SIGHUP would keep its PTY and its place for
    /// ever: SIGKILL follows `KILL_GRACE` after the close.
    #[cfg(unix)]
    #[test]
    fn a_closed_pane_that_ignores_the_hang_up_is_killed() {
        let terms = Terms::load(None);
        let pane = pane_running(&["/bin/sh", "-c", "trap '' HUP; exec /bin/sleep 30"]);
        // Time for the shell to set its trap before the hang-up.
        std::thread::sleep(Duration::from_millis(500));
        pane.shown.store(true, Ordering::Release);
        lock(&terms.panes)
            .by_id
            .insert("mac-h1".into(), pane.clone());
        let closed = Instant::now();
        terms.close("mac-h1").unwrap();
        assert!(!pane.shown.load(Ordering::Acquire));
        std::thread::sleep(Duration::from_millis(300));
        assert!(!lock(&pane.process).ended(), "sleep should ignore SIGHUP");
        let deadline = closed + KILL_GRACE + Duration::from_secs(3);
        while !lock(&pane.process).ended() {
            assert!(Instant::now() < deadline, "not killed");
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(closed.elapsed() >= KILL_GRACE);
        // Reaped: never signalled again.
        assert!(!lock(&pane.process).kill());
    }

    /// The frame thread stops at the pane's end: no frame after the closed
    /// event.
    #[cfg(unix)]
    #[test]
    fn no_frame_follows_the_closed_event() {
        let pane = pane_running(&["/usr/bin/true"]);
        let events: Arc<Mutex<Vec<&'static str>>> = Arc::default();
        let seen = events.clone();
        let sink: Sink = Arc::new(move |event| {
            lock(&seen).push(match event {
                PaneEvent::Render(_) => "frame",
                PaneEvent::Closed(_) => "closed",
            });
        });
        page_loaded();
        let mut last_sent = Instant::now();
        pane.shown.store(true, Ordering::Release);
        pane.dirty.store(true, Ordering::Release);
        assert!(pane.flush_tick("mac-f1", &sink, &mut last_sent));
        assert_eq!(lock(&events).as_slice(), ["frame"]);
        pane.finish("mac-f1", &sink);
        pane.dirty.store(true, Ordering::Release);
        assert!(!pane.flush_tick("mac-f1", &sink, &mut last_sent));
        assert_eq!(lock(&events).as_slice(), ["frame", "frame", "closed"]);
    }

    /// A real PTY: zsh as a login shell in a project, its output drawn by
    /// pc1's emulator, its end in the list.
    #[cfg(unix)]
    #[test]
    fn a_real_shell_runs_and_ends() {
        let base = temp();
        let project = base.join(PROJECTS).join("App");
        std::fs::create_dir_all(&project).unwrap();
        let terms = Terms::load(Some(base.join(LIST_FILE)));
        let events: Arc<Mutex<Vec<String>>> = Arc::default();
        let seen = events.clone();
        let sink: Sink = Arc::new(move |event| {
            if let PaneEvent::Closed(id) = event {
                lock(&seen).push(id);
            }
        });
        let mut argv = argv(Program::Shell, None).unwrap();
        argv.extend(["-c".into(), "echo ok; echo \"$CLAUDECODE|$PWD\"".into()]);
        let id = terms
            .open(
                Launch {
                    argv,
                    dir: project_dir(&base.join(PROJECTS), project.to_str().unwrap()).unwrap(),
                    config_dir: None,
                    program: Program::Shell,
                    account: MAIN_ACCOUNT.into(),
                    // Wide enough for the temp folder's long path on one row.
                    cols: 300,
                    rows: 24,
                },
                sink,
            )
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while lock(&events).is_empty() || terms.list()[0].alive {
            assert!(std::time::Instant::now() < deadline, "zsh did not end");
            std::thread::sleep(Duration::from_millis(50));
        }
        let frame = terms.pane(&id).unwrap().frame(&id);
        let text: Vec<String> = frame
            .lines
            .iter()
            .map(|runs| runs.iter().map(|r| r.text.as_str()).collect::<String>())
            .collect();
        assert!(text.iter().any(|l| l.trim_end() == "ok"), "{text:?}");
        let pwd = format!("|{}", project.display());
        assert!(text.iter().any(|l| l.trim_end() == pwd), "{text:?}");
        assert_eq!(lock(&events).as_slice(), [id.clone()]);
        assert!(terms.input(&id, &vec![b'a'; MAX_INPUT_BYTES + 1]).is_err());
        terms.close(&id).unwrap();
        assert!(terms.list().is_empty());
        assert!(terms.pane(&id).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }
}
