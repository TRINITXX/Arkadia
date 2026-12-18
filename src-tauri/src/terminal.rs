use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use crate::agent_registry::AgentRegistry;
use crate::pane_viewers::{frame_due, PaneViewers};
use crate::render_payload::render_payload;
pub use crate::render_payload::RenderPayload;
use crate::terminal_state::{
    encode_mouse, MessageMarker, MouseProtocol, SearchHit, TerminalState, DEFAULT_SCROLLBACK_CAP,
    SCROLLBACK_CAP_MAX, SCROLLBACK_CAP_MIN,
};

const FRAME_INTERVAL: Duration = Duration::from_millis(16);

/// Refuse PTY writes larger than this — protects against runaway frontend code
/// (paste loops, fuzzed input) flooding the writer thread.
const MAX_INPUT_BYTES: usize = 65_536;

/// Clamp cols/rows on resize and mouse coords. 1000×1000 is far beyond any
/// realistic terminal size and prevents the PTY from being asked to allocate
/// absurd buffers if the renderer reports a bogus dimension.
const MAX_TERM_DIM: u16 = 1000;

/// Frames sent to the webviews since launch, for the watchdog's load line.
static FRAMES_EMITTED: AtomicU64 = AtomicU64::new(0);

pub fn frames_emitted() -> u64 {
    FRAMES_EMITTED.load(Ordering::Relaxed)
}

type SharedWriter = Arc<Mutex<PaneWriter>>;
type SharedTerm = Arc<Mutex<TerminalState>>;

/// How long pwsh takes to show its first prompt (~600-800 ms): input written
/// earlier waits, so `ccd --resume …` lands at the prompt.
const PROMPT_DELAY: Duration = Duration::from_millis(800);

/// Input a pane holds for its shell at most (dormant or starting): a writer
/// stuck in a loop must not grow it without end.
const MAX_HELD_BYTES: usize = 4 * MAX_INPUT_BYTES;

/// A pane's input. Every clone of its `SharedWriter` (input, wheel, mouse,
/// the reader's answers) shares this one, so the shell's input is swapped in
/// here once and all of them reach it. Until then, and until its prompt is up,
/// input is held in order (`release`).
struct PaneWriter {
    shell: Option<Box<dyn Write + Send>>,
    held: bool,
    pending: Vec<u8>,
}

impl PaneWriter {
    fn new() -> Self {
        Self {
            shell: None,
            held: true,
            pending: Vec::new(),
        }
    }

    /// The shell's input, once it runs. Input stays held until `release`.
    fn attach(&mut self, shell: Box<dyn Write + Send>) {
        self.shell = Some(shell);
    }

    /// The prompt is up: the held input goes first, in order, then every
    /// later write goes straight through.
    fn release(&mut self) -> std::io::Result<()> {
        self.held = false;
        let pending = std::mem::take(&mut self.pending);
        if pending.is_empty() {
            return Ok(());
        }
        self.write_all(&pending)?;
        self.flush()
    }

    /// Answers to the shell's own queries (cursor position…): never behind
    /// held input, the shell may be waiting for them to show its prompt.
    fn respond(&mut self, bytes: &[u8]) {
        if let Some(shell) = self.shell.as_mut() {
            let _ = shell.write_all(bytes);
            let _ = shell.flush();
        }
    }
}

impl Write for PaneWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.held {
            if self.pending.len() + buf.len() > MAX_HELD_BYTES {
                return Err(std::io::Error::other(
                    "too much input waiting for the shell",
                ));
            }
            self.pending.extend_from_slice(buf);
            return Ok(buf.len());
        }
        match self.shell.as_mut() {
            Some(shell) => shell.write(buf),
            None => Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "the pane's shell did not start",
            )),
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self.shell.as_mut() {
            Some(shell) if !self.held => shell.flush(),
            _ => Ok(()),
        }
    }
}

struct Pty {
    master: Box<dyn MasterPty + Send>,
    /// Always set while the pane lives: its drop hands it to `end_child`.
    child: Option<Box<dyn portable_pty::Child + Send + Sync>>,
}

impl Drop for Pty {
    fn drop(&mut self) {
        if let Some(child) = self.child.take() {
            end_child(child);
        }
    }
}

/// Windows ends a pane's shell with its pseudo-console. A Unix shell outlived
/// its pane: the reader thread keeps a copy of the master open, so no hangup
/// ever reached it, and each closed pane left a zsh and its reader behind on
/// the Mac (18/12/2026). Hung up then reaped off the caller's thread:
/// portable-pty's `kill` waits up to 200 ms before its SIGKILL. A shell
/// already reaped (`Shell::running`) gets no signal: its pid may be another
/// process's by now.
fn end_child(mut child: Box<dyn portable_pty::Child + Send + Sync>) {
    if !cfg!(unix) || matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    thread::spawn(move || {
        let _ = child.kill();
        let _ = child.wait();
    });
}

/// A pane's process. Most panes are chat panes whose shell only serves if the
/// tab turns back into a terminal, and an idle pwsh costs ~29 MB: a pane
/// spawned without a command stays dormant until something needs its shell
/// (`SessionMap::wake`).
enum Shell {
    Dormant,
    /// A thread is starting it.
    Starting,
    Live(Box<Pty>),
}

impl Shell {
    /// Dormant → starting: true for the one caller that starts it.
    fn claim(&mut self) -> bool {
        if matches!(self, Shell::Dormant) {
            *self = Shell::Starting;
            true
        } else {
            false
        }
    }

    /// Its start failed: dormant again, so the next input or display tries
    /// once more. A chat → terminal switch has already closed the chat when
    /// it wakes the shell: a start that could never be retried would leave
    /// the tab with neither.
    fn start_failed(&mut self) {
        if matches!(self, Shell::Starting) {
            *self = Shell::Dormant;
        }
    }

    /// A dormant or starting pane is alive: only its shell is not up yet.
    fn running(&mut self) -> bool {
        match self {
            Shell::Dormant | Shell::Starting => true,
            Shell::Live(pty) => pty
                .child
                .as_mut()
                .is_some_and(|child| matches!(child.try_wait(), Ok(None))),
        }
    }

    /// Without a pseudo-console, only the screen takes the size; a starting
    /// shell gets it once installed (`Wake::run`).
    fn resize(&self, rows: u16, cols: u16) -> Result<(), String> {
        match self {
            Shell::Live(pty) => pty
                .master
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| format!("resize: {e}")),
            _ => Ok(()),
        }
    }
}

/// What a pane's process runs.
enum Program {
    /// pwsh with Arkadia's prompt hooks (cwd reports, chat aliases); on the
    /// Mac, the user's zsh with the same hooks (`zsh_dotfiles`).
    Shell,
    /// One program, no shell around it (the hidden dictation's `claude`): it
    /// gets no prompt delay, and the pane's process ends with it.
    Exe { path: PathBuf, args: Vec<String> },
    /// A zsh on the Mac in its folder `dir`, through pc1's ssh (the project's
    /// « Sur le Mac » setting): input waits for its prompt like a shell's.
    Mac { dir: String },
}

/// The program of a pane's shell: pc1's pwsh, or the Mac's zsh for a pane
/// whose project is on the Mac. Arkadia running on the Mac itself always
/// starts its own shell: the ssh to the Mac is pc1's.
fn shell_program(mac_dir: Option<&str>) -> Program {
    match mac_dir {
        Some(dir) if cfg!(windows) => Program::Mac {
            dir: dir.to_string(),
        },
        _ => Program::Shell,
    }
}

/// Single-quotes `s` for a POSIX shell.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The ssh arguments that open a login zsh in the Mac folder `dir`. A leading
/// `~` stays outside the quotes so the Mac's shell expands it. No `BatchMode`:
/// the pane is interactive, ssh may ask. A keep-alive notices a Mac that went
/// away.
fn mac_ssh_args(dir: &str) -> Vec<String> {
    let dir = dir.trim();
    let folder = match dir {
        "~" => "~".to_string(),
        _ => match dir.strip_prefix("~/") {
            Some(rest) => format!("~/{}", sh_quote(rest)),
            None => sh_quote(dir),
        },
    };
    vec![
        "-t".into(),
        "-o".into(),
        "ServerAliveInterval=30".into(),
        "mac".into(),
        format!("cd {folder} && exec zsh -l"),
    ]
}

/// Windows' own OpenSSH when it is there (it drives a pseudo-console well,
/// and is the one whose `mac` host and key are set up), else whatever `ssh`
/// the PATH finds.
fn ssh_exe() -> PathBuf {
    std::env::var_os("SystemRoot")
        .map(|root| PathBuf::from(root).join(r"System32\OpenSSH\ssh.exe"))
        .filter(|p| p.is_file())
        .unwrap_or_else(|| PathBuf::from("ssh.exe"))
}

/// A Mac folder the frontend sent, if usable: not empty, no control character
/// (a newline would end the `cd` and start another command).
fn valid_mac_dir(dir: Option<String>) -> Option<String> {
    dir.map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty() && !d.chars().any(char::is_control))
}

/// The handles a pane's process threads share with its `Session`, cloned out
/// of the map so a start runs without its lock.
struct PaneIo {
    id: String,
    term: SharedTerm,
    writer: SharedWriter,
    scroll_offset: Arc<AtomicU32>,
    dirty: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    shown: Arc<AtomicBool>,
}

pub struct Session {
    shell: Shell,
    writer: SharedWriter,
    term: SharedTerm,
    scroll_offset: Arc<AtomicU32>,
    /// (kind, line hash) of the message the last `navigate_message` call
    /// landed on — the anchor that makes successive clicks progress.
    nav_target: Arc<Mutex<Option<(u8, u64)>>>,
    /// Monotonic generation for alt-screen wheel navigation. Each new
    /// `navigate_message`, and any manual scroll (wheel / `scroll_terminal`),
    /// bumps it; the running nav loop aborts as soon as its captured generation
    /// is stale — so a second button press or a wheel scroll cancels it.
    nav_gen: Arc<AtomicU64>,
    stop: Arc<AtomicBool>,
    /// Screen changed since the last frame sent (read by the flush thread).
    dirty: Arc<AtomicBool>,
    /// Some window shows this pane: full frame rate (see `pane_viewers`).
    shown: Arc<AtomicBool>,
    /// The Claude account the pane was launched on, None for the main one.
    account: Option<String>,
    /// Where its shell starts, if it wakes.
    cwd: String,
    /// Its project's folder on the Mac: its shell is the Mac's zsh over ssh.
    mac_dir: Option<String>,
    app: AppHandle,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

impl Session {
    fn io(&self, id: &str) -> PaneIo {
        PaneIo {
            id: id.to_string(),
            term: self.term.clone(),
            writer: self.writer.clone(),
            scroll_offset: self.scroll_offset.clone(),
            dirty: self.dirty.clone(),
            stop: self.stop.clone(),
            shown: self.shown.clone(),
        }
    }

