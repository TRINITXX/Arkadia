//! Reads a pane's full conversation from Claude Code's transcript JSONL.
//!
//! The terminal only renders its current viewport, so a "reading view" of the
//! whole conversation can't come from the grid. The complete, ordered history
//! lives in `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` (one JSON
//! object per line). We resolve the pane → session via the agent registry,
//! locate that file, and return just the genuine messages (the user's prompts
//! and Claude's prose), filtering out tool calls/results and injected context.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::State;
use uuid::Uuid;

use crate::agent_registry::AgentRegistry;
use crate::media::local_file;

#[derive(Serialize)]
pub struct ConvMessage {
    /// "user" or "assistant".
    pub role: String,
    /// The message text (markdown), cleaned of injected noise.
    pub text: String,
}

/// Tags Claude Code injects into user turns that aren't part of what the user
/// actually said — stripped so the reading view stays clean.
const INJECTED_TAGS: &[&str] = &[
    "system-reminder",
    "command-name",
    "command-message",
    "command-args",
    "local-command-stdout",
    "local-command-caveat",
    "task-notification",
];

/// Removes every `<tag …>…</tag>` span (handles attributes and a missing close).
fn strip_tag(mut s: String, tag: &str) -> String {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    while let Some(start) = s.find(&open) {
        if let Some(rel) = s[start..].find(&close) {
            let end = start + rel + close.len();
            s.replace_range(start..end, "");
        } else {
            s.replace_range(start.., "");
            break;
        }
    }
    s
}

pub(crate) fn clean_text(text: &str) -> String {
    let mut s = text.to_string();
    for tag in INJECTED_TAGS {
        s = strip_tag(s, tag);
    }
    s.trim().to_string()
}

/// `true` when Claude Code flagged this user turn as injected context — skill
/// contents loaded by the Skill tool, image-cache echoes, auto-continue
/// prompts — rather than something the user actually typed. Those turns must
/// not render as user bubbles. (Their `tool_result` blocks, if any, are still
/// processed; in practice tool results never carry the flag.)
pub(crate) fn is_injected_user_turn(v: &Value) -> bool {
    v.get("isMeta").and_then(Value::as_bool).unwrap_or(false)
}

/// Pulls the displayable text out of a transcript line. `None` when the line
/// isn't a user/assistant message or carries no genuine text (e.g. a turn that
/// is only a tool result, or only an injected reminder).
fn extract(v: &Value) -> Option<ConvMessage> {
    let typ = v.get("type")?.as_str()?;
    if typ != "user" && typ != "assistant" {
        return None;
    }
    if typ == "user" && is_injected_user_turn(v) {
        return None;
    }
    let content = v.get("message")?.get("content")?;
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(arr) => {
            let mut parts = Vec::new();
            for block in arr {
                match block.get("type").and_then(|x| x.as_str()) {
                    Some("text") => {
                        if let Some(t) = block.get("text").and_then(|x| x.as_str()) {
                            parts.push(t.to_string());
                        }
                    }
                    // ExitPlanMode is the one tool call whose payload IS content
                    // the user wants to read: the proposed plan only ever lives in
                    // the tool's `plan` input (never echoed as assistant text), so
                    // surface it as markdown under the same header Claude Code
                    // prints in the terminal. Every other tool call is dropped.
                    Some("tool_use")
                        if block.get("name").and_then(|x| x.as_str()) == Some("ExitPlanMode") =>
                    {
                        if let Some(plan) = block
                            .get("input")
                            .and_then(|i| i.get("plan"))
                            .and_then(|p| p.as_str())
                            .map(str::trim)
                            .filter(|p| !p.is_empty())
                        {
                            parts.push(format!("**Here is Claude's plan:**\n\n{plan}"));
                        }
                    }
                    // tool_use / tool_result / thinking blocks are dropped.
                    _ => {}
                }
            }
            parts.join("\n\n")
        }
        _ => return None,
    };
    let cleaned = clean_text(&text);
    if cleaned.is_empty() {
        return None;
    }
    Some(ConvMessage {
        role: typ.to_string(),
        text: cleaned,
    })
}

/// The pane → session/transcript map the hook writes (panes/<paneId>.json),
/// keyed by `ARKADIA_PANE_ID`. This is the unambiguous source even with several
/// Claude sessions in one folder.
#[derive(Deserialize)]
struct PaneMap {
    #[serde(rename = "transcriptPath")]
    transcript_path: Option<String>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    /// The Claude session's working directory, as the hook saw it.
    cwd: Option<String>,
}

fn read_pane_map(pane_id: &str) -> Option<PaneMap> {
    let path = dirs::data_local_dir()?
        .join("Arkadia")
        .join("panes")
        .join(format!("{pane_id}.json"));
    let raw = std::fs::read_to_string(&path).ok()?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()
}

/// The Claude session id the notify hook recorded for a pane, or None when the
/// pane never ran Claude. The pane-map files survive restarts, so "restore
/// previous session" resolves the `claude --resume` target from the OLD pane id.
#[tauri::command]
pub fn pane_session_id(pane_id: String) -> Option<String> {
    read_pane_map(&pane_id)?.session_id.filter(|s| !s.is_empty())
}

/// The folder a pane's Claude session runs in, or None when it never ran Claude.
pub fn pane_cwd(pane_id: &str) -> Option<String> {
    read_pane_map(pane_id)?.cwd.filter(|s| !s.is_empty())
}

/// The transcript file of a pane's Claude session, or None when it never ran Claude.
pub fn pane_transcript(pane_id: &str) -> Option<String> {
    read_pane_map(pane_id)?
        .transcript_path
        .filter(|s| !s.is_empty())
}

/// Where to relaunch a pane's Claude so `claude --resume` finds its transcript:
/// the first of `candidates` (then the hook's cwd) whose encoded name is the
/// transcript's project folder. None when no candidate matches, so the caller
/// keeps the running Claude instead of relaunching it into "No conversation".
#[tauri::command]
pub fn pane_resume_cwd(pane_id: String, candidates: Vec<String>) -> Option<String> {
    let map = read_pane_map(&pane_id)?;
    let mut all = candidates;
    all.extend(map.cwd.filter(|s| !s.is_empty()));
    resume_cwd(map.transcript_path.as_deref(), all)
}

