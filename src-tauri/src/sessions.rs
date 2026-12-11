//! Cross-project index of Claude Code sessions, for the "recent sessions"
//! overlay.
//!
//! Every conversation lives at `~/.claude/projects/<encoded-cwd>/<session>.jsonl`
//! (sub-agents sit one level deeper and are skipped, like everywhere else in the
//! app). For each transcript we surface what the overlay needs to identify it:
//!
//! * `ai-title` — the title Claude Code generates for the session, the same one
//!   `/resume` lists. It is re-appended on every turn, so the LAST occurrence is
//!   the current one and a scan of the file's tail finds it.
//! * `cwd` — the real working directory, in clear, near the top of the file (the
//!   directory NAME is a lossy encoding: `-` stands for `\`, ` ` and `-` alike,
//!   so it can't be decoded back).
//! * the first genuine user prompt, as a title fallback for the sessions that
//!   predate `ai-title`.
//!
//! Sessions with neither a title nor a prompt (hook/daemon runs), automations
//! (`claude -p`, never resumed), sessions started in the system's temp folder
//! and sessions whose folder no longer exists (deleted worktrees — `--resume`
//! couldn't find them anyway) are dropped from the listing.
//!
//! The content search itself lives in `session_search` (a prose index kept on
//! disk); this module only folds the query and lists what may be searched.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::Value;
use tauri::State;
use unicode_normalization::char::{decompose_canonical, is_combining_mark};

use crate::conversation::{clean_text, is_injected_user_turn};

/// Bytes scanned at the start of a transcript for `cwd` + the first prompt.
/// Generous on purpose: a session can open with a large pasted block or a hook
/// dump before its first real turn.
const HEAD_SCAN: u64 = 256 * 1024;
/// Bytes scanned at the end for the newest `ai-title` line.
const TAIL_SCAN: u64 = 64 * 1024;
/// Longest title we surface (chars) — the row truncates visually anyway.
const TITLE_CAP: usize = 140;
/// Shortest query that triggers the content search.
const MIN_QUERY: usize = 2;
/// The entry point `claude -p` runs report in their transcripts.
const HEADLESS: &[u8] = b"sdk-cli";

/// One session as the overlay lists it.
#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct SessionEntry {
    /// Claude session id — the file stem, i.e. what `--resume` takes.
    pub id: String,
    /// Absolute transcript path (the reading view parses blocks from it).
    pub path: String,
    /// Directory the session ran in — where a resumed pane must spawn, since
    /// `--resume` only finds a transcript under the *current* cwd's project dir.
    pub cwd: String,
    pub title: String,
    /// True when `title` is the first-prompt fallback, not Claude's `ai-title`
    /// (the row renders those in italics).
    pub from_prompt: bool,
    /// Last write, ms since the epoch — the list's sort key.
    pub mtime: u64,
}

/// A content-search hit: which session, the text around the first match, and
/// where in the conversation the matching messages sit.
#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct SessionMatch {
    pub id: String,
    /// The text around the first term, in the first matching message (the
    /// phone shows it).
    pub excerpt: String,
    /// Total term occurrences across the session's prose (the phone's "12×"
    /// badge), accents and case ignored.
    pub count: usize,
    /// Messages holding every term.
    pub messages: usize,
    /// The first three of them.
    pub passages: Vec<crate::session_search::Passage>,
    /// Ordinal (0-based, among the session's prose messages) of each matching
    /// message, at most `MAX_AT` of them.
    pub at: Vec<usize>,
    /// The session's prose messages in total.
    pub prose: usize,
}

/// What we parsed out of one transcript (cached against its size+mtime).
#[derive(Clone, PartialEq, Debug)]
struct Parsed {
    cwd: String,
    title: String,
    from_prompt: bool,
}

struct CacheEntry {
    mtime: u64,
    len: u64,
    /// `None` = parsed and rejected (no title, no prompt, no cwd) — cached so a
    /// re-scan doesn't re-read the same dead file.
    parsed: Option<Parsed>,
}

/// Managed cache transcript path → parse result, keyed by (mtime, len) so an
/// appended-to transcript is re-read and an untouched one costs one `stat`.
#[derive(Default)]
pub struct SessionIndex(Mutex<HashMap<PathBuf, CacheEntry>>);

