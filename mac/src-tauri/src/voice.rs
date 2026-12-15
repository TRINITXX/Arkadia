//! Claude's own dictation, heard by the Mac's microphone. Claude Code on pc1
//! only hears pc1's, so the app keeps one hidden `claude` of its own in a
//! PTY, which pc1's page drives as the desktop drives its hidden dictation
//! pane (`src-tauri/src/voice.rs`, `src/lib/useHiddenVoice.ts`): a held space
//! is a burst of spaces, then Enter once the transcript is in. A
//! `UserPromptSubmit` hook (this same exe, run with `--voice-capture`) writes
//! the prompt to a file and blocks it, so a dictation never reaches the
//! model. The page reads the screen (`mac_voice_screen`) and the text
//! (`mac_voice_take`) and writes it into pc1's prompt itself.
//!
//! The page never sends bytes, a path or a command: only named keys
//! (`VoiceKey`), a few at a time. Claude Code signs in by itself: the app
//! never touches a token. The microphone is asked for in the app's name
//! (`NSMicrophoneUsageDescription`, `Info.plist`): the PTY's child counts as
//! the app for macOS.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::{State, Webview};

use crate::notify::guard;

const CAPTURE_ARG: &str = "--voice-capture";
const SETTINGS_FILE: &str = "settings.json";
/// Tells the hook which session dictated: its capture file's name.
const ID_ENV: &str = "ARKADIA_MAC_VOICE_ID";
const ID_PREFIX: &str = "mac-voice-";
/// A wide grid keeps a long dictation on few rows (as `useHiddenVoice`).
const COLS: u16 = 160;
const ROWS: u16 = 40;
/// Claude Code reads a write over ~40 bytes as a paste and drops its control
/// keys (`promptClear.ts`): the page sends its keys in small groups.
const MAX_KEYS: usize = 16;

/// The keys the page may send: those of `useHiddenVoice` (space bursts,
/// Enter, Down and Enter for the folder-trust question, Esc to drop a
/// dictation nobody spoke in, and the prompt-clearing keys of `promptClear`).
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum VoiceKey {
    Space,
    Enter,
    Down,
    Esc,
    /// Ctrl+E: to the end of the line.
    LineEnd,
    /// Ctrl+K: deletes after the cursor.
    KillAfter,
    /// Ctrl+U: deletes before the cursor.
    KillBefore,
}

impl VoiceKey {
    fn bytes(self) -> &'static [u8] {
        match self {
            VoiceKey::Space => b" ",
            VoiceKey::Enter => b"\r",
            VoiceKey::Down => b"\x1b[B",
            VoiceKey::Esc => b"\x1b",
            VoiceKey::LineEnd => b"\x05",
            VoiceKey::KillAfter => b"\x0b",
            VoiceKey::KillBefore => b"\x15",
        }
    }
}

/// What a group of keys writes, or why it is refused.
fn key_bytes(keys: &[VoiceKey]) -> Result<Vec<u8>, String> {
    if keys.is_empty() || keys.len() > MAX_KEYS {
        return Err(format!("1 à {MAX_KEYS} touches à la fois"));
    }
    Ok(keys.iter().flat_map(|k| k.bytes()).copied().collect())
}

/// The hidden `claude`, once started.
#[derive(Default)]
pub struct Voice(Mutex<Option<Session>>);

struct Session {
    id: String,
    child: Box<dyn Child + Send + Sync>,
    writer: Box<dyn Write + Send>,
    // Kept open: dropping it hangs up on `claude`.
    _master: Box<dyn MasterPty + Send>,
    screen: Arc<Mutex<Screen>>,
}

/// The terminal as the PTY drew it, and how many reads changed it.
struct Screen {
    parser: vt100::Parser,
    version: u64,
}

impl Session {
    fn running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}

/// One run of cells sharing their dimness, all `terminalChrome` reads.
#[derive(Debug, PartialEq, Serialize)]
pub struct Run {
    pub text: String,
    pub dim: bool,
}

/// The screen for the page, which builds a frame of it (`macVoice.ts`).
#[derive(Debug, Serialize)]
pub struct ScreenView {
    pub version: u64,
    pub rows: u16,
    pub cols: u16,
    pub lines: Vec<Vec<Run>>,
}

/// Each row as runs of text, a blank cell a space, the second half of a
/// wide character skipped.
fn rows_of(screen: &vt100::Screen) -> Vec<Vec<Run>> {
    let (rows, cols) = screen.size();
    (0..rows)
        .map(|r| {
            let mut runs: Vec<Run> = Vec::new();
            for c in 0..cols {
                let Some(cell) = screen.cell(r, c) else {
                    continue;
                };
                if cell.is_wide_continuation() {
                    continue;
                }
                let text = cell.contents();
                let text = if text.is_empty() { " " } else { text };
                match runs.last_mut() {
                    Some(run) if run.dim == cell.dim() => run.text.push_str(text),
                    _ => runs.push(Run {
                        text: text.to_string(),
                        dim: cell.dim(),
                    }),
                }
            }
            runs
        })
        .collect()
}