/// Claude Code names a project folder after the cwd it was launched in, every
/// non-alphanumeric char turned into `-`.
fn project_dir_name(cwd: &str) -> String {
    cwd.trim_end_matches(['/', '\\'])
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// [`pane_resume_cwd`] over explicit inputs (unit-testable). Without a recorded
/// transcript path there is nothing to check against: the first candidate.
fn resume_cwd(transcript: Option<&str>, candidates: Vec<String>) -> Option<String> {
    let dir = transcript
        .and_then(|t| Path::new(t).parent()?.file_name()?.to_str())
        .map(str::to_owned);
    match dir {
        Some(dir) => candidates.into_iter().find(|c| project_dir_name(c) == dir),
        None => candidates.into_iter().next(),
    }
}

/// The file behind a `[Image #n]` tag of a pane's Claude session, or None.
/// Claude Code caches each paste as `<tmp>/claude/<project>/<session>/images/<n>.png`
/// and prints only the tag; the project folder is named after the cwd the
/// session started in, which may have moved since, so it is found by session id.
#[tauri::command(async)]
pub fn pasted_image_path(pane_id: String, n: u32) -> Option<String> {
    let session_id = pane_session_id(pane_id)?;
    let root = std::env::temp_dir().join("claude");
    find_pasted_image(&root, &session_id, n).map(|p| p.to_string_lossy().into_owned())
}

/// Command body over an explicit temp root (unit-testable).
fn find_pasted_image(root: &Path, session_id: &str, n: u32) -> Option<PathBuf> {
    std::fs::read_dir(root)
        .ok()?
        .flatten()
        .map(|project| {
            project
                .path()
                .join(session_id)
                .join("images")
                .join(format!("{n}.png"))
        })
        .find(|p| p.is_file())
}

/// Resolves a pane's transcript from the hook-written map: prefer the exact
/// `transcriptPath`; if it's stale/missing, fall back to a search by session id.
fn transcript_from_pane_map(pane_id: &str) -> Option<PathBuf> {
    let path = dirs::data_local_dir()?
        .join("Arkadia")
        .join("panes")
        .join(format!("{pane_id}.json"));
    let raw = std::fs::read_to_string(&path).ok()?;
    let content = raw.trim_start_matches('\u{feff}');
    let m: PaneMap = serde_json::from_str(content).ok()?;
    if let Some(tp) = m.transcript_path.as_deref().filter(|s| !s.is_empty()) {
        let p = PathBuf::from(tp);
        if p.is_file() {
            return Some(p);
        }
    }
    m.session_id.as_deref().and_then(find_transcript)
}

/// Finds `<session-id>.jsonl` directly under a project dir (depth 2). Sub-agent
/// transcripts live one level deeper, so they're naturally excluded.
fn find_transcript(session_id: &str) -> Option<PathBuf> {
    let root = dirs::home_dir()?.join(".claude").join("projects");
    let fname = format!("{session_id}.jsonl");
    for entry in std::fs::read_dir(&root).ok()?.flatten() {
        let p = entry.path();
        if p.is_dir() {
            let candidate = p.join(&fname);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Returns the full conversation (user prompts + Claude replies) for a pane,
/// oldest first. Each Claude text block is its own message (so replies split
/// around tool calls read as separate bubbles); only consecutive user turns are
/// merged.
///
/// `(async)`: it parses the whole transcript, 100 MB and more for a long
/// session, on every refresh. The reading popup runs one read at a time
/// (`useConversation`), so answers cannot cross.
#[tauri::command(async)]
pub fn read_conversation(
    pane_id: String,
    registry: State<'_, Arc<AgentRegistry>>,
) -> Result<Vec<ConvMessage>, String> {
    // Prefer the exact pane → transcript map written by the hook (unambiguous
    // even with several sessions in one folder); fall back to the cwd-keyed
    // registry mapping for sessions that predate the map.
    let path = transcript_from_pane_map(&pane_id)
        .or_else(|| {
            let uuid = Uuid::parse_str(&pane_id).ok()?;
            let session_id = registry.pane_session_id(uuid)?;
            find_transcript(&session_id)
        })
        .ok_or("no Claude conversation found for this pane yet")?;
    let content = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;

    let mut out: Vec<ConvMessage> = Vec::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(m) = extract(&v) {
            // Claude's separate replies in a row (its text split around tool
            // calls) each stay their own bubble, so they read as distinct
            // messages with a gap between them. Only a rare run of consecutive
            // user turns is merged (one blank line) into a single bubble.
            if let Some(last) = out.last_mut() {
                if last.role == m.role && m.role == "user" {
                    last.text.push_str("\n\n");
                    last.text.push_str(&m.text);
                    continue;
                }
            }
            out.push(m);
        }
    }
    Ok(out)
}

// ─── Structured blocks (modern view) ──────────────────────────────────────
//
// Unlike `read_conversation` (which keeps only the genuine prose), the modern
// view shows *everything* Claude produced — prose, thinking, and tool calls —
// each as its own typed block so the UI can render and filter them. `tool_use`
// and its later `tool_result` are paired (by `tool_use_id`) into one block.

/// A cap on tool input/output text so a single huge read/output can't bloat the
/// IPC payload; the full content still lives in the terminal/transcript.
const TOOL_TEXT_CAP: usize = 6000;

/// One image extracted from the transcript, materialized on disk so the
/// frontend can fetch it lazily (`read_image_bytes`) instead of the delta
/// payload carrying megabytes of base64.
#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct ConvImage {
    /// Absolute path of the cached file (content-addressed, always exists
    /// once emitted).
    pub path: String,
    /// e.g. "image/png" — the frontend uses it for the blob type.
    pub media_type: String,
}

#[derive(Serialize, Clone)]
pub struct ConvBlock {
    /// "user" | "assistant" | "thinking" | "tool".
    pub kind: String,
    /// Markdown text for user/assistant/thinking blocks (cleaned of injected noise).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Tool name (tool blocks only), e.g. "Bash", "Read", "Edit".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    /// Compact JSON of the tool input; the UI derives a one-line summary from it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_input: Option<String>,
    /// The paired tool_result content (text extracted); `None` until it lands.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_output: Option<String>,
    /// Images pasted in this turn (user blocks).
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub images: Vec<ConvImage>,
    /// Images inside the paired tool_result (screenshots, image reads).
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub tool_output_images: Vec<ConvImage>,
    /// ISO-8601 UTC instant of the transcript line this block came from, as
    /// Claude Code wrote it; `None` for a line without a `timestamp`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ts: Option<String>,
}

impl ConvBlock {
    fn text_block(kind: &str, text: String) -> Self {
        Self {
            kind: kind.to_string(),
            text: Some(text),
            tool_name: None,
            tool_input: None,
            tool_output: None,
            images: Vec::new(),
            tool_output_images: Vec::new(),
            ts: None,
        }
    }

    fn tool_block(name: String, input: Option<String>) -> Self {
        Self {
            kind: "tool".to_string(),
            text: None,
            tool_name: Some(name),
            tool_input: input,
            tool_output: None,
            images: Vec::new(),
            tool_output_images: Vec::new(),
            ts: None,
        }
    }
}

// ─── Image cache ────────────────────────────────────────────────────────────

/// Where transcript images are materialized: `%LOCALAPPDATA%/Arkadia/imgcache`.
fn imgcache_dir() -> Option<PathBuf> {
    Some(dirs::data_local_dir()?.join("Arkadia").join("imgcache"))
}

fn ext_for_media_type(mt: &str) -> &'static str {
    match mt {
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        _ => "png",
    }
}

/// Decodes a base64 `image` block, writes it (once) to the content-addressed
/// cache, and returns the reference. Idempotent: the same bytes always land at
/// the same path, so re-parses (generation bumps) cost one `is_file` check.
fn cache_image(dir: &Path, media_type: &str, b64: &str) -> Option<ConvImage> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    let hash = Sha256::digest(&bytes);
    let hex: String = hash.iter().map(|b| format!("{b:02x}")).collect();
    let path = dir.join(format!("{hex}.{}", ext_for_media_type(media_type)));
    // Written whole and flushed before it takes the final (content-addressed)
    // name, so a crash never leaves a torn or empty image there. A failed
    // write that lost a race with another writer of the same content still
    // finds the file.
    if !path.is_file()
        && crate::durable_file::write_whole(&path, &bytes).is_err()
        && !path.is_file()
    {
        return None;
    }
    Some(ConvImage {
        path: path.to_string_lossy().into_owned(),
        media_type: media_type.to_string(),
    })
}