pub(crate) fn projects_root() -> Option<PathBuf> {
    Some(dirs::home_dir()?.join(".claude").join("projects"))
}

/// Every `<project>/<session>.jsonl` (depth 2 exactly — sub-agent transcripts
/// live deeper and never belong in the listing).
fn transcript_paths(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(dirs) = std::fs::read_dir(root) else {
        return out;
    };
    for dir in dirs.flatten() {
        if !dir.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let Ok(files) = std::fs::read_dir(dir.path()) else {
            continue;
        };
        for f in files.flatten() {
            let p = f.path();
            if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                out.push(p);
            }
        }
    }
    out
}

fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Reads `max` bytes starting at `start`. Short reads are fine — callers only
/// consume whole lines out of the buffer.
fn read_span(path: &Path, start: u64, max: usize) -> Option<Vec<u8>> {
    let mut f = std::fs::File::open(path).ok()?;
    if start > 0 {
        f.seek(SeekFrom::Start(start)).ok()?;
    }
    let mut buf = vec![0u8; max];
    let mut filled = 0;
    while filled < max {
        match f.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(_) => return None,
        }
    }
    buf.truncate(filled);
    Some(buf)
}

/// Complete JSONL lines in `buf`. `partial_head` drops the first fragment (a
/// tail read starts mid-line); the last fragment is always dropped unless the
/// buffer ends on a newline, so callers never parse half a line.
fn complete_lines(buf: &[u8], partial_head: bool) -> impl Iterator<Item = &[u8]> {
    let ends_clean = buf.last() == Some(&b'\n');
    let mut parts: Vec<&[u8]> = buf.split(|&b| b == b'\n').collect();
    if !ends_clean {
        parts.pop();
    }
    let skip = usize::from(partial_head);
    parts
        .into_iter()
        .skip(skip)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .into_iter()
}

