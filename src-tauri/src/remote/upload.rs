//! Files dropped or pasted on the Mac page (`/upload`, client devices only):
//! the Mac's file lands on this PC, where the sessions run, and its path here
//! goes where the desktop would put the dropped file's own (a chat's cards,
//! a terminal's prompt).
//!
//! Each lands in `answer-images\mac` of Arkadia's local folder: inside the
//! folder every chat session may read without asking (`answerImagesRoots`,
//! `chat-server/answerImages.ts`). Only a file name is taken from the client,
//! cleaned (`file_name`), never a folder; a name in use gets a number, never
//! overwrites. The body is streamed to a hidden `.part` file (`create_part`,
//! `write_body`), never held whole in memory, and gets its name only once
//! whole (`publish`): a process that quits in the middle leaves no cut file
//! under a name a chat is given. Files older than `KEEP`, and `.part` files
//! idle for `PART_KEEP`, are pruned at the next upload.
//!
//! The other machine's Arkadia sends its files through the peer link
//! instead, both ways (`peer_upload`, lot 3b of « Égalité pc1 / Mac »,
//! `docs/portage-mac.md`): one part at a time, kept in `peer_upload_dir`
//! under the same rules.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use base64::Engine;
use futures_util::{Stream, StreamExt};
use parking_lot::Mutex;
use tokio::io::{AsyncWrite, AsyncWriteExt};

use crate::media::PEER_CHUNK;
use crate::popup::log_line;

/// Largest file the Mac may send: a screen recording of a few minutes.
pub const MAX_UPLOAD: usize = 200 * 1024 * 1024;

/// Names numbered `name (2)`… up to this one before a dated one: pasted
/// screenshots are all `image.png`, and a count with no end would cost one
/// more try per paste for the month they are kept.
const NUMBERED: u64 = 9;

/// As long as the answers' images (`KEEP_MS`): a resumed session may read
/// them again.
const KEEP: Duration = Duration::from_secs(30 * 86_400);

/// A `.part` file (`create_part`) untouched for this long is a dead
/// upload's: the process writing it quit in the middle, its `Partial` never
/// ran. Far above a live one's pauses (a peer part comes within `PEER_IDLE`,
/// a body streams), whose last write time moves at each write.
const PART_KEEP: Duration = Duration::from_secs(3600);

/// Longest name kept, in chars (extension included).
const MAX_NAME: usize = 120;

/// `answer-images` of Arkadia's local folder, which every chat session may
/// read without asking (`answerImagesRoots`): `%LOCALAPPDATA%\Arkadia` on
/// pc1, `~/Library/Application Support/Arkadia` on the Mac, as
/// `arkadiaDataDir` (`chat-server/platform.ts`) has it.
pub(crate) fn answer_images() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Arkadia")
        .join("answer-images")
}

/// The folder the uploads land in.
pub fn upload_dir() -> PathBuf {
    answer_images().join("mac")
}

/// `raw` (the name the Mac gave) as a plain Windows file name: its last
/// component only, without control characters nor `<>:"/\|?*` (a folder, a
/// drive, an alternate stream) nor what pwsh reads inside the double quotes
/// the path is typed in: `$`, `` ` `` (`$(…)` runs there) and the curly
/// double quotes `“”„`, which close the string as `"` does. Nor the trailing
/// dots and spaces Windows drops; at most `MAX_NAME` chars with the extension
/// kept. A device name (`CON`, `NUL.txt`…) gets a `_` before it. `None` if
/// nothing is left.
pub fn file_name(raw: &str) -> Option<String> {
    let last = raw.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = last
        .chars()
        .filter(|c| !c.is_control() && !r#"<>:"/\|?*$`“”„"#.contains(*c))
        .collect();
    let clean = clean.trim().trim_end_matches(['.', ' ']);
    if clean.is_empty() || clean.chars().all(|c| c == '.') {
        return None;
    }
    let (stem, ext) = split_ext(clean);
    let room = MAX_NAME.saturating_sub(ext.chars().count()).max(1);
    let stem: String = stem.chars().take(room).collect();
    let stem = stem.trim_end_matches(['.', ' ']);
    let stem = if is_device_name(stem) {
        format!("_{stem}")
    } else {
        stem.to_string()
    };
    if stem.is_empty() {
        return None;
    }
    Some(format!("{stem}{ext}"))
}

/// `name` split before its extension's dot (`.png`), if it has a short one.
fn split_ext(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(i) if i > 0 && name.len() - i <= 10 => name.split_at(i),
        _ => (name, ""),
    }
}

/// A Windows device name, which opens the device whatever the extension.
fn is_device_name(stem: &str) -> bool {
    let base = stem.split('.').next().unwrap_or_default().trim_end();
    let upper = base.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|p| {
        upper.strip_prefix(p).is_some_and(|n| {
            let mut chars = n.chars();
            matches!((chars.next(), chars.next()),
                    (Some(c), None) if c.is_ascii_digit() || "¹²³".contains(c))
        })
    })
}

/// The names a file called `name` may take in `dir`, in order: `name`,
/// `name (2)`… up to `NUMBERED`, then `name (<ms since 1970>)`,
/// `name (<ms>-2)`…, without end.
fn candidates(dir: &Path, name: &str, now: SystemTime) -> impl Iterator<Item = PathBuf> {
    let (stem, ext) = split_ext(name);
    let (dir, name, stem, ext) = (
        dir.to_path_buf(),
        name.to_owned(),
        stem.to_owned(),
        ext.to_owned(),
    );
    let stamp = now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default();
    (1u64..).map(move |n| match n {
        1 => dir.join(&name),
        2..=NUMBERED => dir.join(format!("{stem} ({n}){ext}")),
        _ if n == NUMBERED + 1 => dir.join(format!("{stem} ({stamp}){ext}")),
        _ => dir.join(format!("{stem} ({stamp}-{}){ext}", n - NUMBERED)),
    })
}