/// Extracts a `{"type":"image","source":{"type":"base64",...}}` block into the
/// cache. `None` for URL sources or decode failures.
fn cache_image_block(block: &Value, img_dir: Option<&Path>) -> Option<ConvImage> {
    let source = block.get("source")?;
    if source.get("type").and_then(Value::as_str) != Some("base64") {
        return None;
    }
    let media_type = source
        .get("media_type")
        .and_then(Value::as_str)
        .unwrap_or("image/png");
    let data = source.get("data").and_then(Value::as_str)?;
    cache_image(img_dir?, media_type, data)
}

/// Deletes imgcache files older than `max_age_days` (plus stray `.tmp-*` from
/// crashed writes). Called once at startup on a background thread.
pub fn prune_imgcache(max_age_days: u64) {
    let Some(dir) = imgcache_dir() else { return };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let max_age = std::time::Duration::from_secs(max_age_days * 24 * 3600);
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_tmp = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.contains(".tmp-"));
        let expired = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > max_age);
        if is_tmp || expired {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// Truncates `s` to `TOOL_TEXT_CAP` chars, appending a marker when cut.
fn cap(s: &str) -> String {
    if s.chars().count() > TOOL_TEXT_CAP {
        let head: String = s.chars().take(TOOL_TEXT_CAP).collect();
        format!("{head}\n… (tronqué)")
    } else {
        s.to_string()
    }
}

/// Extracts displayable text and cached images from a `tool_result` `content`
/// (string or array). A decoded image is dropped from the text (its thumbnail
/// replaces it); a failed decode falls back to the `[image]` placeholder so
/// nothing silently vanishes.
fn tool_result_parts(content: &Value, img_dir: Option<&Path>) -> (String, Vec<ConvImage>) {
    match content {
        Value::String(s) => (s.clone(), Vec::new()),
        Value::Array(arr) => {
            let mut parts = Vec::new();
            let mut images = Vec::new();
            for block in arr {
                match block.get("type").and_then(|x| x.as_str()) {
                    Some("text") => {
                        if let Some(t) = block.get("text").and_then(|x| x.as_str()) {
                            parts.push(t.to_string());
                        }
                    }
                    Some("image") => match cache_image_block(block, img_dir) {
                        Some(img) => images.push(img),
                        None => parts.push("[image]".to_string()),
                    },
                    _ => {}
                }
            }
            (parts.join("\n"), images)
        }
        _ => (String::new(), Vec::new()),
    }
}

/// Appends the typed blocks of one transcript line to `out`. `tool_index` maps a
/// `tool_use_id` to the index of its (already-pushed) tool block so a later
/// `tool_result` can fill `tool_output`. When that pairing mutates a block that
/// was already sent to a client, `dirty_floor` drops to its index so the next
/// delta re-sends from there.
fn append_blocks(
    v: &Value,
    out: &mut Vec<ConvBlock>,
    tool_index: &mut HashMap<String, usize>,
    dirty_floor: &mut usize,
    img_dir: Option<&Path>,
) {
    let Some(typ) = v.get("type").and_then(|x| x.as_str()) else {
        return;
    };
    if typ != "user" && typ != "assistant" {
        return;
    }
    let injected = typ == "user" && is_injected_user_turn(v);
    let Some(content) = v.get("message").and_then(|m| m.get("content")) else {
        return;
    };
    // Every block this line pushes is stamped with the line's instant, so the
    // reading view can show when each message was sent.
    let ts = v
        .get("timestamp")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let first_pushed = out.len();
    match content {
        Value::String(s) => {
            if injected {
                return;
            }
            let cleaned = clean_text(s);
            if !cleaned.is_empty() {
                out.push(ConvBlock::text_block(typ, cleaned));
            }
        }
        Value::Array(arr) => {
            // Index of the first text block this turn pushed, and images pasted
            // in the turn — attached to that block (or to a text-less user
            // block for an image-only paste) after the loop.
            let mut first_text_idx: Option<usize> = None;
            let mut turn_images: Vec<ConvImage> = Vec::new();
            for block in arr {
                match block.get("type").and_then(|x| x.as_str()) {
                    Some("text") if !injected => {
                        if let Some(t) = block.get("text").and_then(|x| x.as_str()) {
                            let cleaned = clean_text(t);
                            if !cleaned.is_empty() {
                                out.push(ConvBlock::text_block(typ, cleaned));
                                first_text_idx.get_or_insert(out.len() - 1);
                            }
                        }
                    }
                    Some("image") if !injected => {
                        if let Some(img) = cache_image_block(block, img_dir) {
                            turn_images.push(img);
                        }
                    }
                    Some("thinking") => {
                        if let Some(t) = block.get("thinking").and_then(|x| x.as_str()) {
                            let cleaned = clean_text(t);
                            if !cleaned.is_empty() {
                                out.push(ConvBlock::text_block("thinking", cleaned));
                            }
                        }
                    }
                    Some("tool_use") => {
                        let name = block
                            .get("name")
                            .and_then(|x| x.as_str())
                            .unwrap_or("tool")
                            .to_string();
                        let input = block.get("input").map(|i| cap(&i.to_string()));
                        out.push(ConvBlock::tool_block(name, input));
                        if let Some(id) = block.get("id").and_then(|x| x.as_str()) {
                            tool_index.insert(id.to_string(), out.len() - 1);
                        }
                    }
                    Some("tool_result") => {
                        if let Some(id) = block.get("tool_use_id").and_then(|x| x.as_str()) {
                            if let Some(&idx) = tool_index.get(id) {
                                let (text, images) = block
                                    .get("content")
                                    .map(|c| tool_result_parts(c, img_dir))
                                    .unwrap_or_default();
                                out[idx].tool_output = Some(cap(&text));
                                out[idx].tool_output_images = images;
                                *dirty_floor = (*dirty_floor).min(idx);
                            }
                        }
                    }
                    _ => {}
                }
            }
            if !turn_images.is_empty() {
                match first_text_idx {
                    Some(idx) => out[idx].images = turn_images,
                    None => {
                        // Image-only paste: a bubble with images and no text.
                        let mut b = ConvBlock::text_block(typ, String::new());
                        b.text = None;
                        b.images = turn_images;
                        out.push(b);
                    }
                }
            }
        }
        _ => {}
    }
    if let Some(ts) = ts {
        for b in &mut out[first_pushed..] {
            b.ts = Some(ts.clone());
        }
    }
}

// ─── Incremental block reads (modern view) ──────────────────────

/// Per-pane incremental parse state for `read_conversation_delta`: the typed
/// blocks parsed so far plus the byte offset they cover, so each refresh only
/// reads and parses what the transcript appended since the previous one.
struct ConvCacheEntry {
    path: PathBuf,
    /// Byte offset consumed so far — always sits right after a `\n`, so the
    /// next read starts at a fresh (complete) JSONL line.
    offset: u64,
    /// Bumped on every cache reset (new transcript, truncated file) so a
    /// client holding blocks from the old state knows to drop them.
    generation: u64,
    blocks: Vec<ConvBlock>,
    tool_index: HashMap<String, usize>,
    /// Smallest block index mutated (tool_result pairing) since the last
    /// delta was served; the next delta re-sends from here.
    dirty_floor: usize,
    /// Working directory of the latest line that carried one — what relative
    /// paths in the conversation (`.screenshots/x.png`) are relative to.
    cwd: Option<String>,
}

impl ConvCacheEntry {
    fn new(path: PathBuf, generation: u64) -> Self {
        Self {
            path,
            offset: 0,
            generation,
            blocks: Vec::new(),
            tool_index: HashMap::new(),
            dirty_floor: 0,
            cwd: None,
        }
    }
}

/// One cached parse, locked on its own: a read holds it for the whole parse,
/// and the map's lock only for the lookup.
type SharedEntry = Arc<std::sync::Mutex<ConvCacheEntry>>;

/// Managed map pane-id → incremental parse state. An eviction during a parse
/// really drops the entry (the parse finishes on its own handle and nothing
/// puts it back), and two readers of one entry take turns instead of each
/// re-parsing the transcript from zero.
#[derive(Default)]
pub struct ConvCacheMap(std::sync::Mutex<ConvCache>);

#[derive(Default)]
struct ConvCache {
    entries: HashMap<String, SharedEntry>,
    /// Owners that are gone — a closed pane's key, a disconnected phone's
    /// `phone:<id>:` prefix. A read sent just before must not create their
    /// entry again: nothing would ever evict it. Ids are never reused.
    gone: std::collections::HashSet<String>,
}

impl ConvCache {
    fn is_gone(&self, key: &str) -> bool {
        self.gone.contains(key)
            || self
                .gone
                .iter()
                .any(|g| g.ends_with(':') && key.starts_with(g.as_str()))
    }
}

/// One incremental response: the client keeps its first `base` blocks and
/// appends `blocks` after them (`base` = 0 replaces everything).
#[derive(Serialize)]
pub struct ConvDelta {
    pub generation: u64,
    pub base: usize,
    pub blocks: Vec<ConvBlock>,
    /// Claude session id of the transcript (the JSONL file stem), so the
    /// frontend can ignore `agent-state-changed` events for other sessions.
    #[serde(rename = "sessionId")]
    pub session_id: Option<String>,
    /// The session's working directory, for resolving relative paths.
    pub cwd: Option<String>,
}

/// Drops a pane's cached parse state (its terminal closed), for good.
pub fn evict_conversation_cache(cache: &ConvCacheMap, pane_id: &str) {
    if let Ok(mut cache) = cache.0.lock() {
        cache.entries.remove(pane_id);
        cache.gone.insert(pane_id.to_string());
    }
}

/// Incremental variant of the old full-file read for the modern view: returns
/// every typed block (prose, thinking, tool calls paired with their results),
/// oldest first, but only reads/parses the bytes appended since the last call.
/// `generation`/`have` describe what the client already holds (0/0 = nothing).
///
/// `(async)`: the first call on a pane parses the whole transcript (100 MB and
/// more for a long session), and the image gallery makes that call on a click.
/// Each cache entry has its own lock, so concurrent reads stay consistent.
#[tauri::command(async)]
pub fn read_conversation_delta(
    pane_id: String,
    generation: u64,
    have: usize,
    cache: State<'_, ConvCacheMap>,
) -> Result<ConvDelta, String> {
    // Only the exact pane→transcript map (written by the hook on this pane's first
    // turn). No cwd-based fallback on purpose: a brand-new Claude tab (or a plain
    // shell) has no map yet, so this returns nothing instead of grabbing a
    // *neighbouring* session's transcript — which would otherwise surface the
    // previous tab's conversation until the new pane sends its first message.
    let path = transcript_from_pane_map(&pane_id)
        .ok_or("no Claude conversation found for this pane yet")?;
    delta_from_path(&cache, &pane_id, path, generation, have)
}

/// Same incremental read, for a transcript that belongs to no live pane — the
/// sessions overlay reading an arbitrary conversation off disk. Only one such
/// transcript is kept parsed at a time: the blocks of a 90 MB session would
/// otherwise pile up in memory as the user browses the list.
///
/// `(async)` because the first call on a session parses the whole file (up to
/// tens of MB), which would otherwise block the main thread — unlike the pane
/// variant, which only ever digests the bytes appended since its last call.
#[tauri::command(async)]
pub fn read_transcript_delta(
    session_id: String,
    path: String,
    generation: u64,
    have: usize,
    cache: State<'_, ConvCacheMap>,
) -> Result<ConvDelta, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("transcript introuvable".into());
    }
    let key = format!("{TRANSCRIPT_KEY_PREFIX}{session_id}");
    if let Ok(mut cache) = cache.0.lock() {
        cache
            .entries
            .retain(|k, _| !k.starts_with(TRANSCRIPT_KEY_PREFIX) || k == &key);
    }
    delta_from_path(&cache, &key, p, generation, have)
}