/// `~/Library/Application Support/Arkadia/voice`: the hidden `claude` runs
/// there (its transcripts stay out of real projects), with its settings and
/// the hook's captures.
fn voice_dir() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or("dossier personnel introuvable")?;
    Ok(PathBuf::from(home).join("Library/Application Support/Arkadia/voice"))
}

/// The capture folder when this process was started as the hook.
pub fn capture_dir_arg() -> Option<PathBuf> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    capture_dir_from(&args)
}

fn capture_dir_from(args: &[String]) -> Option<PathBuf> {
    match args {
        [flag, dir] if flag == CAPTURE_ARG => Some(PathBuf::from(dir)),
        _ => None,
    }
}

/// Hook mode, from `main`: keeps the submitted prompt for the session that
/// dictated it, and tells Claude Code to drop it.
pub fn capture(dir: &Path) {
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let id = std::env::var(ID_ENV).unwrap_or_default();
    if let Some(text) = prompt_of(&input) {
        if valid_id(&id) {
            let _ = write_capture(dir, &id, &text);
        }
    }
    let _ = std::io::stdout().write_all(BLOCK_OUTPUT.as_bytes());
}

/// Stops the prompt and keeps its text out of the block message.
const BLOCK_OUTPUT: &str = r#"{"decision":"block","reason":"Dictée envoyée à Arkadia.","hookSpecificOutput":{"hookEventName":"UserPromptSubmit","suppressOriginalPrompt":true}}"#;

fn prompt_of(hook_input: &str) -> Option<String> {
    let value: serde_json::Value =
        serde_json::from_str(hook_input.trim_start_matches('\u{feff}')).ok()?;
    let prompt = value.get("prompt")?.as_str()?.trim();
    (!prompt.is_empty()).then(|| prompt.to_string())
}

/// A session id this app made (`new_id`): no path can hide in it.
fn valid_id(id: &str) -> bool {
    id.strip_prefix(ID_PREFIX)
        .is_some_and(|n| !n.is_empty() && n.len() <= 32 && n.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn new_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    format!("{ID_PREFIX}{nanos:x}")
}

/// Written whole (temp file, then rename), so a reader never sees half.
fn write_capture(dir: &Path, id: &str, text: &str) -> std::io::Result<()> {
    let tmp = dir.join(format!("{id}.tmp"));
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, dir.join(format!("{id}.txt")))
}

fn take_capture(dir: &Path, id: &str) -> Option<String> {
    if !valid_id(id) {
        return None;
    }
    let path = dir.join(format!("{id}.txt"));
    let text = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    Some(text)
}

/// Claude Code settings for the hidden `claude`, over the user's (whose
/// dictation language it keeps), as on pc1 (`src-tauri/src/voice.rs`): the
/// hook in exec form (no shell, no quoting), a failing hook blocks the
/// prompt too, hold-to-talk without auto-submit, never a Remote Control
/// session nor a target for other sessions, plan mode should a prompt slip
/// through all the same.
fn settings_json(exe: &str, dir: &str) -> String {
    serde_json::json!({
        "hooks": {
            "UserPromptSubmit": [{
                "hooks": [{
                    "type": "command",
                    "command": exe,
                    "args": [CAPTURE_ARG, dir],
                    "onFailure": "block",
                    "timeout": 10
                }]
            }]
        },
        "voice": { "enabled": true, "mode": "hold", "autoSubmit": false },
        "remoteControlAtStartup": false,
        "crossSessionInbound": "refuse",
        "permissions": { "defaultMode": "plan" }
    })
    .to_string()
}

