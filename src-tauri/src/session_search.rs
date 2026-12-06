//! The prose index behind the recent-sessions search: every user and Claude
//! message of every listed transcript, folded (lowercase, no accents), kept on
//! disk between runs and in memory while a search needs it.
//!
//! Transcripts are append-only JSONL, so the index follows them incrementally:
//! an untouched one costs a `stat`, a grown one is read from where the last
//! read stopped, and only a new or rewritten one is read whole (in parallel,
//! streamed). The text is kept on disk as it is; the folded copy is rebuilt on
//! load, which is cheaper than writing it twice.
//!
//! The index is a module global, not a Tauri state: the phone's search reaches
//! it through `sessions::search_claude_sessions` without an `AppHandle`. It is
//! loaded on first use and freed on `release_session_index` or after ten
//! minutes without use.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, Once};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::de::{self, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use tauri::State;

use crate::conversation::clean_text;
use crate::sessions::{
    excerpt_around, excerpt_head, fold, scan, SessionEntry, SessionIndex, SessionMatch,
};

/// On-disk format version; any other value rebuilds the index.
const VERSION: u32 = 1;
/// Matching messages whose position is reported per session.
const MAX_AT: usize = 500;
/// Matching messages whose text is reported per session.
const MAX_PASSAGES: usize = 3;
/// Chars of context around the first term, on each side: the `excerpt` the
/// phone shows, and the text of a passage (a card, a hovered dot).
const EXCERPT_PAD: usize = 90;
const PASSAGE_PAD: usize = 200;
/// A loaded index nobody asked for in this long is written and freed.
const IDLE_LIMIT: Duration = Duration::from_secs(10 * 60);
const WATCH_EVERY: Duration = Duration::from_secs(30);

/// One matching message, as a result card and a hovered dot show it.
#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Passage {
    /// "user" or "assistant".
    pub role: String,
    /// The text around the first term, `…`-elided.
    pub text: String,
    /// Ordinal of the message among the session's prose messages (0-based).
    pub at: usize,
    /// The chat's item id for that text (`reduceChat`): the line's uuid for
    /// the user, `<uuid>:<blockIndex>` for Claude.
    pub key: String,
}

/// What `warm_session_index` reports.
#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct IndexStats {
    pub sessions: usize,
    pub messages: usize,
    pub ms: u64,
}

// ─── Reading a transcript ───────────────────────────────────────────────────

/// One prose message of a transcript.
#[derive(Clone, PartialEq, Debug)]
struct Msg {
    /// The chat item's id (see `Passage::key`).
    key: String,
    user: bool,
    text: String,
    /// `fold(text)`: what the terms are searched in.
    folded: String,
}

impl Msg {
    fn new(key: String, user: bool, text: String) -> Self {
        let folded = fold(&text);
        Self {
            key,
            user,
            text,
            folded,
        }
    }

    fn role(&self) -> &'static str {
        if self.user {
            "user"
        } else {
            "assistant"
        }
    }
}

/// A transcript line, only as far as the prose needs: everything else (tool
/// inputs and outputs, thoughts) is skipped without being built.
#[derive(Deserialize)]
struct Line<'a> {
    #[serde(rename = "type", borrow)]
    kind: Option<Cow<'a, str>>,
    #[serde(borrow)]
    uuid: Option<Cow<'a, str>>,
    #[serde(rename = "isSidechain", default)]
    sidechain: bool,
    #[serde(rename = "isMeta", default)]
    meta: bool,
    #[serde(rename = "isCompactSummary", default)]
    compact_summary: bool,
    message: Option<Message<'a>>,
}

#[derive(Deserialize)]
struct Message<'a> {
    #[serde(borrow)]
    id: Option<Cow<'a, str>>,
    content: Option<Content>,
}

/// `message.content`: a string, or blocks.
enum Content {
    Text(String),
    Blocks(Vec<Block>),
    Other,
}

#[derive(Deserialize)]
struct Block {
    #[serde(rename = "type")]
    kind: Option<String>,
    text: Option<String>,
}

struct ContentVisitor;