/// Newest `ai-title` in the buffer (the value is rewritten every turn, so the
/// last one wins).
fn last_ai_title(buf: &[u8], partial_head: bool) -> Option<String> {
    let mut found: Option<String> = None;
    for line in complete_lines(buf, partial_head) {
        // Cheap reject before the JSON parse: the vast majority of lines are
        // messages, not the tiny `ai-title` records.
        if !contains(line, b"\"ai-title\"") {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if v.get("type").and_then(Value::as_str) != Some("ai-title") {
            continue;
        }
        if let Some(t) = v.get("aiTitle").and_then(Value::as_str) {
            let t = one_line(t);
            if !t.is_empty() {
                found = Some(t);
            }
        }
    }
    found
}

/// The text of a user turn as written (a string, or its text blocks joined by
/// a newline). `None` for tool-result-only or injected turns.
fn raw_user_text(v: &Value) -> Option<String> {
    if v.get("type").and_then(Value::as_str) != Some("user") || is_injected_user_turn(v) {
        return None;
    }
    let content = v.get("message")?.get("content")?;
    let raw = match content {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    (!raw.trim().is_empty()).then_some(raw)
}

/// The displayable text of a user turn, cleaned of Claude Code's injected tags
/// (`<system-reminder>`, `<command-name>`, …). `None` for tool-result-only or
/// injected turns.
fn user_turn_text(v: &Value) -> Option<String> {
    let cleaned = one_line(&clean_text(&raw_user_text(v)?));
    (!cleaned.is_empty()).then_some(cleaned)
}

/// `cwd` and the first genuine user prompt, from the head of the transcript.
fn head_cwd_and_prompt(buf: &[u8]) -> (Option<String>, Option<String>) {
    let mut cwd = None;
    let mut prompt = None;
    for line in complete_lines(buf, false) {
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if cwd.is_none() {
            if let Some(c) = v
                .get("cwd")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                cwd = Some(c.to_string());
            }
        }
        if prompt.is_none() {
            prompt = user_turn_text(&v);
        }
        if cwd.is_some() && prompt.is_some() {
            break;
        }
    }
    (cwd, prompt)
}

/// First non-empty line of `s`, trimmed and capped — a title is one line.
fn one_line(s: &str) -> String {
    let line = s
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    truncate_chars(line, TITLE_CAP)
}

/// `truncate_chars`, for callers outside this module.
pub fn truncate_for_ui(s: &str, cap: usize) -> String {
    truncate_chars(s, cap)
}

fn truncate_chars(s: &str, cap: usize) -> String {
    if s.chars().count() <= cap {
        return s.to_string();
    }
    let head: String = s.chars().take(cap).collect();
    format!("{}…", head.trim_end())
}

/// First and last `"entrypoint":"…"` a piece of transcript names: the program
/// that wrote each line (`cli`, `sdk-ts`, `sdk-cli`…). A fragment cut mid-value
/// has no closing quote and is ignored.
fn entrypoints(buf: &[u8]) -> (Option<&[u8]>, Option<&[u8]>) {
    const KEY: &[u8] = b"\"entrypoint\":\"";
    let (mut first, mut last) = (None, None);
    let mut from = 0;
    while let Some(at) = buf[from..].windows(KEY.len()).position(|w| w == KEY) {
        let start = from + at + KEY.len();
        let Some(len) = buf[start..].iter().position(|&b| b == b'"') else {
            break;
        };
        let value = &buf[start..start + len];
        first.get_or_insert(value);
        last = Some(value);
        from = start + len;
    }
    (first, last)
}

/// Started by an automation (`claude -p`) and never resumed since: it opens as
/// `sdk-cli` and its end names no other entry point (same rule as
/// `headless()` in `chat-server/sessionList.ts`). `tail` is `None` when `head`
/// already holds the whole file.
fn is_automation(head: &[u8], tail: Option<&[u8]>) -> bool {
    let (first, head_last) = entrypoints(head);
    if first != Some(HEADLESS) {
        return false;
    }
    let last = tail.and_then(|t| entrypoints(t).1).or(head_last);
    last == Some(HEADLESS)
}

/// `/` separators, lowercase, no trailing slash: Windows paths compare as one.
fn norm_path(p: &str) -> String {
    p.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

/// The system's temp folder, as spelled by `temp_dir()` and, when it differs
/// (8.3 short names), by its canonical form.
fn temp_roots() -> &'static [String] {
    static ROOTS: OnceLock<Vec<String>> = OnceLock::new();
    ROOTS.get_or_init(|| {
        let tmp = std::env::temp_dir();
        let mut roots = vec![norm_path(&tmp.to_string_lossy())];
        if let Ok(canon) = tmp.canonicalize() {
            let canon = norm_path(&canon.to_string_lossy());
            let canon = canon.strip_prefix("//?/").unwrap_or(&canon).to_string();
            if !roots.contains(&canon) {
                roots.push(canon);
            }
        }
        roots
    })
}

/// True for a folder in (or being) the system's temp folder: scratch runs
/// nobody wants to resume.
fn in_temp_dir(cwd: &str) -> bool {
    let cwd = norm_path(cwd);
    temp_roots().iter().any(|root| {
        cwd == *root
            || cwd
                .strip_prefix(root.as_str())
                .is_some_and(|r| r.starts_with('/'))
    })
}

fn parse_transcript(path: &Path, len: u64) -> Option<Parsed> {
    let head = read_span(path, 0, HEAD_SCAN.min(len) as usize)?;
    let (cwd, prompt) = head_cwd_and_prompt(&head);
    let cwd = cwd?;
    // The tail holds the freshest ai-title and the latest entry point; on a
    // file smaller than the head scan we already hold everything, so no
    // second read.
    let tail = if len > HEAD_SCAN {
        read_span(path, len.saturating_sub(TAIL_SCAN), TAIL_SCAN as usize)
    } else {
        None
    };
    if is_automation(&head, tail.as_deref()) || in_temp_dir(&cwd) {
        return None;
    }
    let title = match &tail {
        Some(tail) => last_ai_title(tail, true).or_else(|| last_ai_title(&head, false)),
        None => last_ai_title(&head, false),
    };
    match title {
        Some(title) => Some(Parsed {
            cwd,
            title,
            from_prompt: false,
        }),
        // No ai-title (pre-feature session): fall back to the opening prompt.
        None => Some(Parsed {
            cwd,
            title: prompt?,
            from_prompt: true,
        }),
    }
}

/// The folder the retired AI search ran its headless calls from. Its old
/// transcripts hold queries and passages of other conversations, so they stay
/// out of the list and of the search.
fn is_ai_workspace(cwd: &str) -> bool {
    let Some(ws) = dirs::data_local_dir().map(|d| d.join("Arkadia").join("ai-search")) else {
        return false;
    };
    norm_path(cwd) == norm_path(&ws.to_string_lossy())
}

/// Rebuilds the listing, reusing cached parses for untouched transcripts and
/// dropping cache entries whose file is gone.
pub(crate) fn scan(index: &SessionIndex) -> Vec<SessionEntry> {
    match projects_root() {
        Some(root) => scan_root(&root, index),
        None => Vec::new(),
    }
}

fn scan_root(root: &Path, index: &SessionIndex) -> Vec<SessionEntry> {
    let paths = transcript_paths(root);
    let mut cache = match index.0.lock() {
        Ok(c) => c,
        Err(e) => e.into_inner(),
    };
    let mut fresh: HashMap<PathBuf, CacheEntry> = HashMap::with_capacity(paths.len());
    let mut out = Vec::with_capacity(paths.len());
    for path in paths {
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let (mtime, len) = (mtime_ms(&meta), meta.len());
        let parsed = match cache.get(&path) {
            Some(e) if e.mtime == mtime && e.len == len => e.parsed.clone(),
            _ => parse_transcript(&path, len),
        };
        if let Some(p) = &parsed {
            // Re-checked on every scan, never cached: a worktree can be
            // recreated at the same path (and `--resume` would work again).
            if Path::new(&p.cwd).is_dir() && !is_ai_workspace(&p.cwd) {
                out.push(SessionEntry {
                    id: path
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or_default()
                        .to_string(),
                    path: path.to_string_lossy().into_owned(),
                    cwd: p.cwd.clone(),
                    title: p.title.clone(),
                    from_prompt: p.from_prompt,
                    mtime,
                });
            }
        }
        fresh.insert(path, CacheEntry { mtime, len, parsed });
    }
    *cache = fresh;
    out.sort_by(|a, b| b.mtime.cmp(&a.mtime));
    out
}

/// The session a reminder opened: among the transcripts created inside
/// `window` (epoch ms, both ends included), the one whose first user message
/// is `prompt` once both are trimmed; several (a series repeats its prompt):
/// the one created closest to `near`. Only the head of each candidate is read.
pub(crate) fn find_by_first_prompt(
    root: &Path,
    prompt: &str,
    window: (u64, u64),
    near: u64,
) -> Option<SessionEntry> {
    let wanted = prompt.trim();
    if wanted.is_empty() {
        return None;
    }
    let mut best: Option<(u64, SessionEntry)> = None;
    for path in transcript_paths(root) {
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let mtime = mtime_ms(&meta);
        let created = meta
            .created()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(mtime, |d| d.as_millis() as u64);
        if created < window.0 || created > window.1 {
            continue;
        }
        let len = meta.len();
        let Some(head) = read_span(&path, 0, HEAD_SCAN.min(len) as usize) else {
            continue;
        };
        let first = complete_lines(&head, false)
            .filter_map(|l| serde_json::from_slice::<Value>(l).ok())
            .find_map(|v| raw_user_text(&v));
        if first.as_deref().map(str::trim) != Some(wanted) {
            continue;
        }
        let gap = created.abs_diff(near);
        if best.as_ref().is_some_and(|(g, _)| *g <= gap) {
            continue;
        }
        let tail = (len > HEAD_SCAN)
            .then(|| read_span(&path, len.saturating_sub(TAIL_SCAN), TAIL_SCAN as usize))
            .flatten();
        let title = match &tail {
            Some(tail) => last_ai_title(tail, true).or_else(|| last_ai_title(&head, false)),
            None => last_ai_title(&head, false),
        };
        let from_prompt = title.is_none();
        best = Some((
            gap,
            SessionEntry {
                id: path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or_default()
                    .to_string(),
                path: path.to_string_lossy().into_owned(),
                cwd: head_cwd_and_prompt(&head).0.unwrap_or_default(),
                title: title.unwrap_or_else(|| one_line(wanted)),
                from_prompt,
                mtime,
            },
        ));
    }
    best.map(|(_, entry)| entry)
}

/// Every listable session, newest first.
#[tauri::command(async)]
pub fn list_claude_sessions(index: State<'_, SessionIndex>) -> Vec<SessionEntry> {
    scan(&index)
}

// ─── Content search ─────────────────────────────────────────────────────────

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.len() >= needle.len() && hay.windows(needle.len()).any(|w| w == needle)
}