    /// The start of this pane's shell if it is dormant, claimed under the
    /// map's lock so only one caller ever gets it.
    fn claim_wake(&mut self, id: &str) -> Option<Wake> {
        self.shell.claim().then(|| Wake {
            app: self.app.clone(),
            io: self.io(id),
            cwd: self.cwd.clone(),
            account: self.account.clone(),
            mac_dir: self.mac_dir.clone(),
        })
    }
}

/// A dormant pane's shell, claimed and about to start.
struct Wake {
    app: AppHandle,
    io: PaneIo,
    cwd: String,
    account: Option<String>,
    mac_dir: Option<String>,
}

impl Wake {
    /// On a thread of its own: the callers include main-thread commands
    /// (`send_input`, `set_shown_panes`), and creating a process is slow.
    fn spawn(self) {
        thread::spawn(move || self.run());
    }

    fn run(self) {
        let started = start_process(
            &self.app,
            &self.io,
            &self.cwd,
            self.account.as_deref(),
            &shell_program(self.mac_dir.as_deref()),
        );
        let map = self.app.state::<SessionMap>();
        let mut sessions = map.sessions.lock();
        let session = sessions
            .get_mut(&self.io.id)
            .filter(|s| matches!(s.shell, Shell::Starting));
        match (started, session) {
            (Ok((pty, opened)), Some(session)) => {
                // Resized while it started: the screen has the latest size.
                let (rows, cols) = session.term.lock().screen_size();
                if (rows, cols) != opened {
                    let _ = pty.master.resize(PtySize {
                        rows,
                        cols,
                        pixel_width: 0,
                        pixel_height: 0,
                    });
                }
                session.shell = Shell::Live(Box::new(pty));
            }
            // Closed while it started. Dropped without the map's lock, as in
            // `close_terminal`: closing the pseudo-console can wait on the child.
            (Ok((pty, _)), None) => {
                drop(sessions);
                drop(pty);
            }
            // Its held input stays held: the retry delivers it (`start_failed`).
            (Err(e), Some(session)) => {
                session.shell.start_failed();
                drop(sessions);
                self.io.term.lock().advance_bytes(
                    format!(
                        "\r\n[Arkadia] Le shell n'a pas démarré : {e}. Nouvel essai à la prochaine saisie.\r\n"
                    )
                    .as_bytes(),
                );
                emit_render(
                    &self.app,
                    &self.io.id,
                    &self.io.term,
                    &self.io.scroll_offset,
                );
            }
            (Err(_), None) => {}
        }
    }
}

#[derive(Default)]
pub struct SessionMap {
    sessions: Mutex<HashMap<String, Session>>,
}

impl SessionMap {
    /// The accounts that have a pane open (`accounts::MAIN_ID` for the main
    /// one), pane `except` aside: whose Chrome profile stays loaded
    /// (`chrome_view::keep_needed`).
    pub(crate) fn accounts(&self, except: Option<&str>) -> HashSet<String> {
        self.sessions
            .lock()
            .iter()
            .filter(|(id, _)| Some(id.as_str()) != except)
            .map(|(_, s)| s.account.clone().unwrap_or_else(|| crate::accounts::MAIN_ID.into()))
            .collect()
    }

    /// Whether this Arkadia runs the pane `id` (another instance may).
    pub fn has_session(&self, id: &str) -> bool {
        self.sessions.lock().contains_key(id)
    }

    /// Whether the pane `id` still has its shell, or a dormant one still to
    /// start. Not the reader's `stop`: under ConPTY the output only ends once
    /// the pane is dropped, never when its shell exits (measured with
    /// portable-pty 0.8.1).
    pub fn is_running(&self, id: &str) -> bool {
        self.sessions
            .lock()
            .get_mut(id)
            .is_some_and(|s| s.shell.running())
    }

    /// Starts the shell of the pane `id` if it is dormant: a phone now shows
    /// its screen. Input and display wake it on their own.
    pub fn wake(&self, id: &str) {
        let wake = self
            .sessions
            .lock()
            .get_mut(id)
            .and_then(|s| s.claim_wake(id));
        if let Some(wake) = wake {
            wake.spawn();
        }
    }

    /// Flags the panes on screen. One that just appeared is marked dirty, so
    /// the next tick sends it rather than up to half a second later. A
    /// dormant one shown starts its shell: a terminal view shows it.
    fn apply_shown(&self, shown: &HashSet<String>) {
        let mut wakes = Vec::new();
        for (id, session) in self.sessions.lock().iter_mut() {
            if !shown.contains(id) {
                session.shown.store(false, Ordering::Release);
                continue;
            }
            if !session.shown.swap(true, Ordering::AcqRel) {
                session.dirty.store(true, Ordering::Release);
            }
            wakes.extend(session.claim_wake(id));
        }
        for wake in wakes {
            wake.spawn();
        }
    }

    /// (live panes, panes on screen), for the watchdog's load line. Never
    /// waits: the watchdog must keep running whatever holds this lock, and a
    /// count is not worth blocking on.
    pub fn try_counts(&self) -> Option<(usize, usize)> {
        let sessions = self.sessions.try_lock()?;
        let shown = sessions
            .values()
            .filter(|s| s.shown.load(Ordering::Acquire))
            .count();
        Some((sessions.len(), shown))
    }
}

/// The panes the calling webview shows right now — the whole set each time.
#[tauri::command]
pub fn set_shown_panes(
    panes: Vec<String>,
    webview: tauri::Webview,
    viewers: State<'_, PaneViewers>,
    state: State<'_, SessionMap>,
) {
    let shown = viewers.set(webview.label(), panes.into_iter().collect());
    state.apply_shown(&shown);
}

/// A destroyed window shows nothing any more.
pub fn forget_window_panes(app: &AppHandle, label: &str) {
    let shown = app.state::<PaneViewers>().forget(label);
    app.state::<SessionMap>().apply_shown(&shown);
}

/// User-configured scrollback line cap (Settings → "Scrollback"), applied to
/// new PTYs at spawn and mirrored into live sessions by `set_scrollback_cap`.
pub struct ScrollbackConfig(AtomicUsize);

impl Default for ScrollbackConfig {
    fn default() -> Self {
        Self(AtomicUsize::new(DEFAULT_SCROLLBACK_CAP))
    }
}

#[derive(Serialize, Clone)]
pub struct ClosedPayload {
    pub session_id: String,
}

#[derive(Serialize, Clone)]
pub struct CwdPayload {
    pub session_id: String,
    pub cwd: String,
}

#[derive(Serialize, Clone)]
pub struct BellPayload {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct OpenChatRequest {
    account: String,
    continue_session: bool,
    resume: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct OpenChatPayload {
    pub session_id: String,
    pub account: String,
    #[serde(rename = "continue")]
    pub continue_session: bool,
    pub resume: Option<String>,
}

pub struct ParseOutput {
    pub cwds: Vec<String>,
    pub bell_count: u32,
    open_chats: Vec<OpenChatRequest>,
}

/// Streaming parser that detects OSC 7 (cwd reporting) sequences.
struct OscParser {
    state: OscState,
    buffer: Vec<u8>,
    paths: PathStyle,
}

/// How a pane's shell writes its folder: pwsh's `C:\…` on Windows, a POSIX
/// path elsewhere (the Mac's zsh). Both parse on every platform, for tests.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum PathStyle {
    Windows,
    Posix,
}

/// The style of this machine's panes.
const HOST_PATHS: PathStyle = if cfg!(windows) {
    PathStyle::Windows
} else {
    PathStyle::Posix
};

enum OscState {
    Normal,
    GotEsc,
    InOsc,
    GotEscInOsc,
}

impl OscParser {
    fn new(paths: PathStyle) -> Self {
        Self {
            state: OscState::Normal,
            buffer: Vec::new(),
            paths,
        }
    }