/// Where Homebrew and Claude Code's own installer put `claude`. An app
/// opened from the Finder has no shell PATH to search. The Mac's own
/// sessions run it too (`sessions`).
pub(crate) fn claude_binary() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut candidates = vec![
        PathBuf::from("/opt/homebrew/bin/claude"),
        PathBuf::from("/usr/local/bin/claude"),
    ];
    if let Some(home) = home {
        candidates.insert(0, home.join(".local/bin/claude"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// Variables that must not reach the hidden `claude`: those of a parent
/// Claude session lose its transcript (REVIEW.md « Transcript perdu »), and
/// an API key would bill a dictation that needs the claude.ai sign-in.
fn inherited_to_drop(name: &str) -> bool {
    name == "CLAUDECODE" || name.starts_with("CLAUDE_CODE_") || name == "ANTHROPIC_API_KEY"
}

fn spawn(dir: &Path) -> Result<Session, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = exe.to_str().ok_or("chemin d'Arkadia illisible")?;
    let cwd = dir.to_str().ok_or("dossier du vocal illisible")?;
    let settings = dir.join(SETTINGS_FILE);
    std::fs::write(&settings, settings_json(exe, cwd)).map_err(|e| e.to_string())?;
    let claude = claude_binary().ok_or("Claude Code introuvable sur le Mac")?;

    let pair = native_pty_system()
        .openpty(PtySize {
            rows: ROWS,
            cols: COLS,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;
    let id = new_id();
    let mut cmd = CommandBuilder::new(claude);
    // No MCP server: dictation uses no tool.
    cmd.arg("--strict-mcp-config");
    cmd.arg("--settings");
    cmd.arg(&settings);
    cmd.cwd(dir);
    for (name, _) in std::env::vars_os() {
        if name.to_str().is_some_and(inherited_to_drop) {
            cmd.env_remove(name);
        }
    }
    cmd.env(ID_ENV, &id);
    cmd.env("TERM", "xterm-256color");
    if std::env::var_os("LANG").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }
    let path = std::env::var("PATH").unwrap_or_default();
    cmd.env("PATH", format!("/opt/homebrew/bin:/usr/local/bin:{path}"));
    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let screen = Arc::new(Mutex::new(Screen {
        parser: vt100::Parser::new(ROWS, COLS, 0),
        version: 1,
    }));
    let drawn = screen.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            let Ok(mut screen) = drawn.lock() else { break };
            screen.parser.process(&buf[..n]);
            screen.version += 1;
        }
    });
    Ok(Session {
        id,
        child,
        writer,
        _master: pair.master,
        screen,
    })
}

/// Runs `f` on the running session `id`, or says it is gone.
fn with_session<T>(
    voice: &Voice,
    id: &str,
    f: impl FnOnce(&mut Session) -> Result<T, String>,
) -> Result<T, String> {
    let mut current = voice.0.lock().map_err(|e| e.to_string())?;
    match current.as_mut() {
        Some(session) if session.id == id => f(session),
        _ => Err("le Claude Code du vocal n'est plus là".into()),
    }
}

/// The hidden `claude`'s id, started on first use and again once it quit.
// Off the main thread: it writes a file and may start a process.
#[tauri::command(async)]
pub fn mac_voice_pane(webview: Webview, voice: State<'_, Voice>) -> Result<String, String> {
    guard(&webview)?;
    let mut current = voice.0.lock().map_err(|e| e.to_string())?;
    if let Some(session) = current.as_mut() {
        if session.running() {
            return Ok(session.id.clone());
        }
    }
    *current = None;
    let session = spawn(&voice_dir()?)?;
    let id = session.id.clone();
    *current = Some(session);
    Ok(id)
}

/// Writes a few named keys to the hidden `claude`.
#[tauri::command(async)]
pub fn mac_voice_keys(
    webview: Webview,
    voice: State<'_, Voice>,
    pane_id: String,
    keys: Vec<VoiceKey>,
) -> Result<(), String> {
    guard(&webview)?;
    let bytes = key_bytes(&keys)?;
    with_session(&voice, &pane_id, |session| {
        session
            .writer
            .write_all(&bytes)
            .and_then(|()| session.writer.flush())
            .map_err(|e| e.to_string())
    })
}

/// The screen, or None while it is still the one numbered `since`.
#[tauri::command(async)]
pub fn mac_voice_screen(
    webview: Webview,
    voice: State<'_, Voice>,
    pane_id: String,
    since: u64,
) -> Result<Option<ScreenView>, String> {
    guard(&webview)?;
    let screen = with_session(&voice, &pane_id, |session| Ok(session.screen.clone()))?;
    let screen = screen.lock().map_err(|e| e.to_string())?;
    if screen.version == since {
        return Ok(None);
    }
    Ok(Some(ScreenView {
        version: screen.version,
        rows: ROWS,
        cols: COLS,
        lines: rows_of(screen.parser.screen()),
    }))
}

/// The text the hook kept for this session, once: None until it arrives.
#[tauri::command(async)]
pub fn mac_voice_take(webview: Webview, pane_id: String) -> Result<Option<String>, String> {
    guard(&webview)?;
    Ok(take_capture(&voice_dir()?, &pane_id))
}