/// One character, lowercased and stripped of its accent: decomposed (NFD),
/// the combining marks dropped, what is left lowercased. When that is not
/// exactly one character (a Hangul syllable decomposes into three jamo), the
/// character is only lowercased, and left as it is if even that is not a single
/// character. One char in, one char out: a position in the folded text is the
/// same position in the original.
fn fold_char(c: char) -> char {
    if c.is_ascii() {
        return c.to_ascii_lowercase();
    }
    let mut base = String::new();
    decompose_canonical(c, |d| {
        if !is_combining_mark(d) {
            base.extend(d.to_lowercase());
        }
    });
    let mut chars = base.chars();
    if let (Some(one), None) = (chars.next(), chars.next()) {
        return one;
    }
    let mut lower = c.to_lowercase();
    match (lower.next(), lower.next()) {
        (Some(one), None) => one,
        _ => c,
    }
}

/// Lowercase and accent-free, character for character (same char count as
/// `s`), so "ecran" finds "Écran". The page folds by the very same rule
/// (`searchTerms.ts::foldChar`: NFD, combining marks dropped, lowercased) for
/// what it highlights; change one, change both.
pub fn fold(s: &str) -> String {
    s.chars().map(fold_char).collect()
}

/// The text around char `char_at`, `pad` chars on each side (`needle_len` chars
/// kept after it), elided with `…` and with its whitespace collapsed.
/// Char-based, so it never splits a UTF-8 sequence.
fn excerpt_at(text: &str, char_at: usize, needle_len: usize, pad: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    let start = char_at.saturating_sub(pad).min(chars.len());
    let end = (char_at + needle_len + pad).min(chars.len()).max(start);
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(&chars[start..end]);
    if end < chars.len() {
        out.push('…');
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The start of a text, for a hovered message that holds none of the terms.
pub(crate) fn excerpt_head(text: &str, pad: usize) -> String {
    excerpt_at(text, 0, 0, pad)
}

/// The text around the first occurrence of `needle` (already folded) in
/// `folded`, which must be `fold(text)`: the match is found in the folded text
/// and the original is cut at the same char rank.
pub(crate) fn excerpt_around(text: &str, folded: &str, needle: &str, pad: usize) -> Option<String> {
    let byte_at = folded.find(needle)?;
    let char_at = folded[..byte_at].chars().count();
    Some(excerpt_at(text, char_at, needle.chars().count(), pad))
}

/// The query split into the terms a message must ALL contain, folded and
/// deduplicated. Empty when the query is too short to be worth a search.
pub fn query_terms(query: &str) -> Vec<String> {
    let q = fold(query.trim());
    if q.chars().count() < MIN_QUERY {
        return Vec::new();
    }
    let mut terms: Vec<String> = Vec::new();
    for t in q.split_whitespace() {
        if !terms.iter().any(|x| x == t) {
            terms.push(t.to_string());
        }
    }
    terms
}

/// Sessions with a message holding every word of `query`, newest first. Runs
/// over the same listing the overlay shows, so a session hidden from the list
/// is never surfaced by search either (nor by the phone, which asks here too).
#[tauri::command(async)]
pub fn search_claude_sessions(query: String, index: State<'_, SessionIndex>) -> Vec<SessionMatch> {
    search(&index, &query)
}

/// Command body (unit-testable without a Tauri `State`).
fn search(index: &SessionIndex, query: &str) -> Vec<SessionMatch> {
    let terms = query_terms(query);
    if terms.is_empty() {
        return Vec::new();
    }
    let entries = scan(index);
    crate::session_search::search_entries(&entries, &terms)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn tmp_dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("arkadia-sessions-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn write(dir: &Path, name: &str, lines: &[&str]) -> PathBuf {
        let p = dir.join(name);
        let mut f = std::fs::File::create(&p).unwrap();
        for l in lines {
            writeln!(f, "{l}").unwrap();
        }
        p
    }

    /// A folder that exists and is not in the temp folder.
    fn work_dir() -> &'static str {
        env!("CARGO_MANIFEST_DIR")
    }

    fn user_line_in(cwd: &str, entrypoint: Option<&str>, text: &str) -> String {
        let entry = entrypoint
            .map(|e| format!(r#""entrypoint":"{e}","#))
            .unwrap_or_default();
        format!(
            r#"{{"type":"user",{entry}"cwd":"{}","message":{{"role":"user","content":"{text}"}}}}"#,
            cwd.replace('\\', "\\\\")
        )
    }

    fn user_line(text: &str) -> String {
        user_line_in(work_dir(), None, text)
    }

    #[test]
    fn prefers_the_last_ai_title_over_the_first_prompt() {
        let dir = tmp_dir();
        let p = write(
            &dir,
            "s.jsonl",
            &[
                &user_line("premier prompt"),
                r#"{"type":"ai-title","aiTitle":"Titre initial"}"#,
                r#"{"type":"ai-title","aiTitle":"Titre final"}"#,
            ],
        );
        let len = std::fs::metadata(&p).unwrap().len();
        let parsed = parse_transcript(&p, len).unwrap();
        assert_eq!(parsed.title, "Titre final");
        assert!(!parsed.from_prompt);
    }

    #[test]
    fn falls_back_to_the_first_genuine_prompt() {
        let dir = tmp_dir();
        let p = write(
            &dir,
            "s.jsonl",
            &[
                r#"{"type":"user","isMeta":true,"cwd":"C:\\nope","message":{"role":"user","content":"contexte injecté"}}"#,
                // `\\n` so the JSON string carries an escaped newline (a raw one
                // would split the line and make it unparsable).
                &user_line("vrai premier prompt\\nsuite ignorée"),
                &user_line("second prompt"),
            ],
        );
        let len = std::fs::metadata(&p).unwrap().len();
        let parsed = parse_transcript(&p, len).unwrap();
        assert_eq!(parsed.title, "vrai premier prompt");
        assert!(parsed.from_prompt);
        // cwd comes from the first line that carries one, injected or not.
        assert_eq!(parsed.cwd, "C:\\nope");
    }

    #[test]
    fn strips_injected_tags_from_the_fallback_title() {
        let dir = tmp_dir();
        let p = write(
            &dir,
            "s.jsonl",
            &[&user_line(
                "<command-name>/grill-me</command-name>ajoute un bouton",
            )],
        );
        let len = std::fs::metadata(&p).unwrap().len();
        assert_eq!(parse_transcript(&p, len).unwrap().title, "ajoute un bouton");
    }

    #[test]
    fn rejects_a_transcript_without_title_or_prompt() {
        let dir = tmp_dir();
        let p = write(
            &dir,
            "s.jsonl",
            &[r#"{"type":"mode","mode":"normal","cwd":"C:\\x"}"#],
        );
        let len = std::fs::metadata(&p).unwrap().len();
        assert!(parse_transcript(&p, len).is_none());
    }

    fn parse(p: &Path) -> Option<Parsed> {
        parse_transcript(p, std::fs::metadata(p).unwrap().len())
    }

    #[test]
    fn an_automation_is_dropped_until_it_is_resumed() {
        let dir = tmp_dir();
        let opened = user_line_in(work_dir(), Some("sdk-cli"), "résume les mails");
        let resumed = user_line_in(work_dir(), Some("cli"), "et maintenant ?");
        let headless_only = write(
            &dir,
            "a.jsonl",
            &[&opened, &user_line_in(work_dir(), Some("sdk-cli"), "suite")],
        );
        assert!(
            parse(&headless_only).is_none(),
            "`claude -p` run never resumed"
        );

        let taken_over = write(&dir, "b.jsonl", &[&opened, &resumed]);
        assert_eq!(parse(&taken_over).unwrap().title, "résume les mails");

        let chat = write(
            &dir,
            "c.jsonl",
            &[&user_line_in(work_dir(), Some("sdk-ts"), "salut")],
        );
        assert!(parse(&chat).is_some());

        // Past the head scan the end is read from the tail, and a tail that
        // names no entry point falls back on the head's last.
        let filler = user_line(&"x".repeat(400));
        let pad = || {
            let mut lines: Vec<String> = Vec::new();
            while lines.iter().map(|l| l.len() + 1).sum::<usize>()
                < (HEAD_SCAN as usize) + (TAIL_SCAN as usize) + 4096
            {
                lines.push(filler.clone());
            }
            lines
        };
        let mut big = vec![opened.clone()];
        big.extend(pad());
        let refs = |v: &Vec<String>, last: Option<&str>| -> Vec<String> {
            let mut v = v.clone();
            if let Some(l) = last {
                v.push(l.to_string());
            }
            v
        };
        let as_refs = |v: &Vec<String>| {
            write(
                &dir,
                &format!("{}.jsonl", uuid::Uuid::new_v4()),
                &v.iter().map(String::as_str).collect::<Vec<_>>(),
            )
        };
        assert!(
            parse(&as_refs(&refs(&big, None))).is_none(),
            "no entry point in the tail"
        );
        assert!(
            parse(&as_refs(&refs(&big, Some(&resumed)))).is_some(),
            "resumed in the tail"
        );
    }

    #[test]
    fn a_session_started_in_the_temp_folder_is_dropped() {
        let tmp = std::env::temp_dir();
        let tmp = tmp
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_string();
        assert!(in_temp_dir(&tmp));
        assert!(in_temp_dir(&format!("{tmp}\\scratch\\deep")));
        assert!(in_temp_dir(&format!(
            "{}/Scratch",
            tmp.replace('\\', "/").to_uppercase()
        )));
        assert!(!in_temp_dir(&format!("{tmp}-not-the-same")));
        assert!(!in_temp_dir(work_dir()));

        let dir = tmp_dir();
        let scratch = dir.join("scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        let root = dir.join("projects").join("proj");
        std::fs::create_dir_all(&root).unwrap();
        write(
            &root,
            "scratch.jsonl",
            &[&user_line_in(&scratch.to_string_lossy(), None, "essai")],
        );
        write(&root, "real.jsonl", &[&user_line("vrai travail")]);
        write(
            &root,
            "auto.jsonl",
            &[&user_line_in(work_dir(), Some("sdk-cli"), "automatisation")],
        );
        let index = SessionIndex::default();
        let listed = scan_root(&dir.join("projects"), &index);
        let titles: Vec<&str> = listed.iter().map(|s| s.title.as_str()).collect();
        assert_eq!(titles, ["vrai travail"]);
        // The rejections are cached with the rest: same listing, nothing re-read.
        assert_eq!(scan_root(&dir.join("projects"), &index), listed);
    }

    #[test]
    fn the_retired_ai_workspace_stays_out() {
        let ws = dirs::data_local_dir()
            .unwrap()
            .join("Arkadia")
            .join("ai-search");
        assert!(is_ai_workspace(&ws.to_string_lossy()));
        assert!(!is_ai_workspace(work_dir()));
    }

    #[test]
    fn folding_ignores_case_and_accents_and_keeps_the_length() {
        assert_eq!(
            fold("Écran ÀÂÄáãå ÇçÑñ ÔöÒõ ÛüÙ ÿÝ ÎïÌí Ëè"),
            "ecran aaaaaa ccnn ooooo uuuu yy iiii ee"
                .replace("ooooo", "oooo")
                .replace("uuuu", "uuu")
        );
        assert_eq!(fold("PLEIN ÉCRAN"), fold("plein écran"));
        assert_eq!(fold("Straße œuvre"), "straße œuvre");
        // Every accent goes, not just the French and Spanish ones, as on the page.
        assert_eq!(fold("Dvořák"), "dvorak");
        assert_eq!(fold("Ōsaka"), "osaka");
        assert_eq!(fold("Écran"), "ecran");
        assert_eq!(fold("œuvre"), "œuvre");
        // `İ` is `I` plus a dot mark: it folds to `i`, as on the page.
        assert_eq!(fold("İ"), "i");
        // A Hangul syllable decomposes to three jamo: kept as it is.
        assert_eq!(fold("한"), "한");
        let odd = "İstanbul ÉCRAN 日本 Dvořák 한";
        assert_eq!(fold(odd).chars().count(), odd.chars().count());
    }

    #[test]
    fn query_terms_fold_dedupe_and_reject_a_too_short_query() {
        assert_eq!(
            query_terms("  Worktree   WORKTREE  merge "),
            ["worktree", "merge"]
        );
        assert_eq!(query_terms("Plein ÉCRAN"), ["plein", "ecran"]);
        assert!(query_terms("a").is_empty());
        assert!(query_terms("   ").is_empty());
    }

    /// Manual diagnostic against the real `~/.claude/projects` (machine-
    /// dependent, hence ignored): reports coverage and timing of a full scan.
    /// Run with `cargo test --release --lib -- --ignored --nocapture scan_real_home`.
    #[test]
    #[ignore]
    fn scan_real_home() {
        let index = SessionIndex::default();
        let t = std::time::Instant::now();
        let first = scan(&index);
        let cold = t.elapsed();
        let t = std::time::Instant::now();
        let second = scan(&index);
        let warm = t.elapsed();
        let root = projects_root().unwrap();
        let total = transcript_paths(&root).len();
        let titled = first.iter().filter(|s| !s.from_prompt).count();
        let hidden = first
            .iter()
            .filter(|s| is_ai_workspace(&s.cwd) || in_temp_dir(&s.cwd))
            .count();
        println!(
            "{} transcripts on disk → {} listed ({titled} with an ai-title, {} from a prompt)",
            total,
            first.len(),
            first.len() - titled
        );
        println!("cold scan {cold:?} · warm scan {warm:?}");
        for s in first.iter().take(5) {
            println!("  {} · {} · {}", s.title, folder_of(&s.cwd), s.id);
        }
        assert_eq!(first.len(), second.len(), "cache changed the listing");
        assert_eq!(
            hidden, 0,
            "an automation scratch or AI session reached the list"
        );
    }

    /// Manual diagnostic: the search over the real transcripts, through the
    /// same index the app loads (read from disk if there, never written back).
    /// `cargo test --release --lib -- --ignored --nocapture search_real_home`.
    #[test]
    #[ignore]
    fn search_real_home() {
        let index = SessionIndex::default();
        for needle in ["sentry", "plein écran"] {
            let t = std::time::Instant::now();
            let hits = search(&index, needle);
            println!(
                "{:?} → {} sessions in {:?}",
                needle,
                hits.len(),
                t.elapsed()
            );
            if let Some(h) = hits.first() {
                println!(
                    "   {} messages of {} · e.g. {}",
                    h.messages, h.prose, h.excerpt
                );
            }
        }
        assert!(
            search(&index, "a").is_empty(),
            "1-char query must not search"
        );
    }

    fn folder_of(p: &str) -> String {
        Path::new(p)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| p.to_string())
    }

    #[test]
    fn excerpt_elides_around_the_match_and_finds_it_through_accents() {
        let text = format!("{} Cible {}", "a".repeat(200), "b".repeat(200));
        let x = excerpt_around(&text, &fold(&text), "cible", 90).unwrap();
        assert!(x.starts_with('…') && x.ends_with('…'));
        assert!(x.contains("Cible"));
        assert!(x.chars().count() < text.chars().count());

        let accented = "il faut passer en plein ÉCRAN pour le voir";
        assert_eq!(
            excerpt_around(accented, &fold(accented), "ecran", 8).unwrap(),
            "…n plein ÉCRAN pour le…"
        );
        assert!(excerpt_around(accented, &fold(accented), "absent", 8).is_none());
    }

    #[test]
    fn tail_scan_finds_the_title_of_a_large_transcript() {
        let dir = tmp_dir();
        let filler = user_line(&"x".repeat(400));
        let mut lines: Vec<String> = vec![user_line("premier prompt")];
        // Push the ai-title past HEAD_SCAN so only a tail read can reach it.
        while lines.iter().map(|l| l.len() + 1).sum::<usize>() < (HEAD_SCAN as usize) + 4096 {
            lines.push(filler.clone());
        }
        lines.push(r#"{"type":"ai-title","aiTitle":"Titre en fin de fichier"}"#.to_string());
        let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
        let p = write(&dir, "big.jsonl", &refs);
        let len = std::fs::metadata(&p).unwrap().len();
        let parsed = parse_transcript(&p, len).unwrap();
        assert_eq!(parsed.title, "Titre en fin de fichier");
        assert!(!parsed.from_prompt);
    }
}