/// A new hidden file of `dir`, `.<uuid>.part`, open for writing, and its
/// path: a file is written there until whole, then `publish` names it. A
/// process that quits in the middle (its `Partial` never runs) leaves it
/// under no name a chat is ever given, and `prune` removes it.
pub fn create_part(dir: &Path) -> io::Result<(File, PathBuf)> {
    fs::create_dir_all(dir)?;
    let path = dir.join(format!(".{}.part", uuid::Uuid::new_v4()));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)?;
    Ok((file, path))
}

/// Whether `name` is a `create_part` file's: its UUID in the hyphenated
/// form `create_part` writes (36 characters), no other spelling.
fn is_part(name: &OsStr) -> bool {
    name.to_str()
        .and_then(|n| n.strip_prefix('.'))
        .and_then(|n| n.strip_suffix(".part"))
        .is_some_and(|id| id.len() == 36 && uuid::Uuid::parse_str(id).is_ok())
}

/// Gives `part`, a whole file of `dir` (`create_part`, closed), the name
/// `name` there, or `name (2)`… (`candidates`): never an existing file's. A
/// hard link is only ever made where no file is, on Windows
/// (`CreateHardLinkW`) as on macOS (`link`), where a rename would replace
/// one (`MoveFileExW` with `MOVEFILE_REPLACE_EXISTING`, `rename`). The new
/// path; `part` stays, for its `Partial` to remove.
pub fn publish(part: &Path, dir: &Path, name: &str, now: SystemTime) -> io::Result<PathBuf> {
    // Ends: each try names another file, and a folder holds a finite count.
    for candidate in candidates(dir, name, now) {
        match fs::hard_link(part, &candidate) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::ErrorKind::AlreadyExists.into())
}

/// A `.part` file (`create_part`), removed when dropped: the handler may be
/// dropped in the middle of the body (a closed connection), never to reach
/// its own clean-up. Once `publish` named the whole file, dropping it
/// removes the `.part` name alone: the file stays under its own.
pub struct Partial(PathBuf);

impl Partial {
    pub fn new(path: PathBuf) -> Self {
        Self(path)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Partial {
    fn drop(&mut self) {
        // Removed even while a write is still open on it (std shares
        // delete), at its last handle's close.
        let _ = fs::remove_file(&self.0);
    }
}

/// Why a body was not written whole: the caller removes the file.
#[derive(Debug)]
pub enum WriteError {
    /// Past the limit: 413.
    TooBig,
    /// The body broke off (a cut connection): 400, never "too big".
    Body,
    /// The disk refused: 500.
    Disk(io::Error),
}

/// Writes the chunks of `body` to `out`, up to `max` bytes in all. The
/// bytes written.
pub async fn write_body<W, S, E>(out: &mut W, body: S, max: usize) -> Result<usize, WriteError>
where
    W: AsyncWrite + Unpin,
    S: Stream<Item = Result<Bytes, E>>,
{
    let mut body = std::pin::pin!(body);
    let mut total = 0usize;
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|_| WriteError::Body)?;
        total = total.saturating_add(chunk.len());
        if total > max {
            return Err(WriteError::TooBig);
        }
        out.write_all(&chunk).await.map_err(WriteError::Disk)?;
    }
    // A tokio file's write ends in the background: only `flush` waits for it.
    out.flush().await.map_err(WriteError::Disk)?;
    Ok(total)
}

/// Removes the files of `dir` last written before `now - KEEP`, and the
/// `.part` files (`create_part`) untouched for `PART_KEEP`: left by a
/// process that quit in the middle. Never every `.part`: another Arkadia
/// sharing the folder (`tauri dev` beside the daily app) may be writing one.
pub fn prune(dir: &Path, now: SystemTime) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let part = is_part(&entry.file_name());
        // A `.part` may be open for writing: on Windows the folder's entry
        // can lag behind its writes, the file's own metadata does not.
        let meta = if part {
            fs::symlink_metadata(entry.path())
        } else {
            entry.metadata()
        };
        let Ok(meta) = meta else { continue };
        let keep = if part { PART_KEEP } else { KEEP };
        let old = meta
            .modified()
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > keep);
        if meta.is_file() && old {
            let _ = fs::remove_file(entry.path());
        }
    }
}

// ─── The other machine's files (`peer_upload`, lot 3b) ─────────────────────

/// The folder the other machine's files land in through the peer link: the
/// Mac's in `mac` on pc1, as the thin client's (`upload_dir`), pc1's in
/// `pc1` on the Mac. Both in `answer-images`, which the chats there read.
pub fn peer_upload_dir() -> PathBuf {
    answer_images().join(if cfg!(target_os = "macos") {
        "pc1"
    } else {
        "mac"
    })
}

/// Longest name a part may give, in bytes, before `file_name` cuts it.
pub(crate) const PEER_NAME_MAX: usize = 1024;

/// Longest base64 text of a part: `PEER_CHUNK` bytes, as `peer_media_read`.
pub(crate) const PEER_PART_B64: usize = (4 * PEER_CHUNK.div_ceil(3)) as usize;