/// Namespaces overlay reads inside the pane-keyed cache (pane ids are UUIDs, so
/// the prefix can't collide) and makes them easy to evict as a group.
const TRANSCRIPT_KEY_PREFIX: &str = "transcript:";

/// Same, for the phone companion: one entry per phone and pane.
const PHONE_KEY_PREFIX: &str = "phone:";

/// A phone's read of a pane's conversation. It gets its own cache entry: two
/// readers of one entry split its deltas (`dirty_floor`), and the desktop view
/// would then miss updates to blocks it already shows.
pub(crate) fn read_conversation_delta_for_phone(
    cache: &ConvCacheMap,
    phone: u64,
    pane_id: &str,
    generation: u64,
    have: usize,
) -> Result<ConvDelta, String> {
    let path = transcript_from_pane_map(pane_id)
        .ok_or("no Claude conversation found for this pane yet")?;
    // One parsed conversation per phone: the one it shows now.
    evict_phone_cache(cache, phone, Some(pane_id));
    delta_from_path(cache, &phone_key(phone, pane_id), path, generation, have)
}

fn phone_key(phone: u64, pane_id: &str) -> String {
    format!("{PHONE_KEY_PREFIX}{phone}:{pane_id}")
}

/// Drops what a phone had parsed, but for `keep` (the pane it shows now).
/// Without `keep` the phone is gone, and so is anything it could still read.
pub(crate) fn evict_phone_cache(cache: &ConvCacheMap, phone: u64, keep: Option<&str>) {
    let prefix = format!("{PHONE_KEY_PREFIX}{phone}:");
    let kept = keep.map(|pane| phone_key(phone, pane));
    if let Ok(mut cache) = cache.0.lock() {
        cache
            .entries
            .retain(|k, _| !k.starts_with(&prefix) || Some(k) == kept.as_ref());
        if keep.is_none() {
            cache.gone.insert(prefix);
        }
    }
}

/// Drops the overlay's parsed transcript (it closed) — panes keep theirs.
#[tauri::command]
pub fn evict_transcript_cache(cache: State<'_, ConvCacheMap>) {
    if let Ok(mut cache) = cache.0.lock() {
        cache
            .entries
            .retain(|k, _| !k.starts_with(TRANSCRIPT_KEY_PREFIX));
    }
}

/// Serves an image file's raw bytes over IPC (no base64/JSON inflation). Used
/// for cached transcript images AND on-disk image paths mentioned in messages;
/// its error is the graceful "not there / not an image" signal for the latter.
///
/// `async` so the read runs off the main thread: a screen full of thumbnails
/// fires these concurrently, and a sync command would serialize them all onto
/// the thread that also has to paint.
#[tauri::command(async)]
pub fn read_image_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    image_bytes(&path).map(tauri::ipc::Response::new)
}