impl<'de> Visitor<'de> for ContentVisitor {
    type Value = Content;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a string or a list of blocks")
    }

    fn visit_str<E: de::Error>(self, v: &str) -> Result<Content, E> {
        Ok(Content::Text(v.to_string()))
    }

    fn visit_string<E: de::Error>(self, v: String) -> Result<Content, E> {
        Ok(Content::Text(v))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Content, A::Error> {
        let mut blocks = Vec::new();
        while let Some(block) = seq.next_element::<Block>()? {
            blocks.push(block);
        }
        Ok(Content::Blocks(blocks))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Content, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(Content::Other)
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Content, E> {
        Ok(Content::Other)
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Content, E> {
        Ok(Content::Other)
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Content, E> {
        Ok(Content::Other)
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Content, E> {
        Ok(Content::Other)
    }
}

impl<'de> Deserialize<'de> for Content {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(ContentVisitor)
    }
}

/// The prose of a transcript line: what the user typed and what Claude wrote,
/// never tool inputs or outputs (those match on nearly every session and drown
/// the real hits). Not the injected turns (`isMeta`), the compaction summaries
/// nor a sub-agent's side conversation.
fn prose_of(line: &[u8]) -> Option<Msg> {
    let line: Line = serde_json::from_slice(line).ok()?;
    let user = match line.kind.as_deref()? {
        "user" => true,
        "assistant" => false,
        _ => return None,
    };
    if line.sidechain || (user && (line.meta || line.compact_summary)) {
        return None;
    }
    let message = line.message?;
    let (raw, first_text) = match message.content? {
        Content::Text(s) => (s, 0),
        Content::Blocks(blocks) => {
            let mut first_text = None;
            let mut texts: Vec<&str> = Vec::new();
            for (i, b) in blocks.iter().enumerate() {
                if b.kind.as_deref() != Some("text") {
                    continue;
                }
                if let Some(t) = &b.text {
                    first_text.get_or_insert(i);
                    texts.push(t);
                }
            }
            (texts.join("\n"), first_text.unwrap_or(0))
        }
        Content::Other => return None,
    };
    let text = clean_text(&raw);
    if text.is_empty() {
        return None;
    }
    let uuid = line.uuid.as_deref().filter(|s| !s.is_empty());
    let key = if user {
        uuid.unwrap_or_default().to_string()
    } else {
        let id = uuid.or(message.id.as_deref()).unwrap_or_default();
        format!("{id}:{first_text}")
    };
    Some(Msg::new(key, user, text))
}

/// What the index knows of one transcript.
#[derive(Clone, Debug)]
struct SessionProse {
    /// The file's mtime and length when it was last looked at.
    mtime: u64,
    seen: u64,
    /// Bytes read so far, ending on a line break: where an append continues.
    consumed: u64,
    msgs: Vec<Msg>,
}

/// Reads `path` from byte `from` to its last complete line, pushing the prose
/// messages; returns the offset reached. Streamed line by line so a 150 MB
/// transcript never lands in memory at once.
fn read_prose(path: &Path, from: u64, msgs: &mut Vec<Msg>) -> Option<u64> {
    let mut file = std::fs::File::open(path).ok()?;
    if from > 0 {
        file.seek(SeekFrom::Start(from)).ok()?;
    }
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let mut line: Vec<u8> = Vec::with_capacity(16 * 1024);
    let mut at = from;
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => return None,
        }
        // A line still being written: count it once it is whole.
        if line.last() != Some(&b'\n') {
            break;
        }
        at += line.len() as u64;
        if let Some(msg) = prose_of(&line) {
            msgs.push(msg);
        }
    }
    Some(at)
}

fn stat(path: &Path) -> Option<(u64, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some((mtime, meta.len()))
}

fn threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 16)
}

// ─── The index ──────────────────────────────────────────────────────────────

struct Store {
    sessions: HashMap<PathBuf, SessionProse>,
    /// Changed since the last write to disk.
    dirty: bool,
    last_use: Instant,
}

/// The index file: only what cannot be recomputed.
#[derive(Serialize)]
struct DiskOut<'a> {
    version: u32,
    sessions: Vec<DiskSessionOut<'a>>,
}

#[derive(Serialize)]
struct DiskSessionOut<'a> {
    path: Cow<'a, str>,
    mtime: u64,
    len: u64,
    msgs: Vec<(&'a str, &'a str, &'a str)>,
}

#[derive(Deserialize)]
struct DiskIn {
    version: u32,
    sessions: Vec<DiskSessionIn>,
}

#[derive(Deserialize)]
struct DiskSessionIn {
    path: String,
    mtime: u64,
    len: u64,
    msgs: Vec<(String, String, String)>,
}