/// Files received at once: each holds an open file until its last part.
const PEER_OPEN_MAX: usize = 4;

/// A file whose next part has not come for this long is dropped, its part
/// written so far removed: the other machine gave up, or its link went
/// (each call waits 10 s at most, `CALL_TIMEOUT`).
const PEER_IDLE: Duration = Duration::from_secs(30);

/// `raw`, the name the other machine gave a file, as it is written here
/// (`file_name`), or `None` when it names more than a file: a folder, `.`
/// or `..`, a NUL, or past `PEER_NAME_MAX`. The page sends a file's own
/// name: one with a separator is refused, never cut to its last part.
pub(crate) fn peer_file_name(raw: &str) -> Option<String> {
    if raw.len() > PEER_NAME_MAX || raw.contains(['/', '\\', '\0']) || raw == "." || raw == ".." {
        return None;
    }
    file_name(raw)
}

/// Where a part goes: a new file of this name, or the file `uploadId` the
/// answer to its first part gave.
#[derive(Debug)]
pub(crate) enum PartOf {
    New(String),
    Next(String),
}

/// One part of a file of the other machine, as the link checked it
/// (`peer_link::check_upload`), its bytes decoded.
#[derive(Debug)]
pub(crate) struct PeerPart {
    pub pane: String,
    pub of: PartOf,
    pub offset: u64,
    pub data: Vec<u8>,
    pub last: bool,
}

/// What a part's sender is told: the id its next parts name, or, after the
/// last, the file's path here.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(untagged)]
pub(crate) enum PeerUploadAnswer {
    Next {
        #[serde(rename = "uploadId")]
        upload_id: String,
    },
    Done {
        path: String,
    },
}

/// Why a part was refused: logged and answered as is, never with the
/// file's name nor a byte of it. Past the first part, a refusal ends the
/// file: its part written so far is removed.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum UploadRefusal {
    /// A name that names more than a file (`peer_file_name`).
    BadName,
    /// Not base64, past `PEER_CHUNK`, or an empty part that is not the last.
    BadData,
    /// No file of this id open here for this pane: never started, ended,
    /// or dropped (`PEER_IDLE`).
    Unknown,
    /// Not where the bytes written so far end.
    BadOffset,
    /// Past `MAX_UPLOAD`.
    TooLarge,
    /// `PEER_OPEN_MAX` files open already.
    TooMany,
    /// The disk refused.
    NotWritten,
}

impl UploadRefusal {
    pub(crate) fn reason(self) -> &'static str {
        match self {
            UploadRefusal::BadName => "not a file name",
            UploadRefusal::BadData => "bad part",
            UploadRefusal::Unknown => "no such upload",
            UploadRefusal::BadOffset => "offset not where the file ends",
            UploadRefusal::TooLarge => "file too large",
            UploadRefusal::TooMany => "too many files at once",
            UploadRefusal::NotWritten => "file not written",
        }
    }
}

/// A file being received, between two parts.
struct Incoming {
    /// The pane it is for: each part names it again.
    pane: String,
    /// The file's cleaned name (`peer_file_name`), given at its last part.
    name: String,
    /// Declared before `partial`: closed before the file is removed.
    file: File,
    partial: Partial,
    written: u64,
    touched: Instant,
}

/// The files being received from the other machine, by the id this machine
/// gave each (`uploadId`, a UUID): a part only ever reaches a file its own
/// first part created here.
pub(crate) struct PeerUploads {
    open: HashMap<String, Incoming>,
    /// Bytes a file holds at most: `MAX_UPLOAD` (smaller in tests).
    max: u64,
}

impl Default for PeerUploads {
    fn default() -> Self {
        Self {
            open: HashMap::new(),
            max: MAX_UPLOAD as u64,
        }
    }
}

impl PeerUploads {
    /// Drops the files idle for `PEER_IDLE`: their parts are removed.
    pub(crate) fn sweep(&mut self, now: Instant) {
        self.open
            .retain(|_, file| now.saturating_duration_since(file.touched) < PEER_IDLE);
    }

    fn is_open(&self, id: &str) -> bool {
        self.open.contains_key(id)
    }

    /// Ends file `id`, its part written so far removed.
    fn end(&mut self, id: &str) {
        self.open.remove(id);
    }