/// `read_image_bytes`' body, also behind the phone companion's `/image`.
pub(crate) fn image_bytes(path: &str) -> Result<Vec<u8>, String> {
    const ALLOWED: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"];
    const MAX_BYTES: u64 = 25 * 1024 * 1024;
    // Checked before any disk access: a network path would make the PC sign
    // in to another machine just to look the file up.
    let file = local_file(path).ok_or("not a local path")?;
    let p = file.as_path();
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .ok_or("not an image path")?;
    if !ALLOWED.contains(&ext.as_str()) {
        return Err("not an allowed image type".into());
    }
    let meta = std::fs::metadata(p).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("not a file".into());
    }
    if meta.len() > MAX_BYTES {
        return Err("image too large".into());
    }
    std::fs::read(p).map_err(|e| e.to_string())
}

/// Command body, path already resolved (unit-testable without the pane map).
fn delta_from_path(
    cache: &ConvCacheMap,
    pane_id: &str,
    path: PathBuf,
    generation: u64,
    have: usize,
) -> Result<ConvDelta, String> {
    // The map's lock is only held for the lookup: a phone opening a long
    // conversation never stalls another pane's read.
    let shared = {
        let mut cache = cache.0.lock().map_err(|e| e.to_string())?;
        if cache.is_gone(pane_id) {
            return Err("this conversation's reader is gone".into());
        }
        cache
            .entries
            .entry(pane_id.to_string())
            .or_insert_with(|| {
                Arc::new(std::sync::Mutex::new(ConvCacheEntry::new(path.clone(), 1)))
            })
            .clone()
    };
    let mut entry = shared.lock().unwrap_or_else(|poisoned| {
        // A parse panicked halfway: start this entry over rather than append
        // to a half-updated state, once — the next reads find it healthy.
        shared.clear_poison();
        let mut entry = poisoned.into_inner();
        *entry = ConvCacheEntry::new(path.clone(), entry.generation + 1);
        entry
    });
    advance(&mut entry, &path, generation, have)
}

/// Reads what was appended to `path` into `entry` and returns the delta for
/// a client holding `generation`/`have`.
fn advance(
    entry: &mut ConvCacheEntry,
    path: &Path,
    generation: u64,
    have: usize,
) -> Result<ConvDelta, String> {
    let path = path.to_path_buf();
    // New transcript for this pane (fresh session / resume): start over.
    if entry.path != path {
        *entry = ConvCacheEntry::new(path.clone(), entry.generation + 1);
    }
    let file_len = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
    // Shrunk file = rewritten/truncated transcript: our offset is meaningless.
    if file_len < entry.offset {
        *entry = ConvCacheEntry::new(path.clone(), entry.generation + 1);
    }
    // Nothing parsed yet: no reader can hold blocks of this entry.
    let fresh = entry.offset == 0;

    if file_len > entry.offset {
        use std::io::{Read, Seek, SeekFrom};
        let mut f = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        f.seek(SeekFrom::Start(entry.offset))
            .map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        // Consume only complete lines; a partially-written trailing line is
        // left for the next refresh (its bytes stay before `offset`).
        let consumed = buf
            .iter()
            .rposition(|&b| b == b'\n')
            .map(|i| i + 1)
            .unwrap_or(0);
        let text = String::from_utf8_lossy(&buf[..consumed]);
        let img_dir = imgcache_dir();
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if let Some(cwd) = v.get("cwd").and_then(Value::as_str) {
                if !cwd.is_empty() {
                    entry.cwd = Some(cwd.to_string());
                }
            }
            append_blocks(
                &v,
                &mut entry.blocks,
                &mut entry.tool_index,
                &mut entry.dirty_floor,
                img_dir.as_deref(),
            );
        }
        entry.offset += consumed as u64;
    }

    let base = if generation == entry.generation {
        have.min(entry.dirty_floor).min(entry.blocks.len())
    } else {
        0
    };
    let blocks = entry.blocks[base..].to_vec();
    // Only the reader that holds this generation consumes the pending
    // mutations. A full read for anyone else (the image gallery) leaves them
    // for it: consuming them there lost a tool's result in the modern view.
    if generation == entry.generation || fresh {
        entry.dirty_floor = entry.blocks.len();
    }
    Ok(ConvDelta {
        generation: entry.generation,
        base,
        blocks,
        session_id: path
            .file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.to_string()),
        cwd: entry.cwd.clone(),
    })
}

// ─── Last code block (input-rail copy button) ───────────────────

/// How much of the transcript's tail the rail's copy button scans. A megabyte
/// covers many turns; going further would mean re-reading tens of megabytes on
/// every click to reach a block that is long out of sight anyway.
const TAIL_SCAN_BYTES: u64 = 1024 * 1024;

/// `(fence char, run length)` when `line` (already left-trimmed) opens or closes
/// a fenced block — three or more backticks/tildes.
fn fence_marker(line: &str) -> Option<(char, usize)> {
    let ch = line.chars().next().filter(|c| *c == '`' || *c == '~')?;
    let len = line.chars().take_while(|c| *c == ch).count();
    (len >= 3).then_some((ch, len))
}

/// The content of the last fenced code block in `text` (fence lines excluded),
/// or `None`. A closing fence repeats the opener's character at least as many
/// times and carries nothing else; an unclosed fence runs to the end of the
/// text, as CommonMark (and therefore the modern view) renders it.
fn last_fenced_block(text: &str) -> Option<String> {
    let mut last: Option<String> = None;
    let mut open: Option<(char, usize)> = None;
    let mut buf: Vec<&str> = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim_start();
        let fence = fence_marker(trimmed);
        match open {
            None => {
                if let Some(f) = fence {
                    open = Some(f);
                    buf.clear();
                }
            }
            Some((ch, len)) => {
                let closes = fence.is_some_and(|(fch, flen)| {
                    fch == ch && flen >= len && trimmed.trim_end().chars().all(|c| c == ch)
                });
                if closes {
                    last = Some(buf.join("\n"));
                    open = None;
                } else {
                    buf.push(line);
                }
            }
        }
    }
    if open.is_some() {
        last = Some(buf.join("\n"));
    }
    last.map(|s| s.trim_end().to_string())
        .filter(|s| !s.trim().is_empty())
}

/// The prose of an assistant turn: its `text` blocks, cleaned and joined.
/// `thinking` and `tool_use` payloads are left out on purpose — they are the
/// blocks the modern view hides behind its filters.
fn assistant_prose(content: &Value) -> String {
    match content {
        Value::String(s) => clean_text(s),
        Value::Array(arr) => arr
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .map(clean_text)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n"),
        _ => String::new(),
    }
}

/// Walks the transcript lines backwards and returns the last fenced code block
/// Claude wrote in prose — the user's own messages, thinking and tool cards are
/// skipped, matching what the modern view shows with its default filters.
fn last_assistant_code_block(jsonl: &str) -> Option<String> {
    for line in jsonl.lines().rev() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if v.get("type").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(content) = v.get("message").and_then(|m| m.get("content")) else {
            continue;
        };
        if let Some(code) = last_fenced_block(&assistant_prose(content)) {
            return Some(code);
        }
    }
    None
}

/// The last `max` bytes of `path`, starting at the first complete line: we seek
/// into the middle of the file, so the line we land on is usually half a JSON
/// object and has to go.
fn read_tail(path: &Path, max: u64) -> Result<String, String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let start = len.saturating_sub(max);
    f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&buf).into_owned();
    if start == 0 {
        return Ok(text);
    }
    Ok(match text.find('\n') {
        Some(i) => text[i + 1..].to_string(),
        None => String::new(),
    })
}