    fn feed(&mut self, bytes: &[u8]) -> ParseOutput {
        let mut output = ParseOutput {
            cwds: Vec::new(),
            bell_count: 0,
            open_chats: Vec::new(),
        };
        for &b in bytes {
            match self.state {
                OscState::Normal => {
                    if b == 0x1B {
                        self.state = OscState::GotEsc;
                    } else if b == 0x07 {
                        output.bell_count += 1;
                    }
                }
                OscState::GotEsc => {
                    if b == b']' {
                        self.state = OscState::InOsc;
                        self.buffer.clear();
                    } else {
                        self.state = OscState::Normal;
                    }
                }
                OscState::InOsc => {
                    if b == 0x07 {
                        if let Some(cwd) = parse_osc7(&self.buffer, self.paths) {
                            output.cwds.push(cwd);
                        } else if let Some(req) = parse_osc_open_chat(&self.buffer) {
                            output.open_chats.push(req);
                        }
                        self.state = OscState::Normal;
                    } else if b == 0x1B {
                        self.state = OscState::GotEscInOsc;
                    } else if self.buffer.len() < 4096 {
                        self.buffer.push(b);
                    }
                }
                OscState::GotEscInOsc => {
                    if b == b'\\' {
                        if let Some(cwd) = parse_osc7(&self.buffer, self.paths) {
                            output.cwds.push(cwd);
                        } else if let Some(req) = parse_osc_open_chat(&self.buffer) {
                            output.open_chats.push(req);
                        }
                        self.state = OscState::Normal;
                    } else {
                        if self.buffer.len() < 4094 {
                            self.buffer.push(0x1B);
                            self.buffer.push(b);
                        }
                        self.state = OscState::InOsc;
                    }
                }
            }
        }
        output
    }
}

/// The folder an OSC 7 (`7;file://host/path`) reports. pwsh's arrives as is
/// (`/C:\…`); a POSIX one is percent-encoded, as zsh's (`__arkadia_osc7`) and
/// most programs' are.
fn parse_osc7(buffer: &[u8], paths: PathStyle) -> Option<String> {
    let s = std::str::from_utf8(buffer).ok()?;
    let rest = s.strip_prefix("7;")?;
    let after_scheme = rest.strip_prefix("file://")?;
    let path = match after_scheme.find('/') {
        Some(idx) => &after_scheme[idx..],
        None => return None,
    };
    if paths == PathStyle::Posix {
        return percent_decode(path);
    }
    let mut p = path.to_string();
    if p.starts_with('/') && p.len() >= 3 {
        let bytes_p = p.as_bytes();
        if bytes_p[2] == b':' && bytes_p[1].is_ascii_alphabetic() {
            p = p[1..].to_string();
        }
    }
    Some(p.replace('/', "\\"))
}

/// `%XX` turned back into its byte; a `%` not followed by two hex digits
/// stays. None if the bytes are not UTF-8.
fn percent_decode(s: &str) -> Option<String> {
    fn hex(b: Option<&u8>) -> Option<u8> {
        (*b? as char).to_digit(16).map(|d| d as u8)
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if let (Some(hi), Some(lo)) = (hex(bytes.get(i + 1)), hex(bytes.get(i + 2))) {
                out.push(hi << 4 | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

fn is_session_uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

/// Parses `OSC 7777;open-chat;local[;continue|;resume=<uuid>]` emitted by
/// shell aliases (`qwen`, `qwenr`, `ccl`, `cclr`) to switch this terminal pane
/// into Arkadia's chat view on the local model. Any program can print these
/// bytes (`cat`, an ssh log): only what the aliases send passes, never a real
/// account nor `api` (REVIEW.md « Chat sur un pseudo-compte »).
fn parse_osc_open_chat(buffer: &[u8]) -> Option<OpenChatRequest> {
    let s = std::str::from_utf8(buffer).ok()?;
    let rest = s.strip_prefix("7777;open-chat;")?;
    let mut parts = rest.split(';');
    let account = parts.next()?.trim();
    if account != "local" {
        return None;
    }
    let mut continue_session = false;
    let mut resume = None;
    for part in parts {
        if part == "continue" {
            continue_session = true;
        } else if let Some(id) = part.strip_prefix("resume=") {
            if is_session_uuid(id) {
                resume = Some(id.to_string());
            } else {
                return None;
            }
        } else if !part.is_empty() {
            return None;
        }
    }
    Some(OpenChatRequest {
        account: account.to_string(),
        continue_session,
        resume,
    })
}

#[cfg_attr(not(windows), allow(dead_code))]
const PWSH_INIT_SCRIPT: &str = "\
$global:__arkadia_orig_prompt = $function:prompt
function global:prompt {
  $c = (Get-Location).Path
  $e = [char]27
  $b = [char]7
  [Console]::Out.Write(\"$e]7;file://localhost/$c$b\")
  [Console]::Out.Flush()
  & $global:__arkadia_orig_prompt
}
function global:__arkadia_open_chat {
  param([string]$Account, [string[]]$Extra)
  $e = [char]27
  $b = [char]7
  $c = (Get-Location).Path
  [Console]::Out.Write(\"$e]7;file://localhost/$c$b\")
  $suffix = ''
  for ($i = 0; $i -lt $Extra.Count; $i++) {
    $a = $Extra[$i]
    if ($a -eq '-c' -or $a -eq '--continue') { $suffix = ';continue' }
    elseif ($a -eq '--resume' -and ($i + 1) -lt $Extra.Count) { $suffix = \";resume=$($Extra[$i + 1])\"; $i++ }
  }
  [Console]::Out.Write(\"$e]7777;open-chat;$Account$suffix$b\")
  [Console]::Out.Flush()
}
function global:qwen { __arkadia_open_chat 'local' $args }
function global:qwenr { __arkadia_open_chat 'local' (@('--continue') + $args) }
function global:ccl { __arkadia_open_chat 'local' $args }
function global:cclr { __arkadia_open_chat 'local' (@('--continue') + $args) }
$initCwd = (Get-Location).Path
$initEsc = [char]27
$initBel = [char]7
[Console]::Out.Write(\"$initEsc]7;file://localhost/$initCwd$initBel\")
[Console]::Out.Flush()
";

/// Arkadia's zsh startup files for a pane on the Mac, read through `ZDOTDIR`
/// (as VS Code's and WezTerm's shell integrations do). Each first reads the
/// user's own file of the same name from their real folder, so their config
/// (`ccd`, PATH…) loads as in any terminal; `.zshrc` then adds what
/// `PWSH_INIT_SCRIPT` gives pwsh, and the last file hands `ZDOTDIR` back.
#[cfg_attr(windows, allow(dead_code))]
fn zsh_dotfiles() -> [(&'static str, String); 4] {
    let rc = format!(
        "{ZSH_HEADER}{ZSH_HISTFILE}{}{ZSH_HOOKS}if [[ ! -o login ]]; then\n{ZSH_RESTORE}fi\n",
        zsh_source_user(".zshrc")
    );
    [
        (".zshenv", format!("{ZSH_HEADER}{}", zsh_source_user(".zshenv"))),
        (".zprofile", format!("{ZSH_HEADER}{}", zsh_source_user(".zprofile"))),
        (".zshrc", rc),
        (".zlogin", format!("{ZSH_HEADER}{}{ZSH_RESTORE}", zsh_source_user(".zlogin"))),
    ]
}

#[cfg_attr(windows, allow(dead_code))]
const ZSH_HEADER: &str = "# Written by Arkadia for its terminal panes, rewritten at each start.\n";

/// The user's own startup file `name`, read with `ZDOTDIR` as they have it
/// (`ARKADIA_USER_ZDOTDIR`, empty or absent: none at all, not `$HOME`, so a
/// `${ZDOTDIR:-…}` of theirs works), then `ZDOTDIR` on Arkadia's again for
/// its next file. A user file that moves `ZDOTDIR` moves where their later
/// files are read from, as without Arkadia.
#[cfg_attr(windows, allow(dead_code))]
fn zsh_source_user(name: &str) -> String {
    format!(
        r#"__arkadia_zdotdir="$ZDOTDIR"
if [[ -n "$ARKADIA_USER_ZDOTDIR" ]]; then
  ZDOTDIR="$ARKADIA_USER_ZDOTDIR"
else
  unset ZDOTDIR
fi
if [[ "${{ZDOTDIR:-$HOME}}" != "$__arkadia_zdotdir" && -f "${{ZDOTDIR:-$HOME}}/{name}" ]]; then
  source "${{ZDOTDIR:-$HOME}}/{name}"
fi
ARKADIA_USER_ZDOTDIR="$ZDOTDIR"
ZDOTDIR="$__arkadia_zdotdir"
"#
    )
}

/// macOS's /etc/zshrc, read just before `.zshrc`, puts the history in
/// `${ZDOTDIR:-$HOME}`: Arkadia's folder at that point.
#[cfg_attr(windows, allow(dead_code))]
const ZSH_HISTFILE: &str = r#"if [[ "$HISTFILE" == "$ZDOTDIR/.zsh_history" ]]; then
  HISTFILE="${ARKADIA_USER_ZDOTDIR:-$HOME}/.zsh_history"
fi
"#;

/// The shell's `ZDOTDIR` as the user had it, once every startup file is read.
#[cfg_attr(windows, allow(dead_code))]
const ZSH_RESTORE: &str = r#"if [[ -n "$ARKADIA_USER_ZDOTDIR" ]]; then
  export ZDOTDIR="$ARKADIA_USER_ZDOTDIR"
else
  unset ZDOTDIR
fi
unset ARKADIA_USER_ZDOTDIR __arkadia_zdotdir
"#;

/// `PWSH_INIT_SCRIPT` for zsh, after the user's `.zshrc`: the folder (OSC 7,
/// percent-encoded byte by byte like macOS's Terminal does) before each
/// prompt, the first one included, and the commands that turn the pane into a chat on
/// the local model, over any alias of the same name.
#[cfg_attr(windows, allow(dead_code))]
const ZSH_HOOKS: &str = r#"__arkadia_osc7() {
  emulate -L zsh
  local url_path='' i ch hexch LC_CTYPE=C LC_COLLATE=C LC_ALL= LANG=
  for ((i = 1; i <= ${#PWD}; ++i)); do
    ch="$PWD[i]"
    if [[ "$ch" =~ [/._~A-Za-z0-9-] ]]; then
      url_path+="$ch"
    else
      printf -v hexch '%02X' "'$ch"
      url_path+="%$hexch"
    fi
  done
  printf '\e]7;file://localhost%s\a' "$url_path"
}
__arkadia_open_chat() {
  emulate -L zsh
  local account="$1" suffix='' a
  shift
  __arkadia_osc7
  while (( $# )); do
    a="$1"
    shift
    if [[ "$a" == -c || "$a" == --continue ]]; then
      suffix=';continue'
    elif [[ "$a" == --resume && $# -gt 0 ]]; then
      suffix=";resume=$1"
      shift
    fi
  done
  printf '\e]7777;open-chat;%s%s\a' "$account" "$suffix"
}
unalias qwen qwenr ccl cclr 2>/dev/null
function qwen { __arkadia_open_chat local "$@"; }
function qwenr { __arkadia_open_chat local --continue "$@"; }
function ccl { __arkadia_open_chat local "$@"; }
function cclr { __arkadia_open_chat local --continue "$@"; }
autoload -Uz add-zsh-hook
add-zsh-hook precmd __arkadia_osc7
"#;

/// Writes `zsh_dotfiles` into `dir`, each only if it differs, through a
/// temporary file renamed over it: a pane starting meanwhile reads the old
/// file or the new one, never half of one.
#[cfg_attr(windows, allow(dead_code))]
fn write_zsh_dotfiles(dir: &Path) -> std::io::Result<()> {
    static TMP_SEQ: AtomicUsize = AtomicUsize::new(0);
    std::fs::create_dir_all(dir)?;
    for (name, text) in zsh_dotfiles() {
        let path = dir.join(name);
        if std::fs::read_to_string(&path).is_ok_and(|old| old == text) {
            continue;
        }
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = dir.join(format!("{name}.{}-{seq}.tmp", std::process::id()));
        if let Err(e) = std::fs::write(&tmp, &text).and_then(|()| std::fs::rename(&tmp, &path)) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
    }
    Ok(())
}

/// The folder of `zsh_dotfiles`, written for this start. Named after their
/// text: two Arkadia running at once (the daily one, a `tauri dev`, the Lab)
/// never rewrite each other's files under a starting zsh. None if it could
/// not be written: the pane's zsh then starts without Arkadia's hooks.
#[cfg(not(windows))]
fn zsh_integration_dir() -> Option<PathBuf> {
    let dir = dirs::data_local_dir()?
        .join("Arkadia")
        .join(zsh_dir_name(&zsh_dotfiles()));
    match write_zsh_dotfiles(&dir) {
        Ok(()) => Some(dir),
        Err(e) => {
            crate::popup::log_line(&format!("zsh integration not written: {e}"));
            None
        }
    }
}

/// `zsh-<hash of the files' text>`.
#[cfg_attr(windows, allow(dead_code))]
fn zsh_dir_name(files: &[(&str, String)]) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    files.hash(&mut hasher);
    format!("zsh-{:016x}", hasher.finish())
}

/// The user's zsh (`$SHELL` when it is one), else macOS's.
#[cfg(not(windows))]
fn zsh_path() -> PathBuf {
    std::env::var_os("SHELL")
        .map(PathBuf::from)
        .filter(|p| p.file_name().is_some_and(|n| n == "zsh") && p.is_file())
        .unwrap_or_else(|| PathBuf::from("/bin/zsh"))
}

/// A pane's interactive login zsh in `cwd`, with Arkadia's hooks
/// (`zsh_dotfiles`).
#[cfg(not(windows))]
fn zsh_command(cwd: &str) -> CommandBuilder {
    let mut cmd = CommandBuilder::new(zsh_path());
    cmd.arg("-l");
    cmd.arg("-i");
    // zsh keeps the folder's name as given (through a symlink) only if PWD
    // names it, as `reported_cwd` announced it; Arkadia's own PWD is wherever
    // it was started from.
    cmd.env("PWD", cwd);
    if let Some(dir) = zsh_integration_dir() {
        // A ZDOTDIR of the user's own is where their files are.
        match std::env::var_os("ZDOTDIR").filter(|d| !d.is_empty() && Path::new(d) != dir) {
            Some(user) => cmd.env("ARKADIA_USER_ZDOTDIR", user),
            None => cmd.env_remove("ARKADIA_USER_ZDOTDIR"),
        }
        cmd.env("ZDOTDIR", dir);
    }
    cmd
}

/// Locate a real WezTerm install so the `WEZTERM_*` env vars handed to the PTY
/// stay valid on any machine. Claude Code's status line (and many TUIs) gate
/// Nerd Font / Powerline glyphs on the WezTerm identity; Arkadia's renderer
/// embeds Symbols Nerd Font, so claiming the capability is accurate. Resolution
/// order: the `ARKADIA_WEZTERM_DIR` override, then `wezterm-gui.exe` on `PATH`,
/// then the conventional `%USERPROFILE%\Documents\Wezterm` location. Returns
/// `None` when no install is found — callers then ship only the
/// machine-independent identity vars and skip the path-based ones (pointing them
/// at a nonexistent path is worse than leaving them unset).
fn resolve_wezterm_dir() -> Option<PathBuf> {
    fn has_exe(dir: &Path) -> bool {
        dir.join("wezterm-gui.exe").exists()
    }

    if let Some(dir) = std::env::var_os("ARKADIA_WEZTERM_DIR") {
        let dir = PathBuf::from(dir);
        if has_exe(&dir) {
            return Some(dir);
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            if has_exe(&dir) {
                return Some(dir);
            }
        }
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        let dir = PathBuf::from(profile).join("Documents").join("Wezterm");
        if has_exe(&dir) {
            return Some(dir);
        }
    }
    None
}

/// The folder a dormant pane reports, as its pwsh would: the init script's
/// OSC 7 carries `(Get-Location).Path`, read back by `parse_osc7`, and pwsh
/// drops a trailing separator but a drive root's. zsh's `$PWD` (the Mac) has
/// none either, but `/`'s.
fn reported_cwd(cwd: &str, paths: PathStyle) -> String {
    if paths == PathStyle::Posix {
        let trimmed = cwd.trim_end_matches('/');
        return match trimmed {
            "" if cwd.is_empty() => String::new(),
            "" => "/".to_string(),
            _ => trimmed.to_string(),
        };
    }
    let osc = format!("7;file://localhost/{cwd}");
    let path = parse_osc7(osc.as_bytes(), paths).unwrap_or_else(|| cwd.replace('/', "\\"));
    let trimmed = path.trim_end_matches('\\');
    if trimmed.len() == 2 && trimmed.ends_with(':') {
        format!("{trimmed}\\")
    } else if trimmed.is_empty() {
        path
    } else {
        trimmed.to_string()
    }
}

// Tauri commands take each managed state as its own parameter; grouping them
// into a struct would only obscure the injection.
// Off the main thread: starting a shell creates a process and a pseudo-console,
// and the main thread also serves every window's events.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn spawn_terminal(
    cwd: String,
    cols: u16,
    rows: u16,
    state: State<'_, SessionMap>,
    scrollback: State<'_, ScrollbackConfig>,
    app: AppHandle,
    init_command: Option<String>,
    account_id: Option<String>,
    mac_dir: Option<String>,
) -> Result<String, String> {
    // Without a command the pane is most likely a chat's: its shell waits
    // until something needs it (`SessionMap::wake`).
    let mac_dir = valid_mac_dir(mac_dir);
    let start = init_command.map(|cmd| (shell_program(mac_dir.as_deref()), Some(cmd)));
    open_pane(
        &app,
        &state,
        &scrollback,
        cwd,
        cols,
        rows,
        account_id,
        mac_dir,
        start,
    )
}

/// A pane running `path` with `args` instead of a shell, on the main account
/// (the hidden dictation's `claude`, see `voice`).
#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_program(
    cwd: String,
    cols: u16,
    rows: u16,
    path: PathBuf,
    args: Vec<String>,
    state: State<'_, SessionMap>,
    scrollback: State<'_, ScrollbackConfig>,
    app: AppHandle,
) -> Result<String, String> {
    let start = Some((Program::Exe { path, args }, None));
    open_pane(&app, &state, &scrollback, cwd, cols, rows, None, None, start)
}

/// Registers a pane. `start` = its process now, with the input it is handed
/// once ready; None = a dormant shell, started on first need.
#[allow(clippy::too_many_arguments)]
fn open_pane(
    app: &AppHandle,
    state: &SessionMap,
    scrollback: &ScrollbackConfig,
    cwd: String,
    cols: u16,
    rows: u16,
    account_id: Option<String>,
    mac_dir: Option<String>,
    start: Option<(Program, Option<String>)>,
) -> Result<String, String> {
    // Same defensive clamp as resize_terminal: never hand a bogus frontend
    // dimension to openpty.
    let cols = cols.clamp(1, MAX_TERM_DIM);
    let rows = rows.clamp(1, MAX_TERM_DIM);
    let session_id = Uuid::new_v4().to_string();

    let term: SharedTerm = Arc::new(Mutex::new({
        let mut t = TerminalState::new(rows, cols);
        t.set_scrollback_cap(scrollback.0.load(Ordering::Acquire));
        t
    }));
    let mut session = Session {
        shell: Shell::Dormant,
        writer: Arc::new(Mutex::new(PaneWriter::new())),
        term,
        scroll_offset: Arc::new(AtomicU32::new(0)),
        nav_target: Arc::new(Mutex::new(None)),
        nav_gen: Arc::new(AtomicU64::new(0)),
        stop: Arc::new(AtomicBool::new(false)),
        dirty: Arc::new(AtomicBool::new(false)),
        shown: Arc::new(AtomicBool::new(false)),
        account: account_id,
        cwd,
        mac_dir,
        app: app.clone(),
    };
    let io = session.io(&session_id);
    let dormant = start.is_none();
    if let Some((program, init_command)) = start {
        if let Some(cmd) = init_command {
            // Held until the prompt is up (`PROMPT_DELAY`).
            let _ = session
                .writer
                .lock()
                .write_all(format!("{cmd}\r").as_bytes());
        }
        let (pty, _) = start_process(app, &io, &session.cwd, session.account.as_deref(), &program)?;
        session.shell = Shell::Live(Box::new(pty));
    }
    // What its shell's start did at once (`pane_command`), dormant or not:
    // the chat this pane mostly holds runs on its account in its folder, and
    // a secondary account asks before each memory write without the pin.
    if dormant && crate::accounts::prepare_launch(session.account.as_deref()).is_some() {
        crate::accounts::pin_memory_dir(Path::new(&session.cwd));
    }
    let reported = dormant.then(|| reported_cwd(&session.cwd, HOST_PATHS));
    state.sessions.lock().insert(session_id.clone(), session);

    // Guarantee a snapshot reaches the frontend even if the very first emit
    // from the flush thread fires before React has inserted the pane into its
    // state (race between `setTabs` and the first `terminal-render` event).
    // 200ms is enough to capture pwsh's banner/prompt. A dormant pane reports
    // its folder then, as its shell's first prompt would have.
    let kick_app = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(200));
        emit_render(&kick_app, &io.id, &io.term, &io.scroll_offset);
        if let Some(cwd) = reported {
            // Under the map's lock: a pane closed meanwhile has had its
            // registry entry forgotten (`close_terminal`), and must not get
            // it back. The registry's lock takes no other lock.
            let sessions = kick_app.state::<SessionMap>();
            let sessions = sessions.sessions.lock();
            if !sessions.contains_key(&io.id) {
                return;
            }
            if let Ok(uuid) = Uuid::parse_str(&io.id) {
                kick_app
                    .state::<Arc<AgentRegistry>>()
                    .observe_pane_cwd(uuid, cwd.clone());
            }
            drop(sessions);
            let _ = kick_app.emit(
                "terminal-cwd",
                CwdPayload {
                    session_id: io.id.clone(),
                    cwd,
                },
            );
        }
    });

    Ok(session_id)
}

/// The command a pane's pseudo-console runs, with what every pane's programs
/// get from Arkadia.
fn pane_command(
    program: &Program,
    cwd: &str,
    session_id: &str,
    account_id: Option<&str>,
) -> CommandBuilder {
    let mut cmd = match program {
        #[cfg(not(windows))]
        Program::Shell => zsh_command(cwd),
        #[cfg(windows)]
        Program::Shell => {
            let mut cmd = CommandBuilder::new("pwsh.exe");
            cmd.arg("-NoLogo");
            cmd.arg("-WorkingDirectory");
            cmd.arg(cwd);
            cmd.arg("-NoExit");
            cmd.arg("-Command");
            cmd.arg(PWSH_INIT_SCRIPT);
            cmd
        }
        Program::Exe { path, args } => {
            let mut cmd = CommandBuilder::new(path);
            cmd.args(args);
            // No shell in between: Claude Code started by Arkadia itself never
            // pays with the credits' key (REVIEW.md « Clé des crédits API »).
            cmd.env_remove(crate::credits::KEY_VAR);
            cmd
        }
        Program::Mac { dir } => {
            let mut cmd = CommandBuilder::new(ssh_exe());
            cmd.args(mac_ssh_args(dir));
            // The credits' key stays on pc1, as for any program Arkadia starts.
            cmd.env_remove(crate::credits::KEY_VAR);
            cmd
        }
    };
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    // Stamp the pane UUID into the PTY env so descendants (the shell → Claude
    // Code → its hooks) can report exactly which pane they belong to. The
    // notification hook echoes this back, letting the popup target the right
    // conversation even when several Claude tabs share one project folder.
    cmd.env("ARKADIA_PANE_ID", session_id);
    // Links the pane's programs open go through Arkadia: a claude.ai artifact
    // lands in this tab's panel, anything else in the browser (`artifact_inbox`).
    // Arkadia Lab has no inbox: its links open in the browser, and its panes
    // carry the marker that keeps their hooks off the daily notifications.
    // What the other instance left in the environment is already gone
    // (`lab::forget_foreign_vars`).
    if crate::lab::LAB {
        cmd.env(crate::lab::PANE_MARKER, "1");
    } else if let Some(browser) = crate::artifact_inbox::browser_command() {
        cmd.env("BROWSER", browser);
    }
    // The pane's Claude account: a secondary one is its own config dir; the
    // main one must run WITHOUT the variable (see `accounts`).
    match crate::accounts::prepare_launch(account_id) {
        Some(dir) => {
            // Without it, each memory write of this account asks first.
            crate::accounts::pin_memory_dir(Path::new(cwd));
            cmd.env("CLAUDE_CONFIG_DIR", dir)
        }
        None => cmd.env_remove("CLAUDE_CONFIG_DIR"),
    }
    // Identify ourselves as WezTerm-compatible: many TUIs (incl. Claude Code's
    // status line) gate Nerd Font / Powerline glyphs on these env vars. These
    // three are machine-independent and are the actual glyph-gating signal.
    cmd.env("TERM_PROGRAM", "WezTerm");
    cmd.env("TERM_PROGRAM_VERSION", "20260117-154428-05343b38");
    cmd.env("WEZTERM_PANE", "0");
    // Point the path-based WEZTERM_* vars at a real install when one exists, so
    // they stay valid on any machine instead of a hardcoded profile path. When
    // none is found we ship only the identity vars above. The live-mux socket
    // var (`WEZTERM_UNIX_SOCKET`) is intentionally never set: there is no
    // running WezTerm mux to connect to, so a stale path only misleads callers.
    if let Some(dir) = resolve_wezterm_dir() {
        cmd.env("WEZTERM_EXECUTABLE", dir.join("wezterm-gui.exe"));
        cmd.env("WEZTERM_EXECUTABLE_DIR", &dir);
        cmd.env("WEZTERM_CONFIG_DIR", &dir);
        let cfg = dir.join("wezterm.lua");
        if cfg.exists() {
            cmd.env("WEZTERM_CONFIG_FILE", cfg);
        }
    }
    cmd.env("WSLENV", "TERM:COLORTERM:TERM_PROGRAM:TERM_PROGRAM_VERSION");
    cmd
}

/// Starts a pane's process at its screen's size, with its reader and flush
/// threads, and hands it the held input once ready. Returns the process and
/// the size it was opened at.
fn start_process(
    app: &AppHandle,
    io: &PaneIo,
    cwd: &str,
    account_id: Option<&str>,
    program: &Program,
) -> Result<(Pty, (u16, u16)), String> {
    let (rows, cols) = io.term.lock().screen_size();
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("openpty: {e}"))?;

    let cmd = pane_command(program, cwd, &io.id, account_id);
    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("spawn: {e}"))?;
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("clone reader: {e}"))?;
    let shell_writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("take writer: {e}"))?;
    io.writer.lock().attach(shell_writer);

    let reader_term = io.term.clone();
    let reader_writer = io.writer.clone();
    let reader_dirty = io.dirty.clone();
    let reader_stop = io.stop.clone();
    let reader_scroll = io.scroll_offset.clone();
    let reader_session_id = io.id.clone();
    let reader_app = app.clone();
    let reader_registry: Arc<AgentRegistry> = app.state::<Arc<AgentRegistry>>().inner().clone();
    let reader_pane_uuid = Uuid::parse_str(&io.id).unwrap_or_else(|_| Uuid::nil());
    // Optional PTY byte dump for debugging Nerd Font / Powerline rendering.
    // Set ARKADIA_PTY_DUMP=<path> to enable. Each chunk is appended verbatim.
    let dump_path = std::env::var("ARKADIA_PTY_DUMP").ok();
    // The Mac's zsh may report its folder (OSC 7) in a form that is no pc1
    // path: a pane on the Mac keeps the folder it was opened with.
    let on_mac = matches!(program, Program::Mac { .. });
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut osc_parser = OscParser::new(HOST_PATHS);
        let mut dump_file = dump_path.as_ref().and_then(|p| {
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(p)
                .ok()
        });
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let chunk = &buf[..n];
                    if let Some(f) = dump_file.as_mut() {
                        let _ = f.write_all(chunk);
                    }
                    handle_terminal_queries(chunk, &reader_term, &reader_writer);
                    reader_term.lock().advance_bytes(chunk);
                    let parsed = osc_parser.feed(chunk);
                    for cwd in parsed.cwds.into_iter().filter(|_| !on_mac) {
                        reader_registry.observe_pane_cwd(reader_pane_uuid, cwd.clone());
                        let _ = reader_app.emit(
                            "terminal-cwd",
                            CwdPayload {
                                session_id: reader_session_id.clone(),
                                cwd,
                            },
                        );
                    }
                    if parsed.bell_count > 0 {
                        let _ = reader_app.emit(
                            "terminal-bell",
                            BellPayload {
                                session_id: reader_session_id.clone(),
                            },
                        );
                    }
                    for req in parsed.open_chats {
                        let _ = reader_app.emit(
                            "terminal-open-chat",
                            OpenChatPayload {
                                session_id: reader_session_id.clone(),
                                account: req.account,
                                continue_session: req.continue_session,
                                resume: req.resume,
                            },
                        );
                    }
                    reader_dirty.store(true, Ordering::Release);
                }
                Err(_) => break,
            }
        }
        reader_stop.store(true, Ordering::Release);
        emit_render(
            &reader_app,
            &reader_session_id,
            &reader_term,
            &reader_scroll,
        );
        let _ = reader_app.emit(
            "terminal-closed",
            ClosedPayload {
                session_id: reader_session_id,
            },
        );
    });

    let flush_term = io.term.clone();
    let flush_dirty = io.dirty.clone();
    let flush_stop = io.stop.clone();
    let flush_scroll = io.scroll_offset.clone();
    let flush_session_id = io.id.clone();
    let flush_app = app.clone();
    let flush_shown = io.shown.clone();
    // Grabbed once here rather than looked up on every 16 ms tick.
    let flush_held = app.state::<crate::uiwatch::UiHealth>().frames_held_flag();
    let flush_hub = app
        .try_state::<Arc<crate::remote::RemoteHub>>()
        .map(|hub| hub.inner().clone());
    thread::spawn(move || {
        let mut last_sent = Instant::now();
        while !flush_stop.load(Ordering::Acquire) {
            thread::sleep(FRAME_INTERVAL);
            // A wedged webview never drains its event queue, so emitting into
            // it only grows the backlog — measured at +7 MB/s in the renderer
            // until the app was killed. `dirty` is deliberately left set: the
            // first frame after recovery then carries the whole screen.
            if flush_held.load(Ordering::Acquire) || !flush_dirty.load(Ordering::Acquire) {
                continue;
            }
            // Hidden panes keep their changes pending until their slower pace
            // comes round; a phone watching the pane counts as showing it.
            let due = frame_due(flush_shown.load(Ordering::Acquire), last_sent.elapsed())
                || flush_hub
                    .as_ref()
                    .is_some_and(|hub| hub.is_watching(&flush_session_id));
            if due && flush_dirty.swap(false, Ordering::AcqRel) {
                emit_render(&flush_app, &flush_session_id, &flush_term, &flush_scroll);
                last_sent = Instant::now();
            }
        }
    });

    match program {
        // Input written so far (the init command, keys typed to a dormant
        // pane) reaches pwsh (or the Mac's zsh) once its prompt is up.
        Program::Shell | Program::Mac { .. } => {
            let writer = io.writer.clone();
            thread::spawn(move || {
                thread::sleep(PROMPT_DELAY);
                let _ = writer.lock().release();
            });
        }
        Program::Exe { .. } => {
            let _ = io.writer.lock().release();
        }
    }

    Ok((
        Pty {
            master: pair.master,
            child: Some(child),
        },
        (rows, cols),
    ))
}

fn handle_terminal_queries(bytes: &[u8], term: &Mutex<TerminalState>, writer: &SharedWriter) {
    let response = term.lock().query_replies(bytes);
    if !response.is_empty() {
        writer.lock().respond(&response);
    }
}

fn emit_render(
    app: &AppHandle,
    session_id: &str,
    term: &Mutex<TerminalState>,
    scroll_offset: &AtomicU32,
) {
    let mut term = term.lock();
    let payload = render_payload(session_id, &mut term, scroll_offset);
    if let Some(hub) = app.try_state::<Arc<crate::remote::RemoteHub>>() {
        hub.publish_frame(&payload);
    }
    FRAMES_EMITTED.fetch_add(1, Ordering::Relaxed);
    let _ = app.emit("terminal-render", payload);
}

/// The desktop's own writes: Alexis typing on the PC hands a pane the phone
/// was driving back to the PC (no more phone notifications for it). An
/// `automatic` write (Arkadia resuming Claude after a usage limit) is not him.
#[tauri::command]
pub fn send_input(
    session_id: String,
    bytes: Vec<u8>,
    automatic: Option<bool>,
    state: State<'_, SessionMap>,
) -> Result<(), String> {
    if automatic != Some(true) {
        crate::remote::phone::FOLLOW.desktop_input(&session_id, std::time::Instant::now());
    }
    write_input(session_id, bytes, state)
}

/// Writes to a pane's PTY, from the desktop or the phone.
pub fn write_input(
    session_id: String,
    bytes: Vec<u8>,
    state: State<'_, SessionMap>,
) -> Result<(), String> {
    if bytes.len() > MAX_INPUT_BYTES {
        return Err(format!(
            "input too large: {} bytes (max {})",
            bytes.len(),
            MAX_INPUT_BYTES
        ));
    }
    // The map's lock is released before writing: a PTY that stops reading its
    // input would otherwise hold every other command (and the watchdog's pane
    // count) behind this write.
    let (writer, wake) = {
        let mut sessions = state.sessions.lock();
        let session = sessions
            .get_mut(&session_id)
            .ok_or_else(|| format!("unknown session {session_id}"))?;
        // Auto-scroll back to live (bottom) on input.
        session.scroll_offset.store(0, Ordering::Release);
        // Input for a dormant pane starts its shell; it waits in the writer
        // until the prompt is up, in order with any that follows.
        (session.writer.clone(), session.claim_wake(&session_id))
    };
    let written = {
        let mut w = writer.lock();
        w.write_all(&bytes)
            .map_err(|e| format!("write: {e}"))
            .and_then(|()| w.flush().map_err(|e| format!("flush: {e}")))
    };
    if let Some(wake) = wake {
        wake.spawn();
    }
    written
}

/// Set the scrollback line cap from the frontend Settings: remember it for
/// future PTYs and apply it (with immediate eviction) to every live session.
#[tauri::command]
pub fn set_scrollback_cap(
    lines: u32,
    config: State<'_, ScrollbackConfig>,
    state: State<'_, SessionMap>,
) {
    let cap = (lines as usize).clamp(SCROLLBACK_CAP_MIN, SCROLLBACK_CAP_MAX);
    config.0.store(cap, Ordering::Release);
    let sessions = state.sessions.lock();
    for session in sessions.values() {
        session.term.lock().set_scrollback_cap(cap);
    }
}

#[tauri::command]
pub fn resize_terminal(
    session_id: String,
    cols: u16,
    rows: u16,
    state: State<'_, SessionMap>,
    app: AppHandle,
) -> Result<(), String> {
    let cols = cols.clamp(1, MAX_TERM_DIM);
    let rows = rows.clamp(1, MAX_TERM_DIM);
    let sessions = state.sessions.lock();
    let session = sessions
        .get(&session_id)
        .ok_or_else(|| format!("unknown session {session_id}"))?;
    session.shell.resize(rows, cols)?;
    session.term.lock().set_size(rows, cols);
    // Force a fresh snapshot so the frontend can render the resized grid even
    // if the inferior is idle and won't write anything in response to SIGWINCH.
    emit_render(&app, &session_id, &session.term, &session.scroll_offset);
    Ok(())
}

#[tauri::command]
pub fn request_render(
    session_id: String,
    state: State<'_, SessionMap>,
    app: AppHandle,
) -> Result<(), String> {
    let sessions = state.sessions.lock();
    let session = sessions
        .get(&session_id)
        .ok_or_else(|| format!("unknown session {session_id}"))?;
    emit_render(&app, &session_id, &session.term, &session.scroll_offset);
    Ok(())
}

/// Session ids of every PTY still alive in this process. The webview can be
/// reloaded without the Rust side restarting (crash recovery), and pane ids are
/// stable across that reload — so the frontend re-attaches to these terminals,
/// scrollback included, instead of spawning fresh ones and orphaning them.
#[tauri::command]
pub fn list_live_panes(state: State<'_, SessionMap>) -> Vec<String> {
    state.sessions.lock().keys().cloned().collect()
}

#[tauri::command]
pub fn close_terminal(
    session_id: String,
    state: State<'_, SessionMap>,
    registry: State<'_, Arc<AgentRegistry>>,
    conv_cache: State<'_, crate::conversation::ConvCacheMap>,
    chats: State<'_, crate::chat::ChatServers>,
) -> Result<(), String> {
    // A chat pane's conversation ends with its pane (see `chat`).
    chats.close_chat(&session_id);
    // Dropped once the map's lock is released: closing the pseudo-console can
    // wait on the child, and every other command needs that lock.
    let closed = state.sessions.lock().remove(&session_id);
    drop(closed);
    if let Ok(uuid) = Uuid::parse_str(&session_id) {
        registry.forget_pane(uuid);
    }
    crate::conversation::evict_conversation_cache(&conv_cache, &session_id);
    crate::messages_only::forget(&session_id);
    Ok(())
}

#[tauri::command]
pub fn search_terminal(
    session_id: String,
    query: String,
    state: State<'_, SessionMap>,
) -> Result<Vec<SearchHit>, String> {
    let sessions = state.sessions.lock();
    let session = sessions
        .get(&session_id)
        .ok_or_else(|| format!("unknown session {session_id}"))?;
    let hits = session.term.lock().search(&query);
    Ok(hits)
}

/// Navigates the conversation to the previous/next message of `kind`
/// (1 = user `❯`, 2 = Claude white `●`). `dir` < 0 = older (up), else newer.
/// Returns false when there is no further message in that direction.
///
/// Two strategies:
/// - Main screen: the transcript lives in Arkadia's scrollback — jump by
///   setting the scroll offset directly (same math as search hits).
/// - Alt screen (Claude Code's TUI): Arkadia has no scrollback there; the
///   app owns scrolling and subscribes to mouse tracking. We send SGR wheel
///   events to the PTY and watch the redrawn grid until the target marker
///   line reaches the vertical center.
#[tauri::command]
pub fn navigate_message(
    app: AppHandle,
    session_id: String,
    kind: u8,
    dir: i32,
    state: State<'_, SessionMap>,
) -> Result<bool, String> {
    // Clone the handles out so the sessions-map lock is not held while the
    // alt-screen loop sleeps (other commands keep working during navigation).
    let (term, writer, scroll_offset, nav_target, nav_gen) = {
        let sessions = state.sessions.lock();
        let s = sessions
            .get(&session_id)
            .ok_or_else(|| format!("unknown session {session_id}"))?;
        (
            s.term.clone(),
            s.writer.clone(),
            s.scroll_offset.clone(),
            s.nav_target.clone(),
            s.nav_gen.clone(),
        )
    };
    let dir: i32 = if dir < 0 { -1 } else { 1 };

    let (on_alt, mouse_proto, encoding, rows) = {
        let t = term.lock();
        (
            t.is_on_alt_screen(),
            t.mouse_protocol(),
            t.mouse_encoding(),
            t.screen_size().0,
        )
    };
    let center = (rows / 2) as i32;

    if !on_alt {
        let target: Option<i64> = {
            let t = term.lock();
            let sb = t.scrollback_len() as i64;
            let offset = t.clamp_scroll(scroll_offset.load(Ordering::Acquire)) as i64;
            let cur_center = sb - offset + center as i64;
            let rows_of_kind: Vec<i64> = t
                .message_markers()
                .into_iter()
                .filter(|m| m.kind == kind)
                .map(|m| m.total_row as i64)
                .collect();
            let tgt = if dir < 0 {
                rows_of_kind.into_iter().rev().find(|&r| r < cur_center)
            } else {
                rows_of_kind.into_iter().find(|&r| r > cur_center)
            };
            tgt.map(|t_row| (sb - t_row + center as i64).clamp(0, sb))
        };
        let Some(desired) = target else {
            return Ok(false);
        };
        scroll_offset.store(desired as u32, Ordering::Release);
        emit_render(&app, &session_id, &term, &scroll_offset);
        return Ok(true);
    }

    // Alt screen: without mouse tracking we have no way to scroll the app.
    if mouse_proto == MouseProtocol::None {
        return Ok(false);
    }

    // Bump the generation: this supersedes any in-flight navigation (which will
    // see its captured `my_gen` go stale and abort on its next iteration). A
    // manual scroll bumps it too, so the wheel/another button press stops the
    // current navigation.
    let my_gen = nav_gen.fetch_add(1, Ordering::AcqRel) + 1;

    // The wheel feedback loop is sleep-driven (≥150ms per notch, up to dozens
    // of notches). Run it OFF the main thread so the Wry event loop — and thus
    // the whole window — stays responsive instead of freezing for seconds.
    thread::spawn(move || {
        let send_wheel = |up: bool| {
            let button = if up { 64 } else { 65 };
            let bytes = encode_mouse(button, 5, rows / 2, 0, false, true, encoding);
            let mut w = writer.lock();
            let _ = w.write_all(&bytes);
            let _ = w.flush();
        };
        // Anchor on the previously-navigated message of the same kind, if any.
        let prev = (*nav_target.lock())
            .filter(|&(k, _)| k == kind)
            .map(|(_, h)| h);
        let cancel = || nav_gen.load(Ordering::Acquire) != my_gen;
        let (_found, target) = crate::terminal_state::wheel_navigate(
            &term, send_wheel, kind, dir, rows, prev, &cancel,
        );
        // Only record the anchor if we weren't superseded mid-flight.
        if !cancel() {
            *nav_target.lock() = target.map(|h| (kind, h));
        }
    });
    Ok(true)
}

/// Scrolls so the start of Claude's most recent reply (its white `●` head) sits
/// near the top of the viewport — fired when Claude finishes so the user reads
/// the answer from its beginning instead of being dumped at the bottom.
///
/// Same two strategies as `navigate_message`:
/// - Main screen: the transcript is in Arkadia's scrollback — set the scroll
///   offset so the marker row lands `TOP_MARGIN` rows below the top edge.
/// - Alt screen (Claude Code): drive the app's own scroll via SGR wheel events
///   off the main thread (`wheel_message_to_top`).
///
/// Returns false when there is no Claude reply to scroll to.
#[tauri::command]
pub fn scroll_reply_to_top(
    app: AppHandle,
    session_id: String,
    state: State<'_, SessionMap>,
) -> Result<bool, String> {
    Ok(scroll_pane_to_reply_top(&app, &session_id, &state))
}

/// Current terminal title of a session (OSC title), if it's live in the map.
/// Used by the popup handler to label the compact notification with the tab's
/// name without a frontend round-trip.
pub fn session_title(state: &SessionMap, session_id: &str) -> Option<String> {
    let sessions = state.sessions.lock();
    let s = sessions.get(session_id)?;
    // Bind to a local so the inner term-guard temporary drops here, before the
    // `sessions` guard is dropped at the end of the block (avoids E0597).
    let title = s.term.lock().title().to_string();
    Some(title)
}

/// Core of `scroll_reply_to_top`, callable directly from the backend (the popup
/// signal handler scrolls the foreground terminal without a frontend round-trip).
pub fn scroll_pane_to_reply_top(app: &AppHandle, session_id: &str, state: &SessionMap) -> bool {
    const CLAUDE_KIND: u8 = 2;
    // Mirror of `terminal_state::REPLY_TOP_MARGIN` for the main-screen math.
    const TOP_MARGIN: i64 = 2;

    let (term, writer, scroll_offset, nav_gen) = {
        let sessions = state.sessions.lock();
        let Some(s) = sessions.get(session_id) else {
            crate::popup::log_line("[scroll_reply] UNKNOWN SESSION — not in SessionMap");
            return false;
        };
        (
            s.term.clone(),
            s.writer.clone(),
            s.scroll_offset.clone(),
            s.nav_gen.clone(),
        )
    };

    let (on_alt, mouse_proto, encoding, rows) = {
        let t = term.lock();
        (
            t.is_on_alt_screen(),
            t.mouse_protocol(),
            t.mouse_encoding(),
            t.screen_size().0,
        )
    };
    crate::popup::log_line(&format!(
        "[scroll_reply] sess={} on_alt={on_alt} mouse_proto={mouse_proto:?} rows={rows}",
        &session_id[..session_id.len().min(8)]
    ));

    if !on_alt {
        let desired: Option<u32> = {
            let t = term.lock();
            let sb = t.scrollback_len() as i64;
            // Most recent Claude message head = last kind-2 marker in row order.
            let last = t
                .message_markers()
                .into_iter()
                .filter(|m| m.kind == CLAUDE_KIND)
                .map(|m| m.total_row as i64)
                .next_back();
            // Visible row v shows total row (sb - offset) + v; put the marker at
            // v = TOP_MARGIN → offset = sb + TOP_MARGIN - row.
            last.map(|row| (sb + TOP_MARGIN - row).clamp(0, sb) as u32)
        };
        let Some(off) = desired else {
            return false;
        };
        nav_gen.fetch_add(1, Ordering::Release);
        scroll_offset.store(off, Ordering::Release);
        emit_render(app, session_id, &term, &scroll_offset);
        return true;
    }

    // Alt screen: without mouse tracking we have no way to scroll the app.
    if mouse_proto == MouseProtocol::None {
        return false;
    }

    // Supersede any in-flight navigation; the loop aborts when its gen goes stale.
    let my_gen = nav_gen.fetch_add(1, Ordering::AcqRel) + 1;
    let visible_markers = term.lock().visible_markers_with_hash(CLAUDE_KIND).len();
    crate::popup::log_line(&format!(
        "[scroll_reply] alt path — spawning wheel loop, visible_kind2_markers={visible_markers}"
    ));
    // Sleep-driven wheel loop runs off the main thread so the window stays live.
    thread::spawn(move || {
        let send_wheel = |up: bool| {
            let button = if up { 64 } else { 65 };
            let bytes = encode_mouse(button, 5, rows / 2, 0, false, true, encoding);
            let mut w = writer.lock();
            let _ = w.write_all(&bytes);
            let _ = w.flush();
        };
        let cancel = || nav_gen.load(Ordering::Acquire) != my_gen;
        let found =
            crate::terminal_state::wheel_message_to_top(&term, send_wheel, CLAUDE_KIND, &cancel);
        crate::popup::log_line(&format!(
            "[scroll_reply] wheel loop finished, positioned={found}"
        ));
    });
    true
}

#[tauri::command]
pub fn list_message_markers(
    session_id: String,
    state: State<'_, SessionMap>,
) -> Result<Vec<MessageMarker>, String> {
    let sessions = state.sessions.lock();
    let session = sessions
        .get(&session_id)
        .ok_or_else(|| format!("unknown session {session_id}"))?;
    let markers = session.term.lock().message_markers();
    Ok(markers)
}

#[tauri::command]
pub fn get_text_range(
    session_id: String,
    start_col: u32,
    start_row: u32,
    end_col: u32,
    end_row: u32,
    state: State<'_, SessionMap>,
) -> Result<String, String> {
    let sessions = state.sessions.lock();
    let session = sessions
        .get(&session_id)
        .ok_or_else(|| format!("unknown session {session_id}"))?;
    let text = session
        .term
        .lock()
        .text_range(start_col, start_row, end_col, end_row);
    Ok(text)
}

/// Decides whether a mouse event from the frontend should be forwarded to the
/// PTY given the active protocol. Wheel events (button >= 64) bypass protocol
/// filtering — apps expect them as soon as any mouse mode is on.
fn should_forward_mouse(protocol: MouseProtocol, button: u8, motion: bool, pressed: bool) -> bool {
    if protocol == MouseProtocol::None {
        return false;
    }
    if button >= 64 {
        return true;
    }
    match protocol {
        MouseProtocol::X10 => pressed && !motion,
        // Forward motion only if a button is held. Frontend signals "no button"
        // with `button >= 3`, matching the X11 convention.
        MouseProtocol::ButtonEvent => !motion || button < 3,
        MouseProtocol::AnyEvent => true,
        MouseProtocol::None => false,
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn send_mouse_event(
    session_id: String,
    col: u16,
    row: u16,
    button: u8,
    modifiers: u8,
    motion: bool,
    pressed: bool,
    state: State<'_, SessionMap>,
) -> Result<(), String> {
    let col = col.min(MAX_TERM_DIM);
    let row = row.min(MAX_TERM_DIM);
    // Map lock released before the PTY write, as in `send_input`.
    let (writer, protocol, encoding) = {
        let sessions = state.sessions.lock();
        let session = sessions
            .get(&session_id)
            .ok_or_else(|| format!("unknown session {session_id}"))?;

        // A wheel scroll (button 64/65) supersedes any in-flight message navigation.
        if button >= 64 {
            session.nav_gen.fetch_add(1, Ordering::Release);
        }

        let term = session.term.lock();
        (
            session.writer.clone(),
            term.mouse_protocol(),
            term.mouse_encoding(),
        )
    };

    if !should_forward_mouse(protocol, button, motion, pressed) {
        return Ok(());
    }

    let bytes = encode_mouse(button, col, row, modifiers, motion, pressed, encoding);
    let mut w = writer.lock();
    w.write_all(&bytes).map_err(|e| format!("write: {e}"))?;
    w.flush().map_err(|e| format!("flush: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn scroll_terminal(
    session_id: String,
    delta: i32,
    state: State<'_, SessionMap>,
    app: AppHandle,
) -> Result<(), String> {
    let sessions = state.sessions.lock();
    let session = sessions
        .get(&session_id)
        .ok_or_else(|| format!("unknown session {session_id}"))?;

    // A manual scroll supersedes any in-flight message navigation.
    session.nav_gen.fetch_add(1, Ordering::Release);

    // On alt screen (TUI apps like claude code, less, vim), our scrollback is
    // frozen by design. Translate wheel into PgUp/PgDn so the running app can
    // page through its own buffer. One page per wheel crank — sending N pages
    // per crank (where N = delta lines) would be way too much.
    if session.term.lock().is_on_alt_screen() {
        if delta == 0 {
            return Ok(());
        }
        let seq: &[u8] = if delta > 0 { b"\x1b[5~" } else { b"\x1b[6~" };
        // Map lock released before the PTY write, as in `send_input`.
        let writer = session.writer.clone();
        drop(sessions);
        let mut w = writer.lock();
        w.write_all(seq).map_err(|e| format!("write: {e}"))?;
        w.flush().map_err(|e| format!("flush: {e}"))?;
        return Ok(());
    }

    let max = session.term.lock().scrollback_len() as i64;
    let cur = session.scroll_offset.load(Ordering::Acquire) as i64;
    let next = (cur + delta as i64).clamp(0, max) as u32;
    session.scroll_offset.store(next, Ordering::Release);
    emit_render(&app, &session_id, &session.term, &session.scroll_offset);
    Ok(())
}

/// Back to the live bottom. On the alt screen the running app owns its
/// history: ctrl+End is Claude Code's "Jump to bottom" (`scroll:bottom`).
/// Not typing: the pane is not handed to the phone (`remote/phone.rs`).
pub fn scroll_to_bottom(
    session_id: String,
    state: State<'_, SessionMap>,
    app: AppHandle,
) -> Result<(), String> {
    let sessions = state.sessions.lock();
    let session = sessions
        .get(&session_id)
        .ok_or_else(|| format!("unknown session {session_id}"))?;
    session.nav_gen.fetch_add(1, Ordering::Release);

    if session.term.lock().is_on_alt_screen() {
        // An offset left from before the alt screen would read as scrolled
        // back in every frame.
        session.scroll_offset.store(0, Ordering::Release);
        let writer = session.writer.clone();
        drop(sessions);
        let mut w = writer.lock();
        w.write_all(b"\x1b[1;5F").map_err(|e| format!("write: {e}"))?;
        w.flush().map_err(|e| format!("flush: {e}"))?;
        return Ok(());
    }

    session.scroll_offset.store(0, Ordering::Release);
    emit_render(&app, &session_id, &session.term, &session.scroll_offset);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A shell's input, as written.
    #[derive(Clone, Default)]
    struct Sink(Arc<Mutex<Vec<u8>>>);

    impl Write for Sink {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// A closed pane's shell ends with it on Unix too (see `end_child`): the
    /// reader's copy of the master sees the end of its output.
    #[cfg(unix)]
    #[test]
    fn a_dropped_pty_ends_its_shell() {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let mut cmd = CommandBuilder::new("sleep");
        cmd.arg("100");
        let child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let (done, ended) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let mut buf = [0u8; 256];
            while matches!(reader.read(&mut buf), Ok(n) if n > 0) {}
            let _ = done.send(());
        });
        drop(Pty {
            master: pair.master,
            child: Some(child),
        });
        assert!(
            ended.recv_timeout(Duration::from_secs(3)).is_ok(),
            "the shell outlived its pane"
        );
    }

    #[test]
    fn input_to_a_waking_pane_reaches_its_prompt_in_order() {
        let sink = Sink::default();
        let mut w = PaneWriter::new();
        // Dormant: `toTerminal`'s command waits.
        w.write_all(b"ccd --resume x\r").unwrap();
        w.attach(Box::new(sink.clone()));
        // Started, prompt not up yet: typed keys queue behind it, while the
        // shell's queries are answered at once.
        w.write_all(b"ls").unwrap();
        w.respond(b"\x1b[1;1R");
        assert_eq!(*sink.0.lock(), b"\x1b[1;1R");
        w.release().unwrap();
        w.write_all(b"\r").unwrap();
        assert_eq!(*sink.0.lock(), b"\x1b[1;1Rccd --resume x\rls\r");
    }

    #[test]
    fn a_failed_start_keeps_its_input_and_can_be_retried() {
        let mut shell = Shell::Dormant;
        assert!(shell.claim());
        shell.start_failed();
        assert!(shell.running());
        assert!(shell.claim());

        let mut w = PaneWriter::new();
        w.write_all(b"ccd --resume x\r").unwrap();
        w.respond(b"dropped: no shell yet");
        assert_eq!(w.pending, b"ccd --resume x\r");
    }

    #[test]
    fn held_input_is_bounded() {
        let mut w = PaneWriter::new();
        w.write_all(&vec![b'a'; MAX_HELD_BYTES]).unwrap();
        assert!(w.write_all(b"a").is_err());
    }

    #[test]
    fn a_dormant_shell_wakes_once_whatever_races_it() {
        let shell = Arc::new(Mutex::new(Shell::Dormant));
        let claims: Vec<bool> = (0..8)
            .map(|_| {
                let shell = shell.clone();
                thread::spawn(move || shell.lock().claim())
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|t| t.join().unwrap())
            .collect();
        assert_eq!(claims.iter().filter(|&&won| won).count(), 1);
        assert!(matches!(*shell.lock(), Shell::Starting));
        assert!(!shell.lock().claim());
    }

    #[test]
    fn a_dormant_pane_is_alive_and_resizes_without_a_console() {
        for mut shell in [Shell::Dormant, Shell::Starting] {
            assert!(shell.running());
            assert_eq!(shell.resize(40, 120), Ok(()));
        }
    }

    #[test]
    fn a_dormant_pane_reports_its_folder_as_pwsh_would() {
        assert_eq!(reported_cwd("C:/Users/A B/proj", PathStyle::Windows), r"C:\Users\A B\proj");
        assert_eq!(reported_cwd(r"C:\Users\x\", PathStyle::Windows), r"C:\Users\x");
        assert_eq!(reported_cwd("C:/", PathStyle::Windows), r"C:\");
        assert_eq!(reported_cwd(r"D:\", PathStyle::Windows), r"D:\");
        // What the reader would have parsed from pwsh's own OSC 7.
        let mut parser = OscParser::new(PathStyle::Windows);
        let out = parser.feed(b"\x1b]7;file://localhost/C:\\Users\\A B\\proj\x07");
        assert_eq!(out.cwds, vec![reported_cwd("C:/Users/A B/proj", PathStyle::Windows)]);
    }

    #[test]
    fn osc_open_chat_parses_allowed_accounts_and_rejects_junk() {
        let mut parser = OscParser::new(HOST_PATHS);
        let out = parser.feed(b"\x1b]7777;open-chat;local\x07");
        assert_eq!(
            out.open_chats,
            vec![OpenChatRequest {
                account: "local".into(),
                continue_session: false,
                resume: None,
            }]
        );

        let out = parser.feed(b"\x1b]7777;open-chat;local;continue\x1b\\");
        assert_eq!(
            out.open_chats,
            vec![OpenChatRequest {
                account: "local".into(),
                continue_session: true,
                resume: None,
            }]
        );

        let id = "0f3a2b1c-1111-2222-3333-444455556666";
        let seq = format!("\x1b]7777;open-chat;local;resume={id}\x07");
        let out = parser.feed(seq.as_bytes());
        assert_eq!(
            out.open_chats,
            vec![OpenChatRequest {
                account: "local".into(),
                continue_session: false,
                resume: Some(id.into()),
            }]
        );

        assert!(parser.feed(b"\x1b]7777;open-chat;unknown\x07").open_chats.is_empty());
        assert!(parser.feed(b"\x1b]7777;open-chat;local;resume=bad\x07").open_chats.is_empty());
    }

    #[test]
    fn osc_open_chat_refuses_accounts_the_aliases_never_send() {
        // Bytes printed by any program (cat, ssh log) must never open a
        // chat on a real account, `api` or Antigravity.
        let mut parser = OscParser::new(HOST_PATHS);
        let id = "0f3a2b1c-1111-2222-3333-444455556666";
        for account in ["main", "api", "antigravity", "acc-2", "LOCAL"] {
            for suffix in [String::new(), ";continue".into(), format!(";resume={id}")] {
                let seq = format!("\x1b]7777;open-chat;{account}{suffix}\x07");
                assert!(
                    parser.feed(seq.as_bytes()).open_chats.is_empty(),
                    "{account}{suffix} opened a chat"
                );
            }
        }
    }

    #[test]
    fn a_mac_pane_runs_a_login_zsh_in_its_folder_over_ssh() {
        assert_eq!(
            mac_ssh_args("~/Projets/Claude Desktop/Arkadia"),
            [
                "-t",
                "-o",
                "ServerAliveInterval=30",
                "mac",
                "cd ~/'Projets/Claude Desktop/Arkadia' && exec zsh -l"
            ]
        );
        // The home itself, and a folder given in full.
        assert_eq!(mac_ssh_args(" ~ ")[4], "cd ~ && exec zsh -l");
        assert_eq!(
            mac_ssh_args("/Users/trinitx/Projets/x")[4],
            "cd '/Users/trinitx/Projets/x' && exec zsh -l"
        );
    }

    #[test]
    fn a_mac_folder_cannot_break_out_of_its_quotes() {
        assert_eq!(
            mac_ssh_args("~/it's; rm -rf ~")[4],
            "cd ~/'it'\\''s; rm -rf ~' && exec zsh -l"
        );
        assert_eq!(sh_quote("a'b"), "'a'\\''b'");
    }

    #[test]
    fn a_blank_or_multiline_mac_folder_is_ignored() {
        assert_eq!(valid_mac_dir(Some("  ~/Projets/x ".into())).as_deref(), Some("~/Projets/x"));
        assert_eq!(valid_mac_dir(Some("   ".into())), None);
        assert_eq!(valid_mac_dir(Some("~/x\nreboot".into())), None);
        assert_eq!(valid_mac_dir(None), None);
    }

    #[cfg(windows)]
    #[test]
    fn only_a_pane_on_the_mac_starts_ssh() {
        assert!(matches!(shell_program(None), Program::Shell));
        assert!(matches!(
            shell_program(Some("~/Projets/x")),
            Program::Mac { dir } if dir == "~/Projets/x"
        ));
    }

    #[cfg(not(windows))]
    #[test]
    fn on_the_mac_every_pane_runs_its_own_shell() {
        assert!(matches!(shell_program(None), Program::Shell));
        assert!(matches!(shell_program(Some("~/Projets/x")), Program::Shell));
    }

    #[test]
    fn a_posix_osc7_keeps_its_slashes_and_is_decoded() {
        let posix = |s: &[u8]| parse_osc7(s, PathStyle::Posix);
        assert_eq!(
            posix(b"7;file://localhost/Users/a%20b/%C3%A9t%C3%A9").as_deref(),
            Some("/Users/a b/été")
        );
        // Another host (macOS's Terminal sends its own), a `%` that encodes
        // nothing, bytes that are no UTF-8.
        assert_eq!(posix(b"7;file://Mac.local/tmp").as_deref(), Some("/tmp"));
        assert_eq!(posix(b"7;file://localhost/a%zz%4").as_deref(), Some("/a%zz%4"));
        assert_eq!(posix(b"7;file://localhost/a%FF"), None);
        // pc1 keeps reading pwsh's form, never decoded.
        assert_eq!(
            parse_osc7(b"7;file://localhost/C:\\a%20b", PathStyle::Windows).as_deref(),
            Some(r"C:\a%20b")
        );
        assert_eq!(
            parse_osc7(b"7;file://localhost/Users/x", PathStyle::Windows).as_deref(),
            Some(r"\Users\x")
        );
    }

    #[test]
    fn a_dormant_pane_reports_its_folder_as_the_macs_zsh_would() {
        assert_eq!(reported_cwd("/Users/a b/proj/", PathStyle::Posix), "/Users/a b/proj");
        assert_eq!(reported_cwd("/", PathStyle::Posix), "/");
        // What the reader parses from `__arkadia_osc7`.
        let mut parser = OscParser::new(PathStyle::Posix);
        let out = parser.feed(b"\x1b]7;file://localhost/Users/a%20b/proj\x07");
        assert_eq!(out.cwds, vec![reported_cwd("/Users/a b/proj", PathStyle::Posix)]);
    }

    /// Byte offset of `needle` in `text`, which must hold it.
    fn at(text: &str, needle: &str) -> usize {
        text.find(needle)
            .unwrap_or_else(|| panic!("{needle:?} missing from:\n{text}"))
    }

    #[test]
    fn each_zsh_file_reads_the_users_own_with_their_zdotdir_then_hands_back() {
        let files = zsh_dotfiles();
        let names: Vec<_> = files.iter().map(|(name, _)| *name).collect();
        assert_eq!(names, [".zshenv", ".zprofile", ".zshrc", ".zlogin"]);
        for (name, text) in &files {
            let theirs = at(text, r#"ZDOTDIR="$ARKADIA_USER_ZDOTDIR""#);
            let source = at(text, &format!(r#"source "${{ZDOTDIR:-$HOME}}/{name}""#));
            let back = at(text, r#"ZDOTDIR="$__arkadia_zdotdir""#);
            assert!(theirs < source && source < back, "{name}");
            // Only the last file read gives the user their ZDOTDIR back.
            let restores = text.contains("unset ARKADIA_USER_ZDOTDIR");
            assert_eq!(restores, matches!(*name, ".zshrc" | ".zlogin"), "{name}");
        }
    }

    #[test]
    fn the_zshrc_adds_arkadias_hooks_after_the_users_own() {
        let rc = &zsh_dotfiles()[2].1;
        let source = at(rc, r#"source "${ZDOTDIR:-$HOME}/.zshrc""#);
        assert!(at(rc, "HISTFILE=") < source);
        for hook in [
            "add-zsh-hook precmd __arkadia_osc7",
            "\\e]7;file://localhost%s\\a",
            "\\e]7777;open-chat;%s%s\\a",
            "unalias qwen qwenr ccl cclr",
            "function qwen { __arkadia_open_chat local \"$@\"; }",
            "function qwenr { __arkadia_open_chat local --continue \"$@\"; }",
            "function ccl { __arkadia_open_chat local \"$@\"; }",
            "function cclr { __arkadia_open_chat local --continue \"$@\"; }",
        ] {
            assert!(at(rc, hook) > source, "{hook}");
        }
        // A login shell hands ZDOTDIR back in `.zlogin`, read after.
        assert!(at(rc, "if [[ ! -o login ]]") > at(rc, "add-zsh-hook"));
    }

    #[test]
    fn zsh_files_of_another_text_go_to_another_folder() {
        let files = zsh_dotfiles();
        assert_eq!(zsh_dir_name(&files), zsh_dir_name(&zsh_dotfiles()));
        let mut changed = files.clone();
        changed[2].1.push('#');
        assert_ne!(zsh_dir_name(&files), zsh_dir_name(&changed));
    }

    #[test]
    fn zsh_files_are_written_whole_and_left_alone_when_unchanged() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("zsh");
        write_zsh_dotfiles(&dir).unwrap();
        for (name, text) in zsh_dotfiles() {
            assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), text);
        }
        let stamp = std::fs::metadata(dir.join(".zshrc")).unwrap().modified().unwrap();
        write_zsh_dotfiles(&dir).unwrap();
        assert_eq!(
            std::fs::metadata(dir.join(".zshrc")).unwrap().modified().unwrap(),
            stamp
        );
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 4, "no temporary file left");
    }

    /// The real zsh of the Mac, with a home of its own: the user's files load
    /// in zsh's order, Arkadia's hooks after them, and the folder and chat
    /// requests it prints parse back.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_macs_zsh_loads_the_users_files_then_arkadias_hooks() {
        let root = tempfile::tempdir().unwrap();
        let ark = root.path().join("ark");
        let home = root.path().join("home");
        let other = root.path().join("other");
        let xdg_home = root.path().join("xdg-home");
        let cwd = root.path().join("a é%b");
        for dir in [&home, &other, &xdg_home.join("xdg"), &cwd] {
            std::fs::create_dir_all(dir).unwrap();
        }
        write_zsh_dotfiles(&ark).unwrap();
        for (name, line) in [
            (".zshenv", "print -n env,"),
            (".zprofile", "print -n profile,"),
            (".zshrc", "print -n rc,; alias ccl=ls; ccd() { :; }"),
            (".zlogin", "print -n login,"),
        ] {
            std::fs::write(home.join(name), format!("{line}\n")).unwrap();
        }
        std::fs::write(other.join(".zshrc"), "print -n other-rc,\n").unwrap();
        // The usual XDG setup: a ZDOTDIR only if none is set.
        std::fs::write(
            xdg_home.join(".zshenv"),
            "export ZDOTDIR=\"${ZDOTDIR:-$HOME/xdg}\"\n",
        )
        .unwrap();
        std::fs::write(xdg_home.join("xdg/.zshrc"), "print -n xdg-rc,\n").unwrap();
        let id = "0f3a2b1c-1111-2222-3333-444455556666";
        let script = format!(
            r#"print -n "[${{ZDOTDIR-unset}}][$HISTFILE]"; whence -w qwen qwenr ccl cclr ccd; cclr --resume {id}; qwen -c"#
        );
        let run = |home: &Path, user_zdotdir: Option<&Path>| {
            let mut cmd = std::process::Command::new("/bin/zsh");
            cmd.args(["-l", "-i", "-c", &script])
                .current_dir(&cwd)
                .env("HOME", home)
                .env("PWD", &cwd)
                .env("ZDOTDIR", &ark)
                .env_remove("ARKADIA_USER_ZDOTDIR");
            if let Some(dir) = user_zdotdir {
                cmd.env("ARKADIA_USER_ZDOTDIR", dir);
            }
            String::from_utf8(cmd.output().unwrap().stdout).unwrap()
        };

        let out = run(&home, None);
        let home_s = home.to_str().unwrap();
        let osc7 = "\x1b]7;file://localhost";
        // The folder goes with the first prompt (precmd), not during startup.
        assert!(
            out.starts_with(&format!("env,profile,rc,login,[unset][{home_s}/.zsh_history]")),
            "{out:?}"
        );
        for name in ["qwen", "qwenr", "ccl", "cclr", "ccd"] {
            assert!(out.contains(&format!("{name}: function")), "{name}: {out:?}");
        }
        assert_eq!(out.matches(osc7).count(), 2, "{out:?}");
        let parsed = OscParser::new(PathStyle::Posix).feed(out.as_bytes());
        assert_eq!(parsed.cwds, vec![cwd.to_str().unwrap().to_string(); 2]);
        assert_eq!(
            parsed.open_chats,
            vec![
                OpenChatRequest {
                    account: "local".into(),
                    continue_session: false,
                    resume: Some(id.into()),
                },
                OpenChatRequest {
                    account: "local".into(),
                    continue_session: true,
                    resume: None,
                },
            ]
        );

        // A ZDOTDIR of the user's own is where their files are read from,
        // and stays theirs once the shell is up.
        let out = run(&home, Some(&other));
        let other_s = other.to_str().unwrap();
        assert!(
            out.starts_with(&format!("other-rc,[{other_s}][{other_s}/.zsh_history]")),
            "{out:?}"
        );
        let out = run(&xdg_home, None);
        let xdg_s = xdg_home.join("xdg");
        let xdg_s = xdg_s.to_str().unwrap();
        assert!(
            out.starts_with(&format!("xdg-rc,[{xdg_s}][{xdg_s}/.zsh_history]")),
            "{out:?}"
        );
    }
}