    /// Writes `part` to its file in `dir` (a new `.part`, the old ones pruned
    /// first), exactly where the bytes so far end and never past
    /// `MAX_UPLOAD`. The last part closes the file, names it (`publish`:
    /// its cleaned name, never over an existing file) and answers its path.
    pub(crate) fn receive(
        &mut self,
        dir: &Path,
        part: PeerPart,
        now: Instant,
        clock: SystemTime,
    ) -> Result<PeerUploadAnswer, UploadRefusal> {
        self.sweep(now);
        if part.data.len() as u64 > PEER_CHUNK || (part.data.is_empty() && !part.last) {
            // A bad part ends its file too.
            if let PartOf::Next(id) = &part.of {
                self.end(id);
            }
            return Err(UploadRefusal::BadData);
        }
        let (id, mut incoming) = match part.of {
            PartOf::New(name) => {
                if part.offset != 0 {
                    return Err(UploadRefusal::BadOffset);
                }
                let name = peer_file_name(&name).ok_or(UploadRefusal::BadName)?;
                if self.open.len() >= PEER_OPEN_MAX {
                    return Err(UploadRefusal::TooMany);
                }
                prune(dir, clock);
                let (file, path) = create_part(dir).map_err(|_| UploadRefusal::NotWritten)?;
                let incoming = Incoming {
                    pane: part.pane,
                    name,
                    file,
                    partial: Partial::new(path),
                    written: 0,
                    touched: now,
                };
                (uuid::Uuid::new_v4().to_string(), incoming)
            }
            PartOf::Next(id) => {
                // Out of the map: any refusal below drops it, and its file.
                let incoming = self.open.remove(&id).ok_or(UploadRefusal::Unknown)?;
                if incoming.pane != part.pane {
                    return Err(UploadRefusal::Unknown);
                }
                (id, incoming)
            }
        };
        if part.offset != incoming.written {
            return Err(UploadRefusal::BadOffset);
        }
        let written = incoming.written + part.data.len() as u64;
        if written > self.max {
            return Err(UploadRefusal::TooLarge);
        }
        incoming
            .file
            .write_all(&part.data)
            .map_err(|_| UploadRefusal::NotWritten)?;
        incoming.written = written;
        incoming.touched = now;
        if part.last {
            let Incoming {
                name,
                file,
                partial,
                ..
            } = incoming;
            // Closed, never synced: its bytes are the system's, which every
            // reader goes through (as `/upload`'s `flush`), and a sync of
            // 200 MB under `PEER_UPLOADS` could outlast the link's wait.
            drop(file);
            let path = publish(partial.path(), dir, &name, clock)
                .map_err(|_| UploadRefusal::NotWritten)?;
            // Its `.part` name removed: the file stays under `path`.
            drop(partial);
            return Ok(PeerUploadAnswer::Done {
                path: path.to_string_lossy().into_owned(),
            });
        }
        self.open.insert(id.clone(), incoming);
        Ok(PeerUploadAnswer::Next { upload_id: id })
    }
}

/// Never dropped: at the process's exit, the `.part` files of the uploads
/// still open stay, under no name a chat is given, until `prune`.
static PEER_UPLOADS: LazyLock<Mutex<PeerUploads>> = LazyLock::new(Default::default);

/// A call's fields as a part: the file it goes to and its bytes. A refusal
/// comes with the id of the file it ends, when the call names one: a bad
/// call ends its file, as any refused part.
pub(crate) fn decode_part(
    name: Option<String>,
    upload_id: Option<String>,
    data: &str,
) -> Result<(PartOf, Vec<u8>), (UploadRefusal, Option<String>)> {
    let of = match (name, upload_id) {
        (Some(name), None) => PartOf::New(name),
        (None, Some(id)) => PartOf::Next(id),
        (Some(_), Some(id)) => return Err((UploadRefusal::BadName, Some(id))),
        (None, None) => return Err((UploadRefusal::BadName, None)),
    };
    let data = if data.len() > PEER_PART_B64 {
        Err(UploadRefusal::BadData)
    } else {
        base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|_| UploadRefusal::BadData)
    };
    match data {
        Ok(data) => Ok((of, data)),
        Err(refusal) => match of {
            PartOf::Next(id) => Err((refusal, Some(id))),
            PartOf::New(_) => Err((refusal, None)),
        },
    }
}

/// Drops file `id` once idle for `PEER_IDLE` (`PeerUploads::sweep`), and
/// stops when it is gone: a file the other machine never ends leaves no
/// part behind.
fn watch_idle(id: String) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(PEER_IDLE).await;
            let id = id.clone();
            let open = tauri::async_runtime::spawn_blocking(move || {
                let mut uploads = PEER_UPLOADS.lock();
                uploads.sweep(Instant::now());
                uploads.is_open(&id)
            })
            .await
            .unwrap_or(false);
            if !open {
                break;
            }
        }
    });
}