/// Ends a hidden `claude` stuck on a screen the page cannot answer: the next
/// dictation starts a fresh one.
#[tauri::command(async)]
pub fn mac_voice_close(
    webview: Webview,
    voice: State<'_, Voice>,
    pane_id: String,
) -> Result<(), String> {
    guard(&webview)?;
    let session = {
        let mut current = voice.0.lock().map_err(|e| e.to_string())?;
        match current.as_ref() {
            Some(s) if s.id == pane_id => current.take(),
            _ => None,
        }
    };
    if let Some(mut session) = session {
        let _ = session.child.kill();
        // Reaped, never left a zombie; outside the lock.
        let _ = session.child.wait();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> PathBuf {
        let dir = std::env::temp_dir().join(new_id());
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn hook_mode_needs_the_flag_and_a_folder() {
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            capture_dir_from(&args(&["--voice-capture", "/tmp/v"])),
            Some(PathBuf::from("/tmp/v"))
        );
        assert_eq!(capture_dir_from(&args(&["--voice-capture"])), None);
        assert_eq!(capture_dir_from(&args(&["-psn_0_12345"])), None);
    }

    #[test]
    fn keeps_the_dictated_prompt_once() {
        let dir = dir();
        let id = new_id();
        let text =
            prompt_of(r#"{"hook_event_name":"UserPromptSubmit","prompt":"  ouvre le plan \n"}"#)
                .unwrap();
        write_capture(&dir, &id, &text).unwrap();
        assert_eq!(take_capture(&dir, &id).as_deref(), Some("ouvre le plan"));
        assert_eq!(take_capture(&dir, &id), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ignores_an_empty_prompt_and_a_bad_id() {
        assert_eq!(prompt_of(r#"{"prompt":"   "}"#), None);
        assert_eq!(prompt_of("not json"), None);
        assert!(valid_id(&new_id()));
        for bad in [
            "",
            "mac-voice-",
            "mac-voice-../x",
            "../secret",
            "mac-voice-12/34",
            "x-1a",
        ] {
            assert!(!valid_id(bad), "{bad}");
        }
        assert_eq!(take_capture(&dir(), "../secret"), None);
    }

    #[test]
    fn blocks_the_prompt_without_echoing_it() {
        let out: serde_json::Value = serde_json::from_str(BLOCK_OUTPUT).unwrap();
        assert_eq!(out["decision"], "block");
        assert_eq!(out["hookSpecificOutput"]["suppressOriginalPrompt"], true);
    }

    #[test]
    fn settings_fail_closed_and_stay_private() {
        let exe = "/Applications/Arkadia.app/Contents/MacOS/arkadia mac";
        let s: serde_json::Value = serde_json::from_str(&settings_json(exe, "/v")).unwrap();
        let hook = &s["hooks"]["UserPromptSubmit"][0]["hooks"][0];
        assert_eq!(hook["command"], exe);
        assert_eq!(hook["args"], serde_json::json!([CAPTURE_ARG, "/v"]));
        assert_eq!(hook["onFailure"], "block");
        assert_eq!(s["voice"]["mode"], "hold");
        assert_eq!(s["voice"]["autoSubmit"], false);
        assert_eq!(s["crossSessionInbound"], "refuse");
    }

    #[test]
    fn only_named_keys_and_few_at_a_time() {
        let keys: Vec<VoiceKey> = serde_json::from_str(
            r#"["lineEnd","killAfter","killBefore","down","esc","space","enter"]"#,
        )
        .unwrap();
        assert_eq!(key_bytes(&keys).unwrap(), b"\x05\x0b\x15\x1b[B\x1b \r");
        assert!(serde_json::from_str::<Vec<VoiceKey>>(r#"["ctrlC"]"#).is_err());
        assert!(serde_json::from_str::<Vec<VoiceKey>>(r#"[3]"#).is_err());
        assert!(key_bytes(&[]).is_err());
        assert!(key_bytes(&[VoiceKey::Space; MAX_KEYS]).is_ok());
        assert!(key_bytes(&[VoiceKey::Space; MAX_KEYS + 1]).is_err());
    }

    #[test]
    fn rows_keep_dim_text_apart() {
        let mut parser = vt100::Parser::new(2, 12, 0);
        parser.process("❯ \x1b[2mTry\x1b[0m ok".as_bytes());
        let rows = rows_of(parser.screen());
        assert_eq!(
            rows[0],
            vec![
                Run {
                    text: "❯ ".into(),
                    dim: false
                },
                Run {
                    text: "Try".into(),
                    dim: true
                },
                Run {
                    text: " ok    ".into(),
                    dim: false
                },
            ]
        );
        assert_eq!(
            rows[1],
            vec![Run {
                text: " ".repeat(12),
                dim: false
            }]
        );
    }

    #[test]
    fn drops_a_parent_claude_session_and_the_api_key() {
        assert!(inherited_to_drop("CLAUDECODE"));
        assert!(inherited_to_drop("CLAUDE_CODE_ENTRYPOINT"));
        assert!(inherited_to_drop("ANTHROPIC_API_KEY"));
        assert!(!inherited_to_drop("HOME"));
        assert!(!inherited_to_drop("CLAUDE_CONFIG_DIR"));
    }
}