/// One index file per instance: the daily Arkadia, the Lab and a `tauri dev`
/// build can run side by side, and none of them may rewrite another's index.
fn index_file_name() -> &'static str {
    if crate::lab::LAB {
        "session-index.lab.json"
    } else if cfg!(debug_assertions) {
        "session-index.dev.json"
    } else {
        "session-index.json"
    }
}

fn disk_path() -> Option<PathBuf> {
    Some(
        dirs::data_local_dir()?
            .join("Arkadia")
            .join(index_file_name()),
    )
}

/// The temporary file `path` is written through, named after this process so
/// two instances saving at once never truncate each other's.
fn tmp_path(path: &Path) -> PathBuf {
    path.with_extension(format!("json.{}.tmp", std::process::id()))
}

impl Store {
    fn empty() -> Self {
        Self {
            sessions: HashMap::new(),
            dirty: false,
            last_use: Instant::now(),
        }
    }

    /// The index as the disk holds it; an unknown version or an unreadable
    /// file gives an empty one (rebuilt by the next refresh).
    fn load(path: &Path) -> Self {
        let mut store = Self::empty();
        let Ok(bytes) = std::fs::read(path) else {
            return store;
        };
        let Ok(disk) = serde_json::from_slice::<DiskIn>(&bytes) else {
            return store;
        };
        drop(bytes);
        if disk.version != VERSION {
            return store;
        }
        // Folding 40 M characters is the cost of a load: split it.
        let mut rest = disk.sessions;
        let per = rest.len().div_ceil(threads()).max(1);
        let mut parts: Vec<Vec<DiskSessionIn>> = Vec::new();
        while !rest.is_empty() {
            let tail = rest.split_off(per.min(rest.len()));
            parts.push(std::mem::replace(&mut rest, tail));
        }
        let built: Vec<Vec<(PathBuf, SessionProse)>> = std::thread::scope(|s| {
            let handles: Vec<_> = parts
                .into_iter()
                .map(|part| {
                    s.spawn(move || {
                        part.into_iter()
                            .map(|d| {
                                let msgs = d
                                    .msgs
                                    .into_iter()
                                    .map(|(key, role, text)| Msg::new(key, role == "u", text))
                                    .collect();
                                (
                                    PathBuf::from(d.path),
                                    SessionProse {
                                        mtime: d.mtime,
                                        seen: d.len,
                                        consumed: d.len,
                                        msgs,
                                    },
                                )
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap_or_default())
                .collect()
        });
        store.sessions = built.into_iter().flatten().collect();
        store
    }

    /// Writes the index when it changed: to a temporary file renamed over the
    /// old one, so a crash never leaves half an index behind.
    fn save(&mut self, path: &Path) -> bool {
        if !self.dirty {
            return true;
        }
        let ok = self.write(path).is_ok();
        if ok {
            self.dirty = false;
        }
        ok
    }

    fn write(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = tmp_path(path);
        {
            let file = std::fs::File::create(&tmp)?;
            let mut out = std::io::BufWriter::with_capacity(1 << 20, file);
            let disk = DiskOut {
                version: VERSION,
                sessions: self
                    .sessions
                    .iter()
                    .map(|(p, s)| DiskSessionOut {
                        path: p.to_string_lossy(),
                        mtime: s.mtime,
                        len: s.consumed,
                        msgs: s
                            .msgs
                            .iter()
                            .map(|m| {
                                (
                                    m.key.as_str(),
                                    if m.user { "u" } else { "a" },
                                    m.text.as_str(),
                                )
                            })
                            .collect(),
                    })
                    .collect(),
            };
            serde_json::to_writer(&mut out, &disk)?;
            std::io::Write::flush(&mut out)?;
        }
        std::fs::rename(&tmp, path)
    }

    /// Brings the index in line with `entries`: forgets what is no longer
    /// listed, reads what is new or rewritten whole, and what grew from where
    /// the last read stopped.
    fn refresh(&mut self, entries: &[SessionEntry]) {
        let listed: HashSet<PathBuf> = entries.iter().map(|e| PathBuf::from(&e.path)).collect();
        let before = self.sessions.len();
        self.sessions.retain(|p, _| listed.contains(p));
        self.dirty |= self.sessions.len() != before;

        struct Job {
            path: PathBuf,
            mtime: u64,
            len: u64,
            /// The earlier read an append continues.
            prev: Option<SessionProse>,
        }
        let mut jobs: Vec<Job> = Vec::new();
        for path in listed {
            let Some((mtime, len)) = stat(&path) else {
                self.dirty |= self.sessions.remove(&path).is_some();
                continue;
            };
            let known = self
                .sessions
                .get(&path)
                .map(|s| (s.mtime, s.seen, s.consumed));
            match known {
                Some((m, seen, _)) if m == mtime && seen == len => {}
                Some((_, _, consumed)) if len > consumed => {
                    let prev = self.sessions.remove(&path);
                    jobs.push(Job {
                        path,
                        mtime,
                        len,
                        prev,
                    });
                }
                _ => {
                    self.sessions.remove(&path);
                    jobs.push(Job {
                        path,
                        mtime,
                        len,
                        prev: None,
                    });
                }
            }
        }
        if jobs.is_empty() {
            return;
        }
        // The biggest first, so one 150 MB transcript does not start last.
        jobs.sort_by(|a, b| b.len.cmp(&a.len));
        let jobs: Vec<Mutex<Option<Job>>> = jobs.into_iter().map(|j| Mutex::new(Some(j))).collect();
        let next = AtomicUsize::new(0);
        let done: Mutex<Vec<(PathBuf, Option<SessionProse>, bool)>> = Mutex::new(Vec::new());
        std::thread::scope(|s| {
            for _ in 0..threads().min(jobs.len()) {
                s.spawn(|| loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(slot) = jobs.get(i) else { break };
                    let Some(job) = slot.lock().ok().and_then(|mut j| j.take()) else {
                        continue;
                    };
                    let (mut prose, appended) = match job.prev {
                        Some(prev) => (prev, true),
                        None => (
                            SessionProse {
                                mtime: 0,
                                seen: 0,
                                consumed: 0,
                                msgs: Vec::new(),
                            },
                            false,
                        ),
                    };
                    let reached = read_prose(&job.path, prose.consumed, &mut prose.msgs);
                    let result = reached.map(|at| {
                        let advanced = at != prose.consumed || !appended;
                        prose.consumed = at;
                        prose.mtime = job.mtime;
                        prose.seen = job.len;
                        (prose, advanced)
                    });
                    if let Ok(mut d) = done.lock() {
                        d.push(match result {
                            Some((prose, advanced)) => (job.path, Some(prose), advanced),
                            None => (job.path, None, true),
                        });
                    }
                });
            }
        });
        for (path, prose, advanced) in done.into_inner().unwrap_or_default() {
            self.dirty |= advanced;
            if let Some(prose) = prose {
                self.sessions.insert(path, prose);
            }
        }
    }

    fn message_count(&self) -> usize {
        self.sessions.values().map(|s| s.msgs.len()).sum()
    }

    /// The listed sessions with a message holding every term, in the order of
    /// `entries`.
    fn search(&self, entries: &[SessionEntry], terms: &[String]) -> Vec<SessionMatch> {
        entries
            .iter()
            .filter_map(|e| {
                let prose = self.sessions.get(Path::new(&e.path))?;
                match_session(&e.id, prose, terms)
            })
            .collect()
    }
}

/// One session against the terms. A session surfaces when a SINGLE message
/// holds every term (scattering them across an hours-long conversation is not
/// a match); `count` still tallies every occurrence in the prose.
fn match_session(id: &str, prose: &SessionProse, terms: &[String]) -> Option<SessionMatch> {
    let mut count = 0;
    let mut hits: Vec<usize> = Vec::new();
    for (i, m) in prose.msgs.iter().enumerate() {
        let mut all = true;
        for t in terms {
            let n = m.folded.matches(t.as_str()).count();
            count += n;
            all &= n > 0;
        }
        if all {
            hits.push(i);
        }
    }
    let first = *hits.first()?;
    let first_msg = &prose.msgs[first];
    let excerpt = excerpt_around(&first_msg.text, &first_msg.folded, &terms[0], EXCERPT_PAD)?;
    let passages = hits
        .iter()
        .take(MAX_PASSAGES)
        .map(|&i| passage(&prose.msgs[i], i, terms))
        .collect();
    Some(SessionMatch {
        id: id.to_string(),
        excerpt,
        count,
        messages: hits.len(),
        passages,
        at: hits.iter().copied().take(MAX_AT).collect(),
        prose: prose.msgs.len(),
    })
}

/// A message as a passage: the text around the first term, or its start when
/// it holds none.
fn passage(m: &Msg, at: usize, terms: &[String]) -> Passage {
    let text = terms
        .first()
        .and_then(|t| excerpt_around(&m.text, &m.folded, t, PASSAGE_PAD))
        .unwrap_or_else(|| excerpt_head(&m.text, PASSAGE_PAD * 2));
    Passage {
        role: m.role().to_string(),
        text,
        at,
        key: m.key.clone(),
    }
}

// ─── The loaded index ───────────────────────────────────────────────────────

static STORE: Mutex<Option<Store>> = Mutex::new(None);
static WATCHDOG: Once = Once::new();

fn lock() -> MutexGuard<'static, Option<Store>> {
    STORE.lock().unwrap_or_else(|e| e.into_inner())
}

/// One thread for the process: frees the index once nobody has used it for
/// `IDLE_LIMIT` (a phone search can leave it loaded with no overlay to close).
fn start_watchdog() {
    WATCHDOG.call_once(|| {
        std::thread::spawn(|| loop {
            std::thread::sleep(WATCH_EVERY);
            let mut guard = lock();
            if guard
                .as_ref()
                .is_some_and(|s| s.last_use.elapsed() >= IDLE_LIMIT)
            {
                free(&mut guard);
            }
        });
    });
}

/// Writes the loaded index if it changed, then drops it.
fn free(guard: &mut MutexGuard<'static, Option<Store>>) {
    if let (Some(store), Some(path)) = (guard.as_mut(), disk_path()) {
        store.save(&path);
    }
    **guard = None;
}

/// Runs `f` on the index, loading it from disk first when it is not in memory.
fn with_store<R>(f: impl FnOnce(&mut Store) -> R) -> R {
    start_watchdog();
    let mut guard = lock();
    let store = guard.get_or_insert_with(|| match disk_path() {
        Some(p) => Store::load(&p),
        None => Store::empty(),
    });
    store.last_use = Instant::now();
    let out = f(store);
    store.last_use = Instant::now();
    out
}

/// The matches of `terms` (folded, see `query_terms`) among `entries`, on an
/// index brought up to date first. Called by the search commands.
pub(crate) fn search_entries(entries: &[SessionEntry], terms: &[String]) -> Vec<SessionMatch> {
    with_store(|store| {
        store.refresh(entries);
        store.search(entries, terms)
    })
}

/// Loads (disk) and updates (changed transcripts) the index.
#[tauri::command(async)]
pub fn warm_session_index(sessions: State<'_, SessionIndex>) -> Result<IndexStats, String> {
    let started = Instant::now();
    let entries = scan(&sessions);
    Ok(with_store(|store| {
        store.refresh(&entries);
        // Written now rather than at release: the first build takes seconds,
        // and an app closed with the layer open would lose it.
        if let Some(path) = disk_path() {
            store.save(&path);
        }
        IndexStats {
            sessions: store.sessions.len(),
            messages: store.message_count(),
            ms: started.elapsed().as_millis() as u64,
        }
    }))
}

/// Writes the index to disk if it changed, then frees its memory.
#[tauri::command(async)]
pub fn release_session_index() {
    free(&mut lock());
}

/// One prose message of a transcript, for a hovered dot.
#[tauri::command(async)]
pub fn session_passage(path: String, at: usize, query: String) -> Option<Passage> {
    // The page hands the path over: only a drive letter is looked up.
    if !crate::media::is_on_local_disk(Path::new(&path)) {
        return None;
    }
    let terms = crate::sessions::query_terms(&query);
    with_store(|store| {
        let m = store.sessions.get(Path::new(&path))?.msgs.get(at)?;
        Some(passage(m, at, &terms))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::query_terms;
    use std::io::Write;

    fn tmp_dir() -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("arkadia-session-search-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn user(uuid: &str, text: &str) -> String {
        format!(
            r#"{{"type":"user","uuid":"{uuid}","message":{{"role":"user","content":"{text}"}}}}"#
        )
    }

    fn claude(uuid: &str, blocks: &str) -> String {
        format!(
            r#"{{"type":"assistant","uuid":"{uuid}","message":{{"id":"msg_1","role":"assistant","content":[{blocks}]}}}}"#
        )
    }

    fn text_block(text: &str) -> String {
        format!(r#"{{"type":"text","text":"{text}"}}"#)
    }

    fn write(dir: &Path, name: &str, lines: &[String]) -> PathBuf {
        let p = dir.join(name);
        let mut f = std::fs::File::create(&p).unwrap();
        for l in lines {
            writeln!(f, "{l}").unwrap();
        }
        p
    }

    fn append(path: &Path, lines: &[String]) {
        let mut f = std::fs::OpenOptions::new().append(true).open(path).unwrap();
        for l in lines {
            writeln!(f, "{l}").unwrap();
        }
    }

    fn entry(path: &Path) -> SessionEntry {
        SessionEntry {
            id: path.file_stem().unwrap().to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            cwd: String::new(),
            title: String::new(),
            from_prompt: false,
            mtime: stat(path).map(|s| s.0).unwrap_or(0),
        }
    }

    fn found(store: &Store, entries: &[SessionEntry], query: &str) -> Vec<SessionMatch> {
        store.search(entries, &query_terms(query))
    }

    #[test]
    fn a_session_matches_when_one_message_holds_every_term_accents_ignored() {
        let dir = tmp_dir();
        let together = write(
            &dir,
            "together.jsonl",
            &[claude(
                "a1",
                &text_block("Le mode PLEIN ÉCRAN ne marche pas"),
            )],
        );
        let scattered = write(
            &dir,
            "scattered.jsonl",
            &[
                user("u1", "passe en plein écran"),
                claude("a2", &text_block("le bug vient du rendu")),
            ],
        );
        let entries = [entry(&together), entry(&scattered)];
        let mut store = Store::empty();
        store.refresh(&entries);

        let hits = found(&store, &entries, "plein ecran");
        assert_eq!(hits.len(), 2, "both hold the two words in one message");
        let hits = found(&store, &entries, "plein rendu");
        assert!(
            hits.is_empty(),
            "terms spread over two messages must not match"
        );
        let hits = found(&store, &entries, "ecran");
        assert_eq!(hits[0].id, "together");
        assert_eq!(hits[0].excerpt, "Le mode PLEIN ÉCRAN ne marche pas");
        assert_eq!(hits[0].count, 1);
    }

    #[test]
    fn a_match_reports_its_messages_positions_and_passages() {
        let dir = tmp_dir();
        let p = write(
            &dir,
            "s.jsonl",
            &[
                user("u1", "bonjour"),
                claude("a1", &text_block("sentry est branché")),
                user("u2", "et sentry côté téléphone ?"),
                claude("a2", &text_block("oui, Sentry aussi, sentry encore")),
                user("u3", "merci"),
            ],
        );
        let entries = [entry(&p)];
        let mut store = Store::empty();
        store.refresh(&entries);
        let hit = &found(&store, &entries, "sentry")[0];
        assert_eq!(hit.prose, 5);
        assert_eq!(hit.messages, 3);
        assert_eq!(hit.at, [1, 2, 3]);
        assert_eq!(hit.count, 4);
        let roles: Vec<&str> = hit.passages.iter().map(|p| p.role.as_str()).collect();
        assert_eq!(roles, ["assistant", "user", "assistant"]);
        assert_eq!(hit.passages[2].at, 3);
        assert_eq!(hit.passages[2].text, "oui, Sentry aussi, sentry encore");
    }

    #[test]
    fn the_key_is_the_chat_item_id() {
        let dir = tmp_dir();
        let p = write(
            &dir,
            "k.jsonl",
            &[
                user("uuid-user", "question"),
                // The first text block is the second block: a thought comes first.
                claude(
                    "uuid-claude",
                    r#"{"type":"thinking","thinking":"hmm"},{"type":"text","text":"réponse"},{"type":"text","text":"suite"}"#,
                ),
            ],
        );
        let mut msgs = Vec::new();
        read_prose(&p, 0, &mut msgs).unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].key, "uuid-user");
        assert!(msgs[0].user);
        assert_eq!(msgs[1].key, "uuid-claude:1");
        assert_eq!(msgs[1].text, "réponse\nsuite");
    }

    #[test]
    fn tool_traffic_injected_turns_and_side_chains_are_not_prose() {
        let dir = tmp_dir();
        let p = write(
            &dir,
            "n.jsonl",
            &[
                claude("a1", r#"{"type":"tool_use","id":"t","name":"Bash","input":{"command":"git worktree list"}}"#),
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"worktree"}]}}"#.to_string(),
                r#"{"type":"user","uuid":"u2","isMeta":true,"message":{"role":"user","content":"skill worktree"}}"#.to_string(),
                r#"{"type":"user","uuid":"u3","isCompactSummary":true,"message":{"role":"user","content":"résumé worktree"}}"#.to_string(),
                r#"{"type":"assistant","uuid":"a2","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"worktree"}]}}"#.to_string(),
                r#"{"type":"queue-operation","operation":"enqueue","content":"worktree"}"#.to_string(),
                "not json at all".to_string(),
                claude("a3", &text_block("le worktree apparaît")),
            ],
        );
        let mut msgs = Vec::new();
        read_prose(&p, 0, &mut msgs).unwrap();
        assert_eq!(
            msgs.iter().map(|m| m.key.as_str()).collect::<Vec<_>>(),
            ["a3:0"]
        );
    }

    #[test]
    fn a_grown_transcript_is_read_from_where_it_stopped() {
        let dir = tmp_dir();
        let p = write(
            &dir,
            "g.jsonl",
            &[user("u1", "premier"), claude("a1", &text_block("deux"))],
        );
        let entries = [entry(&p)];
        let mut store = Store::empty();
        store.refresh(&entries);
        let first_len = store.sessions[&p].consumed;
        assert_eq!(store.sessions[&p].msgs.len(), 2);

        // An unfinished last line is not counted until it is whole.
        let mut f = std::fs::OpenOptions::new().append(true).open(&p).unwrap();
        write!(f, "{}", user("u2", "trois")).unwrap();
        drop(f);
        store.refresh(&entries);
        assert_eq!(store.sessions[&p].msgs.len(), 2);
        assert_eq!(store.sessions[&p].consumed, first_len);

        append(&p, &[String::new(), claude("a2", &text_block("quatre"))]);
        store.refresh(&entries);
        let keys: Vec<&str> = store.sessions[&p]
            .msgs
            .iter()
            .map(|m| m.key.as_str())
            .collect();
        assert_eq!(keys, ["u1", "a1:0", "u2", "a2:0"], "no message read twice");
        assert_eq!(
            store.sessions[&p].consumed,
            std::fs::metadata(&p).unwrap().len()
        );
        assert!(store.dirty);
    }

    #[test]
    fn a_rewritten_transcript_is_read_whole_and_an_unlisted_one_is_forgotten() {
        let dir = tmp_dir();
        let p = write(
            &dir,
            "r.jsonl",
            &[user("u1", "ancien contenu assez long"), user("u2", "suite")],
        );
        let other = write(&dir, "o.jsonl", &[user("o1", "autre")]);
        let mut store = Store::empty();
        store.refresh(&[entry(&p), entry(&other)]);
        assert_eq!(store.sessions.len(), 2);

        write(&dir, "r.jsonl", &[user("n1", "neuf")]);
        // Make sure the rewrite shows as a change even on a coarse clock.
        store.sessions.get_mut(&p).unwrap().mtime = 1;
        store.refresh(&[entry(&p)]);
        assert_eq!(
            store.sessions.len(),
            1,
            "the unlisted transcript is dropped"
        );
        let keys: Vec<&str> = store.sessions[&p]
            .msgs
            .iter()
            .map(|m| m.key.as_str())
            .collect();
        assert_eq!(keys, ["n1"]);
    }

    #[test]
    fn each_process_writes_through_its_own_temporary_file() {
        let tmp = tmp_path(Path::new(r"C:\data\session-index.json"));
        let name = tmp.file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(
            name,
            format!("session-index.json.{}.tmp", std::process::id())
        );
        assert!(index_file_name().starts_with("session-index"));
    }

    #[test]
    fn a_passage_is_refused_outside_a_local_drive() {
        for p in [
            r"\\serveur\partage\x.jsonl",
            r"/\serveur\partage\x.jsonl",
            r"\\.\pipe\x",
            "relative.jsonl",
        ] {
            assert!(
                session_passage(p.into(), 0, "ecran".into()).is_none(),
                "{p}"
            );
        }
    }

    #[test]
    fn the_index_survives_a_round_trip_through_the_disk() {
        let dir = tmp_dir();
        let p = write(
            &dir,
            "d.jsonl",
            &[
                user("u1", "Écran \\\"large\\\""),
                claude("a1", &text_block("réponse\\nsur deux lignes")),
            ],
        );
        let entries = [entry(&p)];
        let mut store = Store::empty();
        store.refresh(&entries);
        let file = dir.join("nested").join("session-index.json");
        assert!(store.save(&file));
        assert!(!store.dirty);
        assert!(!tmp_path(&file).exists(), "temporary file left behind");

        let mut back = Store::load(&file);
        assert_eq!(back.sessions[&p].msgs, store.sessions[&p].msgs);
        assert_eq!(back.sessions[&p].msgs[0].folded, "ecran \"large\"");
        // Nothing changed on disk since: no re-read, nothing to write.
        back.refresh(&entries);
        assert!(!back.dirty);
        assert_eq!(found(&back, &entries, "ecran large").len(), 1);

        // Unknown version or garbage: an empty index, rebuilt on the next refresh.
        std::fs::write(&file, r#"{"version":99,"sessions":[]}"#).unwrap();
        assert!(Store::load(&file).sessions.is_empty());
        std::fs::write(&file, "{ truncated").unwrap();
        let mut rebuilt = Store::load(&file);
        assert!(rebuilt.sessions.is_empty());
        rebuilt.refresh(&entries);
        assert_eq!(rebuilt.sessions[&p].msgs.len(), 2);
    }

    #[test]
    fn a_passage_is_cut_around_the_first_term_or_starts_at_the_beginning() {
        let long = format!("{} CIBLE {}", "a".repeat(400), "b".repeat(400));
        let m = Msg::new("k".into(), true, long);
        let around = passage(&m, 4, &query_terms("cible"));
        assert!(around.text.starts_with('…') && around.text.ends_with('…'));
        assert!(around.text.contains("CIBLE"));
        assert_eq!(
            (around.role.as_str(), around.at, around.key.as_str()),
            ("user", 4, "k")
        );
        let head = passage(&m, 4, &query_terms("absent"));
        assert!(head.text.starts_with("aaa") && head.text.ends_with('…'));
    }

    /// Manual diagnostic against the real `~/.claude/projects` (machine
    /// dependent, hence ignored): first build, reload from disk, searches, file
    /// size and memory. `cargo test --release --lib -- --ignored --nocapture
    /// real_index`.
    #[test]
    #[ignore]
    fn real_index() {
        let sessions = SessionIndex::default();
        let entries = scan(&sessions);
        let file = tmp_dir().join("session-index.json");

        let t = Instant::now();
        let mut store = Store::empty();
        store.refresh(&entries);
        println!(
            "first build   {:?} · {} sessions · {} messages",
            t.elapsed(),
            store.sessions.len(),
            store.message_count()
        );

        let t = Instant::now();
        assert!(store.save(&file));
        println!(
            "write         {:?} · {:.1} MB",
            t.elapsed(),
            std::fs::metadata(&file).unwrap().len() as f64 / 1e6
        );

        let t = Instant::now();
        let mut store = Store::load(&file);
        println!("load          {:?}", t.elapsed());
        let t = Instant::now();
        store.refresh(&entries);
        println!(
            "refresh       {:?} (nothing changed: stats only) · dirty {}",
            t.elapsed(),
            store.dirty
        );

        let chars: usize = store
            .sessions
            .values()
            .flat_map(|s| &s.msgs)
            .map(|m| m.text.chars().count())
            .sum();
        let bytes: usize = store
            .sessions
            .values()
            .flat_map(|s| &s.msgs)
            .map(|m| m.key.len() + m.text.len() + m.folded.len())
            .sum();
        println!(
            "prose         {chars} chars · {:.0} MB of strings",
            bytes as f64 / 1e6
        );
        if cfg!(windows) {
            let pid = std::process::id();
            let out = std::process::Command::new("tasklist")
                .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
                .output();
            if let Ok(out) = out {
                println!(
                    "tasklist      {}",
                    String::from_utf8_lossy(&out.stdout).trim()
                );
            }
        }

        for q in ["sentry", "plein écran", "plein ecran"] {
            let t = Instant::now();
            let hits = store.search(&entries, &query_terms(q));
            println!("{q:?} → {} sessions in {:?}", hits.len(), t.elapsed());
            if let Some(h) = hits.first() {
                println!(
                    "   {} · {} messages of {} · e.g. {}",
                    h.id, h.messages, h.prose, h.excerpt
                );
            }
        }
    }
}