/// One part of a file the other machine sends for one of this machine's
/// panes (lot 3b of « Égalité pc1 / Mac »): its first part names the file
/// (`name`) and gets back the `uploadId` the next ones name; the last
/// (`last`) gets back the file's path here, which the other machine puts in
/// the pane. Parts of `PEER_CHUNK` bytes at most, in base64, one after the
/// other (`offset`: where the bytes so far end), `MAX_UPLOAD` in all.
/// Only through the peer link: the hidden webview its calls run as
/// (`client::PEER_LABEL`), after the link checked the call
/// (`peer_link::check_upload`: a pane of this machine, the listed fields).
/// A refusal is logged with its reason alone.
#[tauri::command]
pub async fn peer_upload(
    webview: tauri::Webview,
    pane_id: String,
    upload_id: Option<String>,
    name: Option<String>,
    offset: u64,
    data: String,
    last: bool,
) -> Result<PeerUploadAnswer, String> {
    if webview.label() != super::client::PEER_LABEL {
        log_line("[peer] upload refused: not the peer link");
        return Err("only the other machine's link sends a file this way".into());
    }
    let received = tauri::async_runtime::spawn_blocking(move || {
        let (of, data) = match decode_part(name, upload_id, &data) {
            Ok(part) => part,
            Err((refusal, ends)) => {
                if let Some(id) = ends {
                    PEER_UPLOADS.lock().end(&id);
                }
                return Err(refusal);
            }
        };
        let part = PeerPart {
            pane: pane_id,
            of,
            offset,
            data,
            last,
        };
        let fresh = matches!(part.of, PartOf::New(_));
        let dir = peer_upload_dir();
        let answer = PEER_UPLOADS
            .lock()
            .receive(&dir, part, Instant::now(), SystemTime::now())?;
        Ok((answer, fresh))
    })
    .await
    .map_err(|e| e.to_string())?;
    match received {
        Ok((answer, fresh)) => {
            match &answer {
                PeerUploadAnswer::Next { upload_id } if fresh => watch_idle(upload_id.clone()),
                PeerUploadAnswer::Done { .. } => log_line("[peer] file received"),
                PeerUploadAnswer::Next { .. } => {}
            }
            Ok(answer)
        }
        Err(refusal) => {
            log_line(&format!("[peer] upload refused: {}", refusal.reason()));
            Err(refusal.reason().to_owned())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_never_names_a_folder_a_drive_or_a_stream() {
        assert_eq!(file_name("capture.png").as_deref(), Some("capture.png"));
        assert_eq!(
            file_name("Capture d'écran 2026.png").as_deref(),
            Some("Capture d'écran 2026.png")
        );
        assert_eq!(file_name("../../evil.exe").as_deref(), Some("evil.exe"));
        assert_eq!(file_name(r"..\..\evil.exe").as_deref(), Some("evil.exe"));
        assert_eq!(file_name(r"C:\Windows\x.dll").as_deref(), Some("x.dll"));
        assert_eq!(file_name("C:x.txt").as_deref(), Some("Cx.txt"));
        assert_eq!(file_name("a.txt:stream").as_deref(), Some("a.txtstream"));
        assert_eq!(file_name("a\u{0}b\n.png").as_deref(), Some("ab.png"));
        assert_eq!(file_name(r#"a"b<c>|?*.png"#).as_deref(), Some("abc.png"));
        assert_eq!(file_name("note.txt. . ").as_deref(), Some("note.txt"));
        assert_eq!(file_name("a$(calc)`b.png").as_deref(), Some("a(calc)b.png"));
        assert_eq!(file_name("a“;calc;”„.png").as_deref(), Some("a;calc;.png"));
        assert_eq!(
            file_name("Capture d’écran.png").as_deref(),
            Some("Capture d’écran.png"),
            "a curly single quote closes nothing in double quotes"
        );
        for raw in ["", "..", ".", "a/..", "dir/", " . ", "???"] {
            assert_eq!(file_name(raw), None, "{raw:?}");
        }
    }

    #[test]
    fn a_device_name_gets_a_prefix() {
        assert_eq!(file_name("CON").as_deref(), Some("_CON"));
        assert_eq!(file_name("nul.txt").as_deref(), Some("_nul.txt"));
        assert_eq!(file_name("com1.png").as_deref(), Some("_com1.png"));
        assert_eq!(file_name("console.png").as_deref(), Some("console.png"));
        assert_eq!(file_name("com10.png").as_deref(), Some("com10.png"));
    }

    #[test]
    fn a_long_name_keeps_its_extension() {
        let name = file_name(&format!("{}.mp4", "é".repeat(300))).unwrap();
        assert_eq!(name.chars().count(), MAX_NAME);
        assert!(name.ends_with(".mp4"));
    }

    /// The name `publish` gave a file of `bytes` written as a `.part`.
    fn save(dir: &Path, name: &str, bytes: &[u8], now: SystemTime) -> String {
        let (mut file, part) = create_part(dir).unwrap();
        file.write_all(bytes).unwrap();
        drop(file);
        let partial = Partial::new(part);
        let path = publish(partial.path(), dir, name, now).unwrap();
        drop(partial);
        path.file_name().unwrap().to_string_lossy().into_owned()
    }

    #[test]
    fn a_taken_name_gets_a_number_never_overwrites() {
        let dir = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        assert_eq!(save(dir.path(), "a.png", b"one", now), "a.png");
        assert_eq!(save(dir.path(), "a.png", b"two", now), "a (2).png");
        assert_eq!(fs::read(dir.path().join("a.png")).unwrap(), b"one");
        assert_eq!(fs::read(dir.path().join("a (2).png")).unwrap(), b"two");
    }

    #[test]
    fn past_the_numbered_names_a_name_gets_the_time() {
        let dir = tempfile::tempdir().unwrap();
        let now = UNIX_EPOCH + Duration::from_millis(1_765_800_000_123);
        for _ in 0..NUMBERED {
            save(dir.path(), "image.png", b"x", now);
        }
        assert!(dir.path().join("image (9).png").exists());
        let dated = save(dir.path(), "image.png", b"y", now);
        assert_eq!(dated, "image (1765800000123).png");
        let again = save(dir.path(), "image.png", b"z", now);
        assert_eq!(again, "image (1765800000123-2).png");
        assert_eq!(fs::read(dir.path().join(dated)).unwrap(), b"y");
    }

    #[test]
    fn a_partial_file_is_removed_and_a_published_one_stays() {
        let dir = tempfile::tempdir().unwrap();
        let (file, cut) = create_part(dir.path()).unwrap();
        drop(file);
        assert!(is_part(cut.file_name().unwrap()));
        drop(Partial::new(cut.clone()));
        assert!(!cut.exists());
        let whole = save(dir.path(), "b.mp4", b"x", SystemTime::now());
        assert_eq!(whole, "b.mp4");
        assert_eq!(names(dir.path()), ["b.mp4"], "no .part left");
        assert_eq!(fs::read(dir.path().join(whole)).unwrap(), b"x");
    }

    #[test]
    fn publishing_never_replaces_what_is_there() {
        let dir = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        fs::write(dir.path().join("a.png"), b"mine").unwrap();
        fs::create_dir(dir.path().join("b.png")).unwrap();
        let (mut file, part) = create_part(dir.path()).unwrap();
        file.write_all(b"new").unwrap();
        drop(file);
        let a = publish(&part, dir.path(), "a.png", now).unwrap();
        assert_eq!(a, dir.path().join("a (2).png"));
        let b = publish(&part, dir.path(), "b.png", now).unwrap();
        assert_eq!(b, dir.path().join("b (2).png"));
        assert_eq!(fs::read(dir.path().join("a.png")).unwrap(), b"mine");
        assert!(dir.path().join("b.png").is_dir());
        assert_eq!(fs::read(&a).unwrap(), b"new");
        // Named twice, never over its own first name either.
        let again = publish(&part, dir.path(), "a.png", now).unwrap();
        assert_eq!(again, dir.path().join("a (3).png"));
        // A `.part` gone (pruned by another Arkadia) names nothing.
        fs::remove_file(&part).unwrap();
        assert!(publish(&part, dir.path(), "c.png", now).is_err());
        assert!(!dir.path().join("c.png").exists());
    }

    #[test]
    fn only_a_part_s_own_name_is_a_part() {
        let id = uuid::Uuid::new_v4();
        assert!(is_part(OsStr::new(&format!(".{id}.part"))));
        for name in [
            format!("{id}.part"),
            format!(".{id}.part.png"),
            ".x.part".to_owned(),
            "clip.part".to_owned(),
            ".part".to_owned(),
        ] {
            assert!(!is_part(OsStr::new(&name)), "{name}");
        }
    }

    /// The chunks of a body as axum streams them.
    fn chunks(parts: Vec<Result<&'static [u8], ()>>) -> impl Stream<Item = Result<Bytes, ()>> {
        futures_util::stream::iter(parts.into_iter().map(|p| p.map(Bytes::from_static)))
    }

    #[tokio::test]
    async fn a_body_is_written_up_to_the_limit() {
        let mut out = Vec::new();
        let written = write_body(&mut out, chunks(vec![Ok(b"abc"), Ok(b"de")]), 5).await;
        assert_eq!(written.unwrap(), 5);
        assert_eq!(out, b"abcde");

        let mut out = Vec::new();
        let over = write_body(&mut out, chunks(vec![Ok(b"abc"), Ok(b"def")]), 5).await;
        assert!(matches!(over, Err(WriteError::TooBig)));
        assert_eq!(out, b"abc", "the chunk past the limit is never written");
    }

    #[tokio::test]
    async fn a_cut_body_is_not_too_big() {
        let mut out = Vec::new();
        let cut = write_body(&mut out, chunks(vec![Ok(b"abc"), Err(())]), 5).await;
        assert!(matches!(cut, Err(WriteError::Body)));
    }

    #[test]
    fn prune_removes_a_part_a_quit_left_never_a_live_one() {
        let dir = tempfile::tempdir().unwrap();
        let (file, part) = create_part(dir.path()).unwrap();
        drop(file);
        fs::write(dir.path().join("clip.part"), b"x").unwrap();
        fs::write(dir.path().join("a.png"), b"x").unwrap();
        let now = SystemTime::now();
        prune(dir.path(), now + PART_KEEP / 2);
        assert!(
            part.exists(),
            "still being written, maybe by another Arkadia"
        );
        prune(dir.path(), now + PART_KEEP + Duration::from_secs(60));
        assert!(!part.exists());
        assert_eq!(names(dir.path()), ["a.png", "clip.part"]);
    }

    #[test]
    fn prune_removes_only_old_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join(save(dir.path(), "a.png", b"x", SystemTime::now()));
        prune(dir.path(), SystemTime::now());
        assert!(path.exists());
        prune(
            dir.path(),
            SystemTime::now() + KEEP + Duration::from_secs(60),
        );
        assert!(!path.exists());
    }

    // ─── `peer_upload` ───

    const PANE: &str = "8f0c7a52-0000-4000-8000-00000000000a";

    fn first(name: &str, data: &[u8], last: bool) -> PeerPart {
        PeerPart {
            pane: PANE.into(),
            of: PartOf::New(name.into()),
            offset: 0,
            data: data.to_vec(),
            last,
        }
    }

    fn next(id: &str, offset: u64, data: &[u8], last: bool) -> PeerPart {
        PeerPart {
            pane: PANE.into(),
            of: PartOf::Next(id.into()),
            offset,
            data: data.to_vec(),
            last,
        }
    }

    /// The id a part's answer gives its next parts.
    fn id_of(answer: Result<PeerUploadAnswer, UploadRefusal>) -> String {
        match answer {
            Ok(PeerUploadAnswer::Next { upload_id }) => upload_id,
            other => panic!("not a next part: {other:?}"),
        }
    }

    /// The files of `dir`, by name.
    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    #[test]
    fn the_other_machine_s_files_land_in_a_folder_its_chats_read() {
        let dir = peer_upload_dir();
        let tail: PathBuf = ["Arkadia", "answer-images"].iter().collect();
        assert!(dir.parent().unwrap().ends_with(tail), "{}", dir.display());
        let from = if cfg!(target_os = "macos") {
            "pc1"
        } else {
            "mac"
        };
        assert_eq!(dir.file_name().unwrap(), from);
    }

    #[test]
    fn a_peer_name_is_a_file_s_never_a_folder() {
        assert_eq!(
            peer_file_name("capture.png").as_deref(),
            Some("capture.png")
        );
        assert_eq!(
            peer_file_name("a$(calc).png").as_deref(),
            Some("a(calc).png")
        );
        assert_eq!(peer_file_name("nul.txt").as_deref(), Some("_nul.txt"));
        for raw in [
            "",
            ".",
            "..",
            "../evil.exe",
            "..\\evil.exe",
            "a/b.png",
            "C:\\Windows\\x.dll",
            "/etc/passwd",
            "a\u{0}.png",
            "???",
        ] {
            assert_eq!(peer_file_name(raw), None, "{raw:?}");
        }
        assert_eq!(peer_file_name(&"a".repeat(PEER_NAME_MAX + 1)), None);
    }

    #[test]
    fn a_file_comes_in_parts_and_its_path_here_comes_back() {
        let dir = tempfile::tempdir().unwrap();
        let mut uploads = PeerUploads::default();
        let now = Instant::now();
        let clock = SystemTime::now();
        let id = id_of(uploads.receive(dir.path(), first("a.png", b"abc", false), now, clock));
        assert!(uuid::Uuid::parse_str(&id).is_ok(), "an id this side made");
        let id2 = id_of(uploads.receive(dir.path(), next(&id, 3, b"de", false), now, clock));
        assert_eq!(id2, id);
        let done = uploads.receive(dir.path(), next(&id, 5, b"f", true), now, clock);
        let path = dir.path().join("a.png");
        assert_eq!(
            done,
            Ok(PeerUploadAnswer::Done {
                path: path.to_string_lossy().into_owned()
            })
        );
        assert_eq!(fs::read(&path).unwrap(), b"abcdef");
        // Ended: its id reaches nothing more.
        assert_eq!(
            uploads.receive(dir.path(), next(&id, 6, b"g", true), now, clock),
            Err(UploadRefusal::Unknown)
        );
        assert_eq!(fs::read(&path).unwrap(), b"abcdef");
        // A file in one part, and an empty one; a taken name gets a number.
        assert_eq!(
            uploads.receive(dir.path(), first("a.png", b"xyz", true), now, clock),
            Ok(PeerUploadAnswer::Done {
                path: dir.path().join("a (2).png").to_string_lossy().into_owned()
            })
        );
        assert!(uploads
            .receive(dir.path(), first("empty.txt", b"", true), now, clock)
            .is_ok());
        assert_eq!(names(dir.path()), ["a (2).png", "a.png", "empty.txt"]);
        assert_eq!(
            serde_json::to_value(PeerUploadAnswer::Next {
                upload_id: "x".into()
            })
            .unwrap(),
            serde_json::json!({"uploadId": "x"})
        );
    }

    #[test]
    fn a_file_has_no_name_before_its_last_part() {
        let dir = tempfile::tempdir().unwrap();
        let mut uploads = PeerUploads::default();
        let (now, clock) = (Instant::now(), SystemTime::now());
        let id = id_of(uploads.receive(dir.path(), first("a.png", b"abc", false), now, clock));
        // What a quit here leaves: a `.part`, never a cut `a.png`.
        let during = names(dir.path());
        assert_eq!(during.len(), 1);
        assert!(is_part(OsStr::new(&during[0])), "{during:?}");
        // A file named meanwhile keeps its name: this one gets the next.
        fs::write(dir.path().join("a.png"), b"mine").unwrap();
        let done = uploads.receive(dir.path(), next(&id, 3, b"d", true), now, clock);
        let path = dir.path().join("a (2).png");
        assert_eq!(
            done,
            Ok(PeerUploadAnswer::Done {
                path: path.to_string_lossy().into_owned()
            })
        );
        assert_eq!(names(dir.path()), ["a (2).png", "a.png"]);
        assert_eq!(fs::read(&path).unwrap(), b"abcd");
        assert_eq!(fs::read(dir.path().join("a.png")).unwrap(), b"mine");
    }

    #[test]
    fn a_call_naming_both_a_name_and_an_id_ends_the_file() {
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        let id = || Some("u-1".to_owned());
        let name = || Some("a.png".to_owned());
        assert_eq!(
            decode_part(name(), id(), &b64(b"x")).unwrap_err(),
            (UploadRefusal::BadName, id())
        );
        assert_eq!(
            decode_part(None, id(), "not base64!").unwrap_err(),
            (UploadRefusal::BadData, id())
        );
        assert_eq!(
            decode_part(None, None, &b64(b"x")).unwrap_err(),
            (UploadRefusal::BadName, None)
        );
        assert_eq!(
            decode_part(name(), None, "not base64!").unwrap_err(),
            (UploadRefusal::BadData, None)
        );
        assert!(matches!(
            decode_part(name(), None, &b64(b"x")),
            Ok((PartOf::New(n), data)) if n == "a.png" && data == b"x"
        ));
        // What the command does with the id: the file ends, its part gone.
        let dir = tempfile::tempdir().unwrap();
        let mut uploads = PeerUploads::default();
        let (now, clock) = (Instant::now(), SystemTime::now());
        let open = id_of(uploads.receive(dir.path(), first("a.png", b"ab", false), now, clock));
        let (_, ends) = decode_part(name(), Some(open.clone()), &b64(b"c")).unwrap_err();
        uploads.end(&ends.unwrap());
        assert!(!uploads.is_open(&open));
        assert_eq!(names(dir.path()), Vec::<String>::new());
    }

    #[test]
    fn a_part_reaches_only_a_file_its_first_part_made_here() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("kept.txt"), b"mine").unwrap();
        let mut uploads = PeerUploads::default();
        let (now, clock) = (Instant::now(), SystemTime::now());
        for id in [
            "kept.txt",
            "8f0c7a52-0000-4000-8000-0000000000ff",
            "../kept.txt",
        ] {
            assert_eq!(
                uploads.receive(dir.path(), next(id, 0, b"x", true), now, clock),
                Err(UploadRefusal::Unknown),
                "{id}"
            );
        }
        // Another pane's part ends the file it names.
        let id = id_of(uploads.receive(dir.path(), first("a.png", b"abc", false), now, clock));
        let mut other = next(&id, 3, b"d", true);
        other.pane = "8f0c7a52-0000-4000-8000-00000000000b".into();
        assert_eq!(
            uploads.receive(dir.path(), other, now, clock),
            Err(UploadRefusal::Unknown)
        );
        assert_eq!(names(dir.path()), ["kept.txt"]);
        assert_eq!(fs::read(dir.path().join("kept.txt")).unwrap(), b"mine");
        // A bad name makes no file.
        assert_eq!(
            uploads.receive(dir.path(), first("../kept.txt", b"x", true), now, clock),
            Err(UploadRefusal::BadName)
        );
        assert_eq!(names(dir.path()), ["kept.txt"]);
    }

    #[test]
    fn a_part_off_the_end_of_the_file_ends_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut uploads = PeerUploads::default();
        let (now, clock) = (Instant::now(), SystemTime::now());
        let mut start = first("a.png", b"x", true);
        start.offset = 4;
        assert_eq!(
            uploads.receive(dir.path(), start, now, clock),
            Err(UploadRefusal::BadOffset)
        );
        assert_eq!(names(dir.path()), Vec::<String>::new());
        for offset in [0, 1, 9] {
            let id = id_of(uploads.receive(dir.path(), first("a.png", b"ab", false), now, clock));
            assert_eq!(
                uploads.receive(dir.path(), next(&id, offset, b"c", true), now, clock),
                Err(UploadRefusal::BadOffset),
                "{offset}"
            );
            assert_eq!(names(dir.path()), Vec::<String>::new(), "{offset}");
            assert_eq!(
                uploads.receive(dir.path(), next(&id, 2, b"c", true), now, clock),
                Err(UploadRefusal::Unknown),
                "ended for good"
            );
        }
    }

    #[test]
    fn a_file_past_the_cap_is_refused_and_removed() {
        let dir = tempfile::tempdir().unwrap();
        let mut uploads = PeerUploads {
            max: 5,
            ..Default::default()
        };
        let (now, clock) = (Instant::now(), SystemTime::now());
        assert_eq!(
            uploads.receive(dir.path(), first("big.mp4", b"abcdef", true), now, clock),
            Err(UploadRefusal::TooLarge)
        );
        let id = id_of(uploads.receive(dir.path(), first("big.mp4", b"abc", false), now, clock));
        assert_eq!(
            uploads.receive(dir.path(), next(&id, 3, b"def", false), now, clock),
            Err(UploadRefusal::TooLarge)
        );
        assert_eq!(names(dir.path()), Vec::<String>::new());
        assert!(PeerUploads::default().max == MAX_UPLOAD as u64);
    }

    #[test]
    fn a_bad_part_is_refused_and_ends_its_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut uploads = PeerUploads::default();
        let (now, clock) = (Instant::now(), SystemTime::now());
        let id = id_of(uploads.receive(dir.path(), first("a.png", b"ab", false), now, clock));
        assert_eq!(
            uploads.receive(dir.path(), next(&id, 2, b"", false), now, clock),
            Err(UploadRefusal::BadData),
            "an empty part only ends a file"
        );
        assert_eq!(names(dir.path()), Vec::<String>::new());
        let big = vec![0u8; PEER_CHUNK as usize + 1];
        assert_eq!(
            uploads.receive(dir.path(), first("a.png", &big, true), now, clock),
            Err(UploadRefusal::BadData)
        );
        assert_eq!(names(dir.path()), Vec::<String>::new());
    }

    #[test]
    fn an_idle_file_is_dropped_with_its_part() {
        let dir = tempfile::tempdir().unwrap();
        let mut uploads = PeerUploads::default();
        let (now, clock) = (Instant::now(), SystemTime::now());
        let id = id_of(uploads.receive(dir.path(), first("a.png", b"ab", false), now, clock));
        uploads.sweep(now + PEER_IDLE / 2);
        assert!(uploads.is_open(&id));
        uploads.sweep(now + PEER_IDLE);
        assert!(!uploads.is_open(&id));
        assert_eq!(names(dir.path()), Vec::<String>::new());
        assert_eq!(
            uploads.receive(dir.path(), next(&id, 2, b"c", true), now + PEER_IDLE, clock),
            Err(UploadRefusal::Unknown)
        );
    }

    #[test]
    fn a_few_files_at_once_at_most() {
        let dir = tempfile::tempdir().unwrap();
        let mut uploads = PeerUploads::default();
        let (now, clock) = (Instant::now(), SystemTime::now());
        for n in 0..PEER_OPEN_MAX {
            id_of(uploads.receive(
                dir.path(),
                first(&format!("{n}.png"), b"a", false),
                now,
                clock,
            ));
        }
        assert_eq!(
            uploads.receive(dir.path(), first("more.png", b"a", true), now, clock),
            Err(UploadRefusal::TooMany)
        );
        assert_eq!(names(dir.path()).len(), PEER_OPEN_MAX);
    }
}