/// The last code block Claude wrote in this pane's conversation, for the input
/// rail's copy button — the modern view's fence-copy without opening it.
///
/// Deliberately does NOT go through `ConvCacheMap`: that cache resets its dirty
/// floor for whoever asks last, so querying it from a second client could make
/// the modern view miss an update. `Ok(None)` = nothing in the scanned tail.
///
/// `(async)` because it reads up to a megabyte off disk, which has no business
/// on the thread that paints.
#[tauri::command(async)]
pub fn read_last_code_block(pane_id: String) -> Result<Option<String>, String> {
    let path = transcript_from_pane_map(&pane_id)
        .ok_or("no Claude conversation found for this pane yet")?;
    let tail = read_tail(&path, TAIL_SCAN_BYTES)?;
    Ok(last_assistant_code_block(&tail))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_jsonl(name: &str, content: &str) -> PathBuf {
        let path =
            std::env::temp_dir().join(format!("arkadia-conv-{name}-{}.jsonl", Uuid::new_v4()));
        std::fs::write(&path, content).unwrap();
        path
    }

    const USER_LINE: &str = r#"{"type":"user","message":{"role":"user","content":"salut"}}"#;
    const TOOL_LINE: &str = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}"#;
    const RESULT_LINE: &str = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#;

    #[test]
    fn resume_cwd_picks_the_folder_the_transcript_lives_under() {
        // Native paths: the transcript path is split with the OS separator.
        let (repo, sub, other, folder) = if cfg!(windows) {
            (r"C:\repo", r"C:\repo\sub\", r"C:\other", "C--repo-sub")
        } else {
            ("/repo", "/repo/sub/", "/other", "-repo-sub")
        };
        let t = Path::new("projects").join(folder).join("abc.jsonl");
        let t = t.to_str().unwrap();
        let cands = vec![repo.to_string(), sub.to_string()];
        assert_eq!(resume_cwd(Some(t), cands).as_deref(), Some(sub));
        assert_eq!(resume_cwd(Some(t), vec![other.to_string()]), None);
        assert_eq!(
            resume_cwd(None, vec![repo.to_string()]).as_deref(),
            Some(repo)
        );
    }

    #[test]
    fn delta_appends_only_new_lines() {
        let cache = ConvCacheMap::default();
        let path = tmp_jsonl("append", &format!("{USER_LINE}\n"));

        let d1 = delta_from_path(&cache, "p1", path.clone(), 0, 0).unwrap();
        assert_eq!(d1.base, 0);
        assert_eq!(d1.blocks.len(), 1);

        // Append a tool call; the next delta only carries the new block.
        let mut content = std::fs::read_to_string(&path).unwrap();
        content.push_str(&format!("{TOOL_LINE}\n"));
        std::fs::write(&path, &content).unwrap();

        let d2 = delta_from_path(&cache, "p1", path.clone(), d1.generation, 1).unwrap();
        assert_eq!(d2.generation, d1.generation);
        assert_eq!(d2.base, 1);
        assert_eq!(d2.blocks.len(), 1);
        assert_eq!(d2.blocks[0].kind, "tool");
        std::fs::remove_file(&path).ok();
    }

    /// The phone reads the desktop's pane too: if it shared the desktop's
    /// cache entry, its read would mark the mutated block as delivered and
    /// the desktop would never get the tool's result.
    #[test]
    fn a_phone_read_leaves_the_desktop_delta_intact() {
        let cache = ConvCacheMap::default();
        let path = tmp_jsonl("phone", &format!("{USER_LINE}\n{TOOL_LINE}\n"));
        let d1 = delta_from_path(&cache, "p1", path.clone(), 0, 0).unwrap();

        let mut content = std::fs::read_to_string(&path).unwrap();
        content.push_str(&format!("{RESULT_LINE}\n"));
        std::fs::write(&path, &content).unwrap();
        delta_from_path(&cache, &phone_key(7, "p1"), path.clone(), 0, 0).unwrap();

        let d2 = delta_from_path(&cache, "p1", path.clone(), d1.generation, 2).unwrap();
        assert_eq!(d2.base, 1);
        assert_eq!(d2.blocks[0].tool_output.as_deref(), Some("ok"));

        evict_phone_cache(&cache, 7, None);
        let keys: Vec<String> = cache.0.lock().unwrap().entries.keys().cloned().collect();
        assert_eq!(keys, ["p1"]);
        std::fs::remove_file(&path).ok();
    }

    /// The image gallery reads the pane's whole conversation from scratch: it
    /// must not take the tool result the modern view is still owed.
    #[test]
    fn a_full_read_leaves_the_view_its_pending_tool_result() {
        let cache = ConvCacheMap::default();
        let path = tmp_jsonl("gallery", &format!("{USER_LINE}\n{TOOL_LINE}\n"));
        let d1 = delta_from_path(&cache, "p1", path.clone(), 0, 0).unwrap();

        let mut content = std::fs::read_to_string(&path).unwrap();
        content.push_str(&format!("{RESULT_LINE}\n"));
        std::fs::write(&path, &content).unwrap();
        let gallery = delta_from_path(&cache, "p1", path.clone(), 0, 0).unwrap();
        assert_eq!(gallery.base, 0);

        let d2 = delta_from_path(&cache, "p1", path.clone(), d1.generation, 2).unwrap();
        assert_eq!(d2.base, 1);
        assert_eq!(d2.blocks[0].tool_output.as_deref(), Some("ok"));
        std::fs::remove_file(&path).ok();
    }

    /// An eviction that lands while a read holds the entry must stick.
    #[test]
    fn an_entry_evicted_during_a_read_is_not_put_back() {
        let cache = ConvCacheMap::default();
        let path = tmp_jsonl("evict", &format!("{USER_LINE}\n"));
        delta_from_path(&cache, "p1", path.clone(), 0, 0).unwrap();
        let held = cache.0.lock().unwrap().entries.get("p1").cloned().unwrap();
        let reading = held.lock().unwrap();
        evict_conversation_cache(&cache, "p1");
        drop(reading);
        assert!(cache.0.lock().unwrap().entries.is_empty());
        std::fs::remove_file(&path).ok();
    }

    /// A read sent just before its pane closed must not bring the entry back.
    #[test]
    fn a_closed_pane_gets_no_entry_back() {
        let cache = ConvCacheMap::default();
        let path = tmp_jsonl("closed", &format!("{USER_LINE}\n"));
        evict_conversation_cache(&cache, "p1");
        assert!(delta_from_path(&cache, "p1", path.clone(), 0, 0).is_err());
        evict_phone_cache(&cache, 7, None);
        assert!(delta_from_path(&cache, &phone_key(7, "p2"), path.clone(), 0, 0).is_err());
        assert!(delta_from_path(&cache, "p2", path.clone(), 0, 0).is_ok());
        assert_eq!(cache.0.lock().unwrap().entries.len(), 1);
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn delta_resends_mutated_tool_block() {
        let cache = ConvCacheMap::default();
        let path = tmp_jsonl("mutate", &format!("{USER_LINE}\n{TOOL_LINE}\n"));

        let d1 = delta_from_path(&cache, "p1", path.clone(), 0, 0).unwrap();
        assert_eq!(d1.blocks.len(), 2);
        assert!(d1.blocks[1].tool_output.is_none());

        // The tool_result lands later and mutates block #1 (already sent):
        // the delta must re-send from index 1, not just append.
        let mut content = std::fs::read_to_string(&path).unwrap();
        content.push_str(&format!("{RESULT_LINE}\n"));
        std::fs::write(&path, &content).unwrap();

        let d2 = delta_from_path(&cache, "p1", path.clone(), d1.generation, 2).unwrap();
        assert_eq!(d2.base, 1);
        assert_eq!(d2.blocks.len(), 1);
        assert_eq!(d2.blocks[0].tool_output.as_deref(), Some("ok"));
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn delta_reports_latest_cwd() {
        let cache = ConvCacheMap::default();
        let line = |cwd: &str| {
            format!(
                r#"{{"type":"user","cwd":"{cwd}","message":{{"role":"user","content":"salut"}}}}"#
            )
        };
        let path = tmp_jsonl(
            "cwd",
            // JSON-escaped backslashes: the lines hold `C:\\a`, i.e. `C:\a`.
            &format!("{}\n{}\n", line("C:\\\\a"), line("C:\\\\b")),
        );
        let d = delta_from_path(&cache, "p1", path.clone(), 0, 0).unwrap();
        assert_eq!(d.cwd.as_deref(), Some("C:\\b"));
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn delta_ignores_partial_trailing_line() {
        let cache = ConvCacheMap::default();
        // No trailing \n on the second line: it's still being written.
        let path = tmp_jsonl("partial", &format!("{USER_LINE}\n{}", &TOOL_LINE[..40]));

        let d1 = delta_from_path(&cache, "p1", path.clone(), 0, 0).unwrap();
        assert_eq!(d1.blocks.len(), 1);

        // The writer finishes the line: the whole tool block arrives intact.
        let mut content = format!("{USER_LINE}\n{TOOL_LINE}\n");
        std::fs::write(&path, &mut content).unwrap();
        let d2 = delta_from_path(&cache, "p1", path.clone(), d1.generation, 1).unwrap();
        assert_eq!(d2.base, 1);
        assert_eq!(d2.blocks[0].kind, "tool");
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn delta_truncated_file_bumps_generation_and_resends_all() {
        let cache = ConvCacheMap::default();
        let path = tmp_jsonl("trunc", &format!("{USER_LINE}\n{TOOL_LINE}\n"));
        let d1 = delta_from_path(&cache, "p1", path.clone(), 0, 0).unwrap();

        // Rewritten shorter (session restart): generation bumps, full resend.
        std::fs::write(&path, format!("{USER_LINE}\n")).unwrap();
        let d2 = delta_from_path(&cache, "p1", path.clone(), d1.generation, 2).unwrap();
        assert_ne!(d2.generation, d1.generation);
        assert_eq!(d2.base, 0);
        assert_eq!(d2.blocks.len(), 1);
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn strips_injected_tags() {
        let t = clean_text("vrai prompt <system-reminder>bla\nbla</system-reminder> suite");
        assert_eq!(t, "vrai prompt  suite");
    }

    #[test]
    fn user_string_content_is_a_message() {
        let v: Value =
            serde_json::from_str(r#"{"type":"user","message":{"role":"user","content":"salut"}}"#)
                .unwrap();
        assert_eq!(extract(&v).unwrap().text, "salut");
    }

    #[test]
    fn assistant_text_blocks_only() {
        let v: Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"voici"},{"type":"tool_use","name":"Bash","input":{}}]}}"#,
        )
        .unwrap();
        assert_eq!(extract(&v).unwrap().text, "voici");
    }

    #[test]
    fn exit_plan_mode_plan_is_surfaced() {
        let v: Value = serde_json::from_str(
            r##"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"J'appelle ExitPlanMode :"},{"type":"tool_use","name":"ExitPlanMode","input":{"plan":"# Plan\n\n1. Step one"}}]}}"##,
        )
        .unwrap();
        let m = extract(&v).unwrap();
        assert_eq!(
            m.text,
            "J'appelle ExitPlanMode :\n\n**Here is Claude's plan:**\n\n# Plan\n\n1. Step one"
        );
    }

    #[test]
    fn other_tool_calls_are_still_dropped() {
        let v: Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","input":{"command":"ls"}}]}}"#,
        )
        .unwrap();
        assert!(extract(&v).is_none());
    }

    #[test]
    fn task_notification_only_turn_is_not_a_message() {
        // Background-task notifications are injected as plain user turns
        // (no isMeta flag) — the tag strip must make them vanish entirely.
        let v: Value = serde_json::from_str(
            r#"{"type":"user","message":{"role":"user","content":"<task-notification> <task-id>borasn00c</task-id> <output>done</output> </task-notification>"}}"#,
        )
        .unwrap();
        assert!(extract(&v).is_none());

        // Real-world shape: the turn *starts* with the notification and a
        // <system-reminder> follows — both strip, leaving nothing to render.
        let v: Value = serde_json::from_str(
            r#"{"type":"user","message":{"role":"user","content":"<task-notification>\n<task-id>b1</task-id>\n<output>long output here</output>\n</task-notification>\n<system-reminder>\nBackground review feedback\n</system-reminder>"}}"#,
        )
        .unwrap();
        assert!(extract(&v).is_none());
    }

    #[test]
    fn meta_user_turn_is_not_a_message() {
        // Skill contents injected by the Skill tool arrive as a user turn with
        // isMeta: true — they must not render as a user bubble.
        let v: Value = serde_json::from_str(
            r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"Base directory for this skill: C:\\skills\\brainstorming"}}"#,
        )
        .unwrap();
        assert!(extract(&v).is_none());
    }

    #[test]
    fn blocks_skip_meta_user_turns() {
        let mut out = Vec::new();
        let mut idx = HashMap::new();
        let string_form: Value = serde_json::from_str(
            r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"Base directory for this skill: X"}}"#,
        )
        .unwrap();
        let array_form: Value = serde_json::from_str(
            r#"{"type":"user","isMeta":true,"message":{"role":"user","content":[{"type":"text","text":"[Image: source: cache/2.png]"}]}}"#,
        )
        .unwrap();
        append_blocks(&string_form, &mut out, &mut idx, &mut 0, None);
        append_blocks(&array_form, &mut out, &mut idx, &mut 0, None);
        assert!(out.is_empty());
    }

    #[test]
    fn tool_result_only_user_turn_is_skipped() {
        let v: Value = serde_json::from_str(
            r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"out"}]}}"#,
        )
        .unwrap();
        assert!(extract(&v).is_none());
    }

    #[test]
    fn blocks_pair_tool_use_with_its_result() {
        let mut out = Vec::new();
        let mut idx = HashMap::new();
        let call: Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}"#,
        )
        .unwrap();
        let result: Value = serde_json::from_str(
            r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"file.txt"}]}}"#,
        )
        .unwrap();
        append_blocks(&call, &mut out, &mut idx, &mut 0, None);
        append_blocks(&result, &mut out, &mut idx, &mut 0, None);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, "tool");
        assert_eq!(out[0].tool_name.as_deref(), Some("Bash"));
        assert_eq!(out[0].tool_output.as_deref(), Some("file.txt"));
    }

    #[test]
    fn blocks_keep_thinking_and_text_in_order() {
        let mut out = Vec::new();
        let mut idx = HashMap::new();
        let v: Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"hi"}]}}"#,
        )
        .unwrap();
        append_blocks(&v, &mut out, &mut idx, &mut 0, None);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].kind, "thinking");
        assert_eq!(out[0].text.as_deref(), Some("hmm"));
        assert_eq!(out[1].kind, "assistant");
        assert_eq!(out[1].text.as_deref(), Some("hi"));
    }

    #[test]
    fn blocks_extract_array_tool_result_text() {
        let v: Value = serde_json::from_str(
            r#"[{"type":"text","text":"line one"},{"type":"image"},{"type":"text","text":"line two"}]"#,
        )
        .unwrap();
        // A source-less image block can't be cached → placeholder fallback.
        let (text, images) = tool_result_parts(&v, None);
        assert_eq!(text, "line one\n[image]\nline two");
        assert!(images.is_empty());
    }

    // 1x1 transparent PNG.
    const PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

    fn tmp_img_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("arkadia-imgcache-{name}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn user_image_block_is_cached_and_attached() {
        let dir = tmp_img_dir("user");
        let mut out = Vec::new();
        let mut idx = HashMap::new();
        let v: Value = serde_json::from_str(&format!(
            r#"{{"type":"user","message":{{"role":"user","content":[{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{PNG_B64}"}}}},{{"type":"text","text":"regarde"}}]}}}}"#,
        ))
        .unwrap();
        append_blocks(&v, &mut out, &mut idx, &mut 0, Some(&dir));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, "user");
        assert_eq!(out[0].text.as_deref(), Some("regarde"));
        assert_eq!(out[0].images.len(), 1);
        assert!(Path::new(&out[0].images[0].path).is_file());
        assert_eq!(out[0].images[0].media_type, "image/png");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn image_only_user_turn_becomes_image_block() {
        let dir = tmp_img_dir("only");
        let mut out = Vec::new();
        let mut idx = HashMap::new();
        let v: Value = serde_json::from_str(&format!(
            r#"{{"type":"user","message":{{"role":"user","content":[{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{PNG_B64}"}}}}]}}}}"#,
        ))
        .unwrap();
        append_blocks(&v, &mut out, &mut idx, &mut 0, Some(&dir));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, "user");
        assert!(out[0].text.is_none());
        assert_eq!(out[0].images.len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn tool_result_image_lands_without_placeholder() {
        let dir = tmp_img_dir("result");
        let mut out = Vec::new();
        let mut idx = HashMap::new();
        let mut floor = 5usize;
        let call: Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"a.png"}}]}}"#,
        )
        .unwrap();
        let result: Value = serde_json::from_str(&format!(
            r#"{{"type":"user","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"t1","content":[{{"type":"text","text":"read ok"}},{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{PNG_B64}"}}}}]}}]}}}}"#,
        ))
        .unwrap();
        append_blocks(&call, &mut out, &mut idx, &mut floor, Some(&dir));
        append_blocks(&result, &mut out, &mut idx, &mut floor, Some(&dir));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].tool_output.as_deref(), Some("read ok"));
        assert_eq!(out[0].tool_output_images.len(), 1);
        // The mutation dropped the dirty floor so the block is re-sent.
        assert_eq!(floor, 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn pasted_image_is_found_by_session_whatever_the_project_folder() {
        let root = tempfile::tempdir().unwrap();
        let images = root.path().join("C--old-cwd").join("sess-1").join("images");
        std::fs::create_dir_all(&images).unwrap();
        std::fs::create_dir_all(root.path().join("C--other").join("sess-2")).unwrap();
        std::fs::write(images.join("3.png"), b"png").unwrap();
        assert_eq!(
            find_pasted_image(root.path(), "sess-1", 3),
            Some(images.join("3.png"))
        );
        assert_eq!(find_pasted_image(root.path(), "sess-1", 4), None);
        assert_eq!(find_pasted_image(root.path(), "sess-2", 3), None);
        assert_eq!(
            find_pasted_image(&root.path().join("missing"), "sess-1", 3),
            None
        );
    }

    #[test]
    fn cache_image_is_idempotent() {
        let dir = tmp_img_dir("idem");
        let a = cache_image(&dir, "image/png", PNG_B64).unwrap();
        let b = cache_image(&dir, "image/png", PNG_B64).unwrap();
        assert_eq!(a, b);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn undecodable_image_falls_back_to_placeholder() {
        let dir = tmp_img_dir("bad");
        let v: Value = serde_json::from_str(
            r#"[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"%%%not-base64%%%"}}]"#,
        )
        .unwrap();
        let (text, images) = tool_result_parts(&v, Some(&dir));
        assert_eq!(text, "[image]");
        assert!(images.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn read_image_bytes_rejects_bad_paths() {
        assert!(read_image_bytes("C:\\x\\tool.exe".into()).is_err());
        assert!(read_image_bytes("C:\\x\\noext".into()).is_err());
        assert!(read_image_bytes("C:\\definitely\\missing.png".into()).is_err());
    }

    #[test]
    fn image_bytes_never_looks_up_a_network_path() {
        // A rooted path is a local one on macOS: `/\server` is a folder there.
        let paths: &[&str] = if cfg!(windows) {
            &["\\\\server\\share\\x.png", "/\\server\\share\\x.png"]
        } else {
            &["//server/share/x.png", "/net/server/share/x.png"]
        };
        for path in paths {
            assert_eq!(image_bytes(path), Err("not a local path".into()), "{path}");
        }
    }

    // ─── last code block ───

    #[test]
    fn fenced_block_takes_the_last_one() {
        let text =
            "intro\n```sh\nnpm run dev\n```\nentre\n```ts\nconst a = 1;\nconst b = 2;\n```\nfin";
        assert_eq!(
            last_fenced_block(text).as_deref(),
            Some("const a = 1;\nconst b = 2;")
        );
    }

    #[test]
    fn fenced_block_keeps_inner_shorter_fences() {
        // A ```` fence quoting markdown that itself contains a ``` block: the
        // inner run is shorter, so it must not close the outer one.
        let text = "````md\ntexte\n```js\nx\n```\nfin\n````";
        assert_eq!(
            last_fenced_block(text).as_deref(),
            Some("texte\n```js\nx\n```\nfin")
        );
    }

    #[test]
    fn unclosed_fence_runs_to_the_end() {
        assert_eq!(
            last_fenced_block("bla\n```py\nprint(1)\nprint(2)").as_deref(),
            Some("print(1)\nprint(2)")
        );
    }

    #[test]
    fn no_fence_and_empty_fence_yield_nothing() {
        assert!(last_fenced_block("juste de la prose `inline`").is_none());
        assert!(last_fenced_block("```\n\n```").is_none());
    }

    #[test]
    fn last_code_block_skips_user_thinking_and_tools() {
        let jsonl = [
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"voici\n```sh\nold\n```"}]}}"#,
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"et puis\n```sh\ncargo test\n```"}]}}"#,
            // Everything below must be ignored, so `cargo test` stays the answer.
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"```sh\npensee\n```"}]}}"#,
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t9","name":"Bash","input":{"command":"```sh\noutil\n```"}}]}}"#,
            r#"{"type":"user","message":{"role":"user","content":"moi\n```sh\nmoi\n```"}}"#,
        ]
        .join("\n");
        assert_eq!(
            last_assistant_code_block(&jsonl).as_deref(),
            Some("cargo test")
        );
    }

    #[test]
    fn last_code_block_is_none_without_any_fence() {
        let jsonl = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"pas de code ici"}]}}"#;
        assert!(last_assistant_code_block(jsonl).is_none());
    }

    #[test]
    fn tail_starts_at_a_complete_line() {
        let path = tmp_jsonl("tail", "premiere ligne coupee\ndeuxieme\ntroisieme\n");
        // A window smaller than the file lands mid-line: that half line goes.
        let tail = read_tail(&path, 20).unwrap();
        assert!(!tail.contains("premiere"));
        assert!(tail.contains("troisieme"));
        // A window larger than the file keeps everything.
        assert!(read_tail(&path, 10_000).unwrap().contains("premiere"));
        std::fs::remove_file(&path).ok();
    }
}
