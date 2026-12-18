//! Video files mentioned in conversations, served in byte ranges so a long
//! recording plays and seeks without ever being read whole. The desktop's
//! `arkmedia` protocol and the phone companion's `/video` route share it.

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf, Prefix};

use base64::Engine as _;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{Runtime, UriSchemeContext, UriSchemeResponder, Url};

use crate::artifact_view::ipc_allowed;

/// The desktop's custom scheme, reached as `http://arkmedia.localhost/?path=…`
/// on Windows, `arkmedia://localhost/?path=…` on macOS (`convertFileSrc`).
pub const PROTOCOL: &str = "arkmedia";

/// Most bytes one response carries: the player asks for the next range itself.
const MAX_CHUNK: u64 = 4 * 1024 * 1024;

/// Bytes of a video, ready to send.
#[derive(Debug, PartialEq)]
pub(crate) struct Chunk {
    /// 200 for the whole file, 206 for a part of it.
    pub status: u16,
    pub mime: &'static str,
    /// First byte, last byte (inclusive) and file size.
    pub start: u64,
    pub end: u64,
    pub total: u64,
    /// Empty for a HEAD request.
    pub body: Vec<u8>,
}

impl Chunk {
    pub fn content_range(&self) -> Option<String> {
        (self.status == 206).then(|| format!("bytes {}-{}/{}", self.start, self.end, self.total))
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum MediaError {
    /// Not a local video file: the caller answers 404.
    NotFound,
    /// The range starts past the end: 416, with the real size.
    Unsatisfiable { total: u64 },
}

/// The MIME type of a video path; `None` for anything else. The extensions
/// mirror `VIDEO_EXT` in `src/lib/imagePaths.ts`.
pub(crate) fn video_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "wmv" => "video/x-ms-wmv",
        "flv" => "video/x-flv",
        "mpg" | "mpeg" => "video/mpeg",
        "ogv" => "video/ogg",
        "3gp" => "video/3gpp",
        _ => return None,
    })
}

#[derive(Debug, PartialEq)]
enum Ask {
    Whole,
    Part(u64, u64),
    Unsatisfiable,
}

/// Reads an HTTP `Range` value against a file of `total` bytes. Only the first
/// range of a list counts; a malformed value asks for the whole file, as the
/// RFC wants.
fn parse_range(value: &str, total: u64) -> Ask {
    let Some(spec) = value.trim().strip_prefix("bytes=") else {
        return Ask::Whole;
    };
    let first = spec.split(',').next().unwrap_or_default().trim();
    let Some((from, to)) = first.split_once('-') else {
        return Ask::Whole;
    };
    let (from, to) = (from.trim(), to.trim());
    if from.is_empty() {
        // `-n`: the last n bytes.
        return match to.parse::<u64>() {
            Ok(0) => Ask::Unsatisfiable,
            Ok(_) if total == 0 => Ask::Unsatisfiable,
            Ok(n) => Ask::Part(total.saturating_sub(n), total - 1),
            Err(_) => Ask::Whole,
        };
    }
    let Ok(start) = from.parse::<u64>() else {
        return Ask::Whole;
    };
    let end = if to.is_empty() {
        u64::MAX
    } else {
        match to.parse::<u64>() {
            Ok(end) if end >= start => end,
            _ => return Ask::Whole,
        }
    };
    if start >= total {
        return Ask::Unsatisfiable;
    }
    Ask::Part(start, end.min(total - 1))
}

/// The system a path is read for: the host's, except in tests, which run
/// both branches of [`local_file_on`] on any machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Os {
    Windows,
    Mac,
}

impl Os {
    pub(crate) const HOST: Os = if cfg!(windows) { Os::Windows } else { Os::Mac };
}

/// macOS roots that connect to another machine when opened (the automounter's
/// `/net`, `/home` and `/Network`, as `chat-server/visualHtml.ts` refuses
/// them) or reach a device (`/dev`). Matched case-insensitively: so is the volume.
const MAC_REMOTE_ROOTS: [&str; 4] = ["net", "home", "network", "dev"];

/// Links followed in one path, as the system's own `MAXSYMLINKS`: past that, a loop.
const MAX_LINKS: u32 = 32;

/// The file at `path` a view may read, or `None` (see [`local_file_on`]).
pub(crate) fn local_file(path: &str) -> Option<PathBuf> {
    local_file_on(path, Os::HOST, dirs::home_dir().as_deref(), &read_symlink)
}

/// The file at `path` a view may read on `os`, or `None`: checked before any
/// disk access (REVIEW.md, « Fichier du PC lu pour une vue »).
///
/// Windows: only an absolute path on a drive letter (`C:\…`). Anything else
/// may make the PC sign in to another machine: `\\server\share`, but also the
/// mixed-slash spellings Windows reads the same way (`/\server\share`), or
/// reach a device (`\\.\pipe\…`).
///
/// macOS: an absolute path from the root (`/Users/…`, `~/…` with `home`),
/// `..` and symbolic links (`link`: a link's target) resolved first, never
/// under [`MAC_REMOTE_ROOTS`] (nor their `/System/Volumes/Data` spelling:
/// `/home` links there), nor `//…`. The path returned has no link left.
pub(crate) fn local_file_on(
    path: &str,
    os: Os,
    home: Option<&Path>,
    link: &dyn Fn(&str) -> Link,
) -> Option<PathBuf> {
    match os {
        Os::Windows => {
            let p = Path::new(path);
            let on_disk = matches!(
                p.components().next(),
                Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_))
            ) && p.is_absolute();
            on_disk.then(|| p.to_path_buf())
        }
        Os::Mac => {
            let full = match path.strip_prefix("~/") {
                Some(rest) => format!("{}/{rest}", home?.to_str()?.trim_end_matches('/')),
                None => path.to_owned(),
            };
            if !full.starts_with('/') || full.starts_with("//") || full.contains('\0') {
                return None;
            }
            // Each link is followed here, its target checked like the path:
            // `/Volumes/Macintosh HD` links to `/`, so `/Volumes/Macintosh
            // HD/net/host` is `/net/host`. A prefix is read only once it is
            // known local, never a component past a remote root.
            let mut todo: Vec<String> = full.split('/').rev().map(str::to_owned).collect();
            let mut done: Vec<String> = Vec::new();
            let mut hops = 0;
            while let Some(part) = todo.pop() {
                match part.as_str() {
                    "" | "." => continue,
                    // `done` holds no link: its parent is the real one.
                    ".." => {
                        done.pop();
                        continue;
                    }
                    _ => done.push(part),
                }
                if mac_remote(&done) {
                    return None;
                }
                let target = match link(&format!("/{}", done.join("/"))) {
                    Link::To(target) => target,
                    Link::No => continue,
                    Link::Unreadable => return None,
                };
                hops += 1;
                if hops > MAX_LINKS || target.contains('\0') {
                    return None;
                }
                done.pop();
                if target.starts_with('/') {
                    done.clear();
                }
                todo.extend(target.split('/').rev().map(str::to_owned));
            }
            Some(PathBuf::from(format!("/{}", done.join("/"))))
        }
    }
}

/// Whether a resolved macOS path starts at one of [`MAC_REMOTE_ROOTS`], as
/// written or under `/System/Volumes/Data`. Folded as the volume folds it
/// (Unicode lowercase: the Kelvin sign is a `k`).
fn mac_remote(parts: &[String]) -> bool {
    let data = ["system", "volumes", "data"];
    let root_at = if parts.len() > 3
        && parts[..3]
            .iter()
            .zip(data)
            .all(|(p, d)| p.to_lowercase() == d)
    {
        3
    } else {
        0
    };
    parts
        .get(root_at)
        .is_some_and(|root| MAC_REMOTE_ROOTS.contains(&root.to_lowercase().as_str()))
}

/// What the last part of a path is, for the walks that follow links
/// ([`local_file_on`], [`windows_resolved`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Link {
    /// A symbolic link (a junction on Windows), and its target.
    To(String),
    /// Not a link, or nothing there.
    No,
    /// A link whose target cannot be read as text, or a part the system
    /// would not describe: the walk stops there. Read as « not a link », it
    /// let the walk go on through a link it never checked.
    Unreadable,
}

/// What `path` is ([`Link`]). Reads the link itself, never what it points to.
fn read_symlink(path: &str) -> Link {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Link::No,
        Err(_) => return Link::Unreadable,
    };
    if !meta.file_type().is_symlink() {
        return Link::No;
    }
    match fs::read_link(path) {
        Ok(target) => target
            .to_str()
            .map_or(Link::Unreadable, |t| Link::To(t.to_owned())),
        Err(_) => Link::Unreadable,
    }
}

// ─── The other machine's view (`peer_media_read`, lot 3a) ──────────────────

/// Bytes one peer read carries at most (`peer_media_read`): the page asks
/// for the next part itself. Every part crosses the link the keystrokes
/// take, one at a time: a part this size holds them back a moment at most.
pub(crate) const PEER_CHUNK: u64 = 1 << 20;
/// Largest image the other machine reads: `read_image_bytes`' own cap.
pub(crate) const PEER_IMAGE_MAX: u64 = 25 << 20;
/// Largest video the other machine reads. It plays from memory there (no
/// range requests over the link): past this, a recording would cost the
/// view hundreds of megabytes and the link minutes. Mirrored by
/// `PEER_VIDEO_MAX` in `src/lib/peerMedia.ts`.
pub(crate) const PEER_VIDEO_MAX: u64 = 100 << 20;
/// Longest path the other machine may name, in bytes.
pub(crate) const PEER_PATH_MAX: usize = 4096;

/// The MIME type of an image path the other machine may read, `None` for
/// anything else. Mirrors `IMAGE_EXT_RE` in `src/lib/imagePaths.ts`: never
/// an SVG, which is a document.
pub(crate) fn image_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        _ => return None,
    })
}

/// One part of a file read for the other machine's view.
#[derive(Debug, PartialEq, serde::Serialize)]
pub(crate) struct PeerChunk {
    /// The file's size.
    pub total: u64,
    /// Where this part starts.
    pub offset: u64,
    pub mime: &'static str,
    /// The part's bytes, in base64 (the link carries JSON).
    pub data: String,
}

/// Why a peer read was refused: logged and answered as is, never with the
/// path nor a byte of the file.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum PeerRefusal {
    /// Not an absolute local path, or a link that leaves the disk.
    NotLocal,
    /// Not an image or a video by its extension.
    NotMedia,
    /// No such file, or not a regular file.
    NotFound,
    /// Past `PEER_IMAGE_MAX` or `PEER_VIDEO_MAX`.
    TooLarge,
    /// A part past the end.
    BadOffset,
}

impl PeerRefusal {
    pub(crate) fn reason(self) -> &'static str {
        match self {
            PeerRefusal::NotLocal => "not a local path",
            PeerRefusal::NotMedia => "not an image or a video",
            PeerRefusal::NotFound => "no such file",
            PeerRefusal::TooLarge => "file too large",
            PeerRefusal::BadOffset => "offset past the end",
        }
    }
}

/// The file at `path` the other machine may read, link free, or `None`
/// (see [`peer_file_on`]).
pub(crate) fn peer_file(path: &str) -> Option<PathBuf> {
    peer_file_on(path, Os::HOST, dirs::home_dir().as_deref(), &read_symlink)
}

/// The file at `path` the other machine may read on `os`, or `None`: a
/// [`local_file_on`] path whose every link was followed and checked, so the
/// path returned names the file itself, through no link at all. macOS:
/// `local_file_on` already does it. Windows: see [`windows_resolved`].
pub(crate) fn peer_file_on(
    path: &str,
    os: Os,
    home: Option<&Path>,
    link: &dyn Fn(&str) -> Link,
) -> Option<PathBuf> {
    if path.len() > PEER_PATH_MAX || path.contains('\0') {
        return None;
    }
    let file = local_file_on(path, os, home, link)?;
    match os {
        Os::Mac => Some(file),
        Os::Windows => windows_resolved(&file, link),
    }
}

/// The drive root (`C:\`) of a Windows path prefix, plain or verbatim
/// (`\\?\C:\`, as a junction's target reads); `None` for any other (a share,
/// a device, `\\?\UNC\…`).
fn drive_root(prefix: Prefix<'_>) -> Option<String> {
    match prefix {
        Prefix::Disk(d) | Prefix::VerbatimDisk(d) => Some(format!("{}:\\", d as char)),
        _ => None,
    }
}

/// The parts of a path past its prefix and root, as text, last first (a
/// stack to walk). `as_written`: its `..` taken off here, as Win32 does to
/// a path it is given (`GetFullPathName`) before it reads any link of it;
/// otherwise kept, for the walk to take off what precedes them (a relative
/// link target).
fn parts_to_walk<'a>(
    parts: impl Iterator<Item = Component<'a>>,
    as_written: bool,
) -> Option<Vec<String>> {
    let mut out = Vec::new();
    for part in parts {
        match part {
            Component::Normal(name) => out.push(name.to_str()?.to_owned()),
            Component::ParentDir if as_written => {
                out.pop();
            }
            Component::ParentDir => out.push("..".to_owned()),
            Component::CurDir => {}
            Component::Prefix(_) | Component::RootDir => return None,
        }
    }
    out.reverse();
    Some(out)
}

/// Whether the file name `name` is one of DOS's reserved device names
/// (`NUL`, `COM1`, `CON.png`: before any dot, trailing spaces cut), which
/// Win32 may open as the device rather than a file: refused, never probed.
fn dos_device(name: &str) -> bool {
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ');
    let base = base.to_ascii_uppercase();
    if matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    let numbered = base
        .strip_prefix("COM")
        .or_else(|| base.strip_prefix("LPT"));
    numbered.is_some_and(|n| {
        matches!(
            n,
            "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
        )
    })
}

/// A drive-letter path (`local_file_on`'s Windows answer) with each link and
/// junction followed (`link`: its target), every target checked as the path
/// was: a link to a share (`\\server\share`), a device, a path rooted on no
/// drive (`\x`) or a drive-relative one (`C:x`) ends the walk with `None`,
/// as a link it cannot read ([`Link::Unreadable`]), a name with a colon past
/// the drive (an alternate stream, `notes.txt:x.png`), with a `/` (a
/// verbatim target, `\\?\C:\x/y`, keeps it in one part, Win32 splits it
/// again), a DOS device name (`NUL`) or more than `MAX_LINKS` links. A part
/// is looked at only once the parts before it are known local: no link is
/// ever followed to another machine. The path's own `..` go first, as
/// written ([`parts_to_walk`]): `junction\..` is the folder that holds the
/// junction, as Windows reads it, never its target's parent.
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_resolved(path: &Path, link: &dyn Fn(&str) -> Link) -> Option<PathBuf> {
    let mut parts = path.components();
    let Some(Component::Prefix(prefix)) = parts.next() else {
        return None;
    };
    let mut root = drive_root(prefix.kind())?;
    if parts.next() != Some(Component::RootDir) {
        return None;
    }
    let mut todo = parts_to_walk(parts, true)?;
    let mut done: Vec<String> = Vec::new();
    let mut hops = 0;
    let joined = |root: &str, done: &[String]| format!("{root}{}", done.join("\\"));
    while let Some(part) = todo.pop() {
        if part == ".." {
            done.pop();
            continue;
        }
        if part.contains([':', '/']) || dos_device(&part) {
            return None;
        }
        done.push(part);
        let target = match link(&joined(&root, &done)) {
            Link::To(target) => target,
            Link::No => continue,
            Link::Unreadable => return None,
        };
        hops += 1;
        if hops > MAX_LINKS || target.contains('\0') {
            return None;
        }
        done.pop();
        let target = Path::new(&target);
        let mut target_parts = target.components();
        match target_parts.clone().next() {
            Some(Component::Prefix(prefix)) => {
                root = drive_root(prefix.kind())?;
                target_parts.next();
                if target_parts.next() != Some(Component::RootDir) {
                    return None;
                }
                done.clear();
            }
            Some(Component::RootDir) => return None,
            _ => {}
        }
        // Last first, as `todo`: the target's first part is walked next.
        todo.extend(parts_to_walk(target_parts, false)?);
    }
    Some(PathBuf::from(joined(&root, &done)))
}

/// One part of the image or video at `path` for the other machine's view,
/// from `offset`, at most `PEER_CHUNK` bytes (`peer_media_read`).
pub(crate) fn read_peer_chunk(path: &str, offset: u64) -> Result<PeerChunk, PeerRefusal> {
    let file = peer_file(path).ok_or(PeerRefusal::NotLocal)?;
    peer_chunk_of(&file, offset)
}

/// [`read_peer_chunk`] once the path is known local and link free.
fn peer_chunk_of(file: &Path, offset: u64) -> Result<PeerChunk, PeerRefusal> {
    let (mime, max) = match (image_mime(file), video_mime(file)) {
        (Some(mime), _) => (mime, PEER_IMAGE_MAX),
        (None, Some(mime)) => (mime, PEER_VIDEO_MAX),
        (None, None) => return Err(PeerRefusal::NotMedia),
    };
    let meta = fs::metadata(file).map_err(|_| PeerRefusal::NotFound)?;
    if !meta.is_file() {
        return Err(PeerRefusal::NotFound);
    }
    let total = meta.len();
    if total > max {
        return Err(PeerRefusal::TooLarge);
    }
    if offset > total {
        return Err(PeerRefusal::BadOffset);
    }
    let len = (total - offset).min(PEER_CHUNK);
    let mut body = Vec::with_capacity(len as usize);
    let mut handle = File::open(file).map_err(|_| PeerRefusal::NotFound)?;
    handle
        .seek(SeekFrom::Start(offset))
        .map_err(|_| PeerRefusal::NotFound)?;
    handle
        .take(len)
        .read_to_end(&mut body)
        .map_err(|_| PeerRefusal::NotFound)?;
    Ok(PeerChunk {
        total,
        offset,
        mime,
        data: base64::engine::general_purpose::STANDARD.encode(body),
    })
}

/// One part of an image or a video of this machine, for the other
/// machine's view of one of its chats (`docs/portage-mac.md`, « Égalité
/// pc1 / Mac », lot 3a). Only through the peer link: the hidden webview its
/// calls run as (`client::PEER_LABEL`), after the link checked the call
/// (`peer_link::check_media_read`: a pane of this machine, the listed
/// fields). Read only, image and video extensions only, capped, the path
/// local and link free (`peer_file`). A refusal is logged with its reason
/// alone.
#[tauri::command]
pub async fn peer_media_read(
    webview: tauri::Webview,
    path: String,
    offset: u64,
) -> Result<PeerChunk, String> {
    if webview.label() != crate::remote::client::PEER_LABEL {
        return Err("only the other machine's link reads a file this way".into());
    }
    let read = tauri::async_runtime::spawn_blocking(move || read_peer_chunk(&path, offset))
        .await
        .map_err(|e| e.to_string())?;
    read.map_err(|refusal| {
        crate::popup::log_line(&format!("[peer] media read refused: {}", refusal.reason()));
        refusal.reason().to_owned()
    })
}

/// Whether `path` names a file or a folder of this machine, for the other
/// machine's view (`peer_path_exists`): the path resolved as a read would be
/// ([`peer_file`]: local, every link followed and checked), any extension,
/// nothing read but the entry's kind. Not local: [`PeerRefusal::NotLocal`].
pub(crate) fn peer_path_found(path: &str) -> Result<bool, PeerRefusal> {
    let found = peer_file(path).ok_or(PeerRefusal::NotLocal)?;
    Ok(fs::metadata(found).is_ok_and(|meta| meta.is_file() || meta.is_dir()))
}

/// Whether a path a chat of this machine shows names a file or a folder
/// here, for the other machine's view of that chat: its file label is
/// drawn only then (lot 3a). Only through the peer link, as
/// [`peer_media_read`] (`client::PEER_LABEL`, after
/// `peer_link::check_path_exists`), the path resolved as `peer_file` does
/// but for any extension. Every refusal answers `false`, logged with its
/// reason alone.
#[tauri::command]
pub async fn peer_path_exists(webview: tauri::Webview, path: String) -> bool {
    if webview.label() != crate::remote::client::PEER_LABEL {
        crate::popup::log_line("[peer] path check refused: not the peer link");
        return false;
    }
    match tauri::async_runtime::spawn_blocking(move || peer_path_found(&path)).await {
        Ok(Ok(found)) => found,
        Ok(Err(refusal)) => {
            crate::popup::log_line(&format!("[peer] path check refused: {}", refusal.reason()));
            false
        }
        Err(_) => false,
    }
}

// ─── A file of this machine sent to the other (`local_file_part`, lot 3b-3) ──

/// Largest file of this machine the page reads to send to a pane of the
/// other machine: what the other machine writes (`upload::MAX_UPLOAD`),
/// mirrored by `PEER_UPLOAD_MAX` in `src/lib/peerUpload.ts`.
pub(crate) const LOCAL_READ_MAX: u64 = crate::remote::upload::MAX_UPLOAD as u64;

/// One part of a file of this machine, for the page to send it over.
#[derive(Debug, PartialEq)]
pub(crate) struct LocalPart {
    /// The file's size, as of this part.
    pub total: u64,
    /// At most `PEER_CHUNK` bytes from the offset asked.
    pub data: Vec<u8>,
}

/// Bytes of the size that starts every answer of `local_file_part`.
pub(crate) const LOCAL_PART_HEADER: usize = 8;

impl LocalPart {
    /// What the page receives, raw (REVIEW.md « Octets renvoyés en JSON »):
    /// the file's size in `LOCAL_PART_HEADER` bytes, big-endian, then the
    /// part's bytes (`src/lib/localFile.ts`). One answer carries both, so
    /// the size is the one this very part was read under.
    pub(crate) fn into_bytes(self) -> Vec<u8> {
        let mut out = Vec::with_capacity(LOCAL_PART_HEADER + self.data.len());
        out.extend_from_slice(&self.total.to_be_bytes());
        out.extend(self.data);
        out
    }
}

/// Why a local read was refused: answered as is to the page, which tells
/// a folder from the rest (`src/lib/localFile.ts`), and logged as is,
/// never with the path.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum LocalRefusal {
    /// Not an absolute local path, or a link that leaves the disk
    /// (`peer_file`).
    NotLocal,
    /// No such entry, or unreadable.
    NotFound,
    /// A folder.
    Folder,
    /// Neither a file nor a folder (a FIFO, a socket, a device).
    NotAFile,
    /// Past `LOCAL_READ_MAX`.
    TooLarge,
    /// A part past the end.
    BadOffset,
}

impl LocalRefusal {
    pub(crate) fn code(self) -> &'static str {
        match self {
            LocalRefusal::NotLocal => "notLocal",
            LocalRefusal::NotFound => "notFound",
            LocalRefusal::Folder => "folder",
            LocalRefusal::NotAFile => "notAFile",
            LocalRefusal::TooLarge => "tooBig",
            LocalRefusal::BadOffset => "badOffset",
        }
    }
}

/// One part of the file at `path` of this machine, from `offset`, at most
/// `PEER_CHUNK` bytes: a local path only, a regular file only, the cap
/// checked again on every part (the file may have grown since the last).
/// The path is resolved as the other machine's reads are ([`peer_file`]:
/// [`local_file`], then on Windows every link and junction followed and
/// checked, DOS device names and alternate streams refused): a path the
/// page got from a pasted text must not make this machine open a share or
/// a device either.
pub(crate) fn read_local_part(path: &str, offset: u64) -> Result<LocalPart, LocalRefusal> {
    let file = peer_file(path).ok_or(LocalRefusal::NotLocal)?;
    local_part_of(&file, offset, LOCAL_READ_MAX)
}

/// [`read_local_part`] once the path is known local, capped at `max`.
fn local_part_of(file: &Path, offset: u64, max: u64) -> Result<LocalPart, LocalRefusal> {
    // Checked before opening: opening a FIFO would wait for a writer.
    let meta = fs::metadata(file).map_err(|_| LocalRefusal::NotFound)?;
    if meta.is_dir() {
        return Err(LocalRefusal::Folder);
    }
    if !meta.is_file() {
        return Err(LocalRefusal::NotAFile);
    }
    let mut handle = File::open(file).map_err(|_| LocalRefusal::NotFound)?;
    // What was opened, should the entry have been swapped since.
    let meta = handle.metadata().map_err(|_| LocalRefusal::NotFound)?;
    if !meta.is_file() {
        return Err(LocalRefusal::NotAFile);
    }
    let total = meta.len();
    if total > max {
        return Err(LocalRefusal::TooLarge);
    }
    if offset > total {
        return Err(LocalRefusal::BadOffset);
    }
    let len = (total - offset).min(PEER_CHUNK);
    let mut body = Vec::with_capacity(len as usize);
    handle
        .seek(SeekFrom::Start(offset))
        .map_err(|_| LocalRefusal::NotFound)?;
    handle
        .take(len)
        .read_to_end(&mut body)
        .map_err(|_| LocalRefusal::NotFound)?;
    Ok(LocalPart { total, data: body })
}

/// One part of a file of this machine, for the page to send it to a pane
/// of the other machine (`src/lib/localFile.ts`, then `sendFileToPeer`;
/// `docs/portage-mac.md`, « Égalité pc1 / Mac », lot 3b-3). The desktop
/// window only (`main`): never a popup, the thin client or the peer link's
/// webviews, and in none of the link's lists (`peer_link::COMMANDS`,
/// `client::COMMANDS`, `client::PEER_COMMANDS`): the other machine never
/// reads a file of this one this way. Any regular file, local path only
/// (`peer_file`, REVIEW.md « Fichier du PC lu pour une vue »), capped at
/// `LOCAL_READ_MAX`. Off the main thread. Answers raw bytes
/// ([`LocalPart::into_bytes`]); a refusal answers its code
/// ([`LocalRefusal::code`]), logged without the path.
#[tauri::command]
pub async fn local_file_part(
    webview: tauri::Webview,
    path: String,
    offset: u64,
) -> Result<tauri::ipc::Response, String> {
    if webview.label() != "main" {
        crate::popup::log_line("[local] file read refused: not the desktop window");
        return Err("only the desktop window reads a file this way".into());
    }
    let read = tauri::async_runtime::spawn_blocking(move || read_local_part(&path, offset))
        .await
        .map_err(|e| e.to_string())?;
    read.map(|part| tauri::ipc::Response::new(part.into_bytes()))
        .map_err(|refusal| {
            crate::popup::log_line(&format!("[local] file read refused: {}", refusal.code()));
            refusal.code().to_owned()
        })
}

// ─── The clipboard's image sent to the other machine (lot 3b-2) ─────────────

/// This machine's clipboard image as PNG, for the page to send it to a pane
/// of the other machine (Alt+V there, a region snipped from an artifact:
/// `src/lib/sendToPaneOwner.ts`). Read here, not by the page: wry grants
/// `navigator.clipboard.read()` under WebView2 only, and WKWebView asks for
/// a click on « Coller » or refuses an image another app wrote. Raw bytes
/// (REVIEW.md « Octets renvoyés en JSON »), none when the clipboard holds
/// no image. The desktop window only, in none of the link's lists. Off the
/// main thread.
#[tauri::command]
pub async fn clipboard_image_png(
    app: tauri::AppHandle,
    webview: tauri::Webview,
) -> Result<tauri::ipc::Response, String> {
    if webview.label() != "main" {
        crate::popup::log_line("[local] clipboard read refused: not the desktop window");
        return Err("only the desktop window reads the clipboard this way".into());
    }
    let png = tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_clipboard_manager::ClipboardExt;
        // Text, nothing, or a format the clipboard crate does not read: no
        // image to send.
        match app.clipboard().read_image() {
            Ok(image) => png_of_rgba(image.rgba(), image.width(), image.height()),
            Err(_) => Ok(Vec::new()),
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(png))
}

/// `rgba` (`width` x `height`, 8 bits a channel) as a PNG file. Sent over the
/// link: the default compression, smaller than the snip's fast one.
pub(crate) fn png_of_rgba(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    use image::codecs::png::{CompressionType, FilterType, PngEncoder};
    use image::{ExtendedColorType, ImageEncoder};
    if width == 0 || height == 0 {
        return Ok(Vec::new());
    }
    // The encoder panics on a buffer of the wrong size.
    if rgba.len() as u64 != u64::from(width) * u64::from(height) * 4 {
        return Err("image bytes do not match its size".into());
    }
    let mut png = Vec::new();
    PngEncoder::new_with_quality(&mut png, CompressionType::Default, FilterType::Adaptive)
        .write_image(rgba, width, height, ExtendedColorType::Rgba8)
        .map_err(|e| format!("encode: {e}"))?;
    Ok(png)
}

/// The bytes of the video at `path` that `range` (an HTTP `Range` value) asks
/// for, at most `MAX_CHUNK` of them. `head` sizes the answer without reading.
pub(crate) fn read_video(path: &str, range: Option<&str>, head: bool) -> Result<Chunk, MediaError> {
    let file = local_file(path).ok_or(MediaError::NotFound)?;
    let p = file.as_path();
    let mime = video_mime(p).ok_or(MediaError::NotFound)?;
    let meta = fs::metadata(p).map_err(|_| MediaError::NotFound)?;
    if !meta.is_file() {
        return Err(MediaError::NotFound);
    }
    let total = meta.len();
    if head {
        let end = total.saturating_sub(1);
        return Ok(Chunk {
            status: 200,
            mime,
            start: 0,
            end,
            total,
            body: Vec::new(),
        });
    }
    let (status, start, end) = match range.map_or(Ask::Whole, |r| parse_range(r, total)) {
        Ask::Unsatisfiable => return Err(MediaError::Unsatisfiable { total }),
        Ask::Part(start, end) => (206, start, end.min(start + MAX_CHUNK - 1)),
        Ask::Whole if total == 0 => (200, 0, 0),
        Ask::Whole if total <= MAX_CHUNK => (200, 0, total - 1),
        // Players always ask for a range; anything else gets the first part.
        Ask::Whole => (206, 0, MAX_CHUNK - 1),
    };
    let len = if total == 0 { 0 } else { end - start + 1 };
    let mut body = Vec::with_capacity(len as usize);
    let mut file = File::open(p).map_err(|_| MediaError::NotFound)?;
    file.seek(SeekFrom::Start(start))
        .map_err(|_| MediaError::NotFound)?;
    file.take(len)
        .read_to_end(&mut body)
        .map_err(|_| MediaError::NotFound)?;
    Ok(Chunk {
        status,
        mime,
        start,
        end,
        total,
        body,
    })
}

/// The file a protocol URL names in its `path` query parameter.
fn path_of(uri: &str) -> Option<String> {
    let url = Url::parse(uri).ok()?;
    let path = url.query_pairs().find(|(k, _)| k == "path")?.1.into_owned();
    Some(path)
}

/// The response to one `arkmedia` request.
fn respond(allowed: bool, uri: &str, range: Option<&str>, head: bool) -> Response<Vec<u8>> {
    let base = || {
        // The posters are drawn on a canvas, which a cross-origin video
        // would taint: the app's page sits at another origin than this one.
        Response::builder().header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
    };
    let not_found = || {
        base()
            .status(StatusCode::NOT_FOUND)
            .body(Vec::new())
            .unwrap()
    };
    // A remote page (the artifact panel) must not read the PC's files.
    if !allowed {
        return base()
            .status(StatusCode::FORBIDDEN)
            .body(Vec::new())
            .unwrap();
    }
    let Some(path) = path_of(uri) else {
        return not_found();
    };
    match read_video(&path, range, head) {
        Ok(chunk) => {
            let mut res = base()
                .status(chunk.status)
                .header(header::CONTENT_TYPE, chunk.mime)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
            if let Some(range) = chunk.content_range() {
                res = res.header(header::CONTENT_RANGE, range);
            }
            res.body(chunk.body).unwrap()
        }
        Err(MediaError::Unsatisfiable { total }) => base()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{total}"))
            .body(Vec::new())
            .unwrap(),
        Err(MediaError::NotFound) => not_found(),
    }
}

/// The `arkmedia` protocol handler: the file is read off the main thread,
/// which every protocol request is called on.
pub fn serve_protocol<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let allowed = ipc_allowed(ctx.webview_label());
    let uri = request.uri().to_string();
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let head = request.method() == Method::HEAD;
    tauri::async_runtime::spawn_blocking(move || {
        responder.respond(respond(allowed, &uri, range.as_deref(), head));
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn video_file(bytes: &[u8]) -> PathBuf {
        let path = std::env::temp_dir().join(format!("arkadia-media-{}.mp4", uuid::Uuid::new_v4()));
        fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn reads_the_ranges_players_ask_for() {
        assert_eq!(parse_range("bytes=0-", 10), Ask::Part(0, 9));
        assert_eq!(parse_range("bytes=2-4", 10), Ask::Part(2, 4));
        assert_eq!(parse_range("bytes=8-99", 10), Ask::Part(8, 9));
        assert_eq!(parse_range("bytes=-3", 10), Ask::Part(7, 9));
        assert_eq!(parse_range("bytes=0-1, 5-6", 10), Ask::Part(0, 1));
        assert_eq!(parse_range("bytes=10-", 10), Ask::Unsatisfiable);
        assert_eq!(parse_range("bytes=-0", 10), Ask::Unsatisfiable);
        assert_eq!(parse_range("bytes=5-2", 10), Ask::Whole);
        assert_eq!(parse_range("items=0-1", 10), Ask::Whole);
    }

    #[test]
    fn serves_a_part_of_the_file_with_its_size() {
        let path = video_file(b"0123456789");
        let chunk = read_video(path.to_str().unwrap(), Some("bytes=2-4"), false).unwrap();
        assert_eq!(chunk.status, 206);
        assert_eq!(chunk.body, b"234");
        assert_eq!(chunk.content_range().as_deref(), Some("bytes 2-4/10"));
        assert_eq!(chunk.mime, "video/mp4");

        let whole = read_video(path.to_str().unwrap(), None, false).unwrap();
        assert_eq!((whole.status, whole.body.len()), (200, 10));
        assert_eq!(whole.content_range(), None);

        let head = read_video(path.to_str().unwrap(), Some("bytes=0-"), true).unwrap();
        assert_eq!((head.status, head.total, head.body.len()), (200, 10, 0));

        assert_eq!(
            read_video(path.to_str().unwrap(), Some("bytes=10-"), false),
            Err(MediaError::Unsatisfiable { total: 10 })
        );
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn caps_a_part_at_one_chunk() {
        let path = video_file(&vec![7u8; (MAX_CHUNK + 10) as usize]);
        let chunk = read_video(path.to_str().unwrap(), Some("bytes=0-"), false).unwrap();
        assert_eq!(chunk.body.len() as u64, MAX_CHUNK);
        assert_eq!(chunk.end, MAX_CHUNK - 1);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn refuses_anything_but_a_local_video() {
        let missing = Err(MediaError::NotFound);
        assert_eq!(
            read_video("C:\\definitely\\missing.mp4", None, false),
            missing
        );
        assert_eq!(read_video("C:\\x\\notes.txt", None, false), missing);
        assert_eq!(
            read_video("\\\\server\\share\\clip.mp4", None, false),
            missing
        );
        assert_eq!(read_video("relative\\clip.mp4", None, false), missing);
    }

    #[test]
    fn only_drive_letter_paths_count_as_local_on_windows() {
        let local = |p: &str| local_file_on(p, Os::Windows, None, &|_| Link::No);
        // The drive prefix is only parsed by a Windows build of `Path`.
        if cfg!(windows) {
            assert_eq!(
                local("C:\\x\\clip.mp4"),
                Some(PathBuf::from("C:\\x\\clip.mp4"))
            );
            assert!(local("D:/clips/demo.webm").is_some());
        }
        // Windows reads these as network shares or devices.
        for path in [
            "\\\\server\\share\\clip.mp4",
            "//server/share/clip.mp4",
            "/\\server\\share\\clip.mp4",
            "\\/server\\share\\clip.mp4",
            "/\\.\\pipe\\x.mp4",
            "\\\\?\\UNC\\server\\share\\clip.mp4",
            "C:clip.mp4",
            "relative\\clip.mp4",
            "~/clip.mp4",
            "/Users/me/clip.mp4",
        ] {
            assert_eq!(local(path), None, "{path}");
        }
    }

    #[test]
    fn rooted_paths_off_the_automounter_count_as_local_on_macos() {
        let home = Path::new("/Users/me");
        let local = |p: &str| local_file_on(p, Os::Mac, Some(home), &|_| Link::No);
        assert_eq!(
            local("/Users/me/a.png"),
            Some(PathBuf::from("/Users/me/a.png"))
        );
        assert_eq!(
            local("~/Desktop/Capture d'écran.png"),
            Some(PathBuf::from("/Users/me/Desktop/Capture d'écran.png"))
        );
        assert_eq!(
            local("/private/tmp/./x/../clip.mp4"),
            Some(PathBuf::from("/private/tmp/clip.mp4"))
        );
        assert_eq!(
            local("/Volumes/Disque/clip.mp4"),
            Some(PathBuf::from("/Volumes/Disque/clip.mp4"))
        );
        assert_eq!(local_file_on("~/a.png", Os::Mac, None, &|_| Link::No), None);
        // Another machine (the automounter), a device, or not a rooted path.
        for path in [
            "/net/server/share/clip.mp4",
            "/NET/server/clip.mp4",
            "/home/me/clip.mp4",
            "/Network/Servers/server/clip.mp4",
            "/System/Volumes/Data/home/me/clip.mp4",
            "/system/volumes/data/net/server/clip.mp4",
            "/Users/me/../../net/server/clip.mp4",
            "/../home/me/clip.mp4",
            "/dev/fd/0",
            "//server/share/clip.mp4",
            "~",
            "~other/clip.mp4",
            "relative/clip.mp4",
            "C:\\x\\clip.mp4",
            "/Users/me/a\0.png",
            "/Networ\u{212A}/Servers/server/clip.mp4",
        ] {
            assert_eq!(local(path), None, "{path}");
        }
    }

    #[test]
    fn links_are_followed_before_the_check_on_macos() {
        let links = |p: &str| match p {
            "/Volumes/Macintosh HD" => Link::To("/".to_owned()),
            "/tmp" => Link::To("private/tmp".to_owned()),
            "/Users/me/loop" => Link::To("/Users/me/loop".to_owned()),
            "/Users/me/up" => Link::To("../..".to_owned()),
            // A target that is not text (`/net/host/\xff/x.png`).
            "/Users/me/odd" => Link::Unreadable,
            _ => Link::No,
        };
        let local = |p: &str| local_file_on(p, Os::Mac, None, &links);
        assert_eq!(
            local("/Volumes/Macintosh HD/Users/me/a.png"),
            Some(PathBuf::from("/Users/me/a.png"))
        );
        assert_eq!(
            local("/tmp/a.png"),
            Some(PathBuf::from("/private/tmp/a.png"))
        );
        for path in [
            "/Volumes/Macintosh HD/net/server/clip.mp4",
            "/Volumes/Macintosh HD/dev/fd/0",
            "/Users/me/up/home/me/clip.mp4",
            "/Users/me/loop/a.png",
            // A link it cannot read is never taken for a plain folder.
            "/Users/me/odd/x.png",
            "/Users/me/odd",
        ] {
            assert_eq!(local(path), None, "{path}");
        }
    }

    #[test]
    fn the_other_machine_reads_only_link_free_local_paths_on_windows() {
        // The drive prefix is only parsed by a Windows build of `Path`.
        if !cfg!(windows) {
            return;
        }
        let links = |p: &str| match p {
            "C:\\Users\\me\\share" => Link::To("\\\\server\\share".to_owned()),
            "C:\\Users\\me\\unc" => Link::To("\\\\?\\UNC\\server\\share".to_owned()),
            "C:\\Users\\me\\pipe" => Link::To("\\\\.\\pipe\\x".to_owned()),
            "C:\\Users\\me\\rooted" => Link::To("\\elsewhere".to_owned()),
            "C:\\Users\\me\\driverel" => Link::To("D:elsewhere".to_owned()),
            "C:\\Users\\me\\junction" => Link::To("\\\\?\\D:\\real".to_owned()),
            "C:\\Users\\me\\sibling" => Link::To("..\\other".to_owned()),
            "C:\\Users\\me\\loop" => Link::To("C:\\Users\\me\\loop".to_owned()),
            "D:\\real\\hop" => Link::To("\\\\server\\share".to_owned()),
            // A target that is not text (`\\server\share\<lone surrogate>`).
            "C:\\Users\\me\\odd" => Link::Unreadable,
            // A junction's verbatim target keeps a `/` in one part, which
            // Win32 splits again: `share` would never be checked.
            "C:\\Users\\me\\slashed" => Link::To("\\\\?\\C:\\Users\\me\\share/a.png".to_owned()),
            _ => Link::No,
        };
        let read = |p: &str| peer_file_on(p, Os::Windows, None, &links);
        assert_eq!(
            read("C:\\Users\\me\\a.png"),
            Some(PathBuf::from("C:\\Users\\me\\a.png"))
        );
        assert_eq!(
            read("C:/Users/me/x/../a.png"),
            Some(PathBuf::from("C:\\Users\\me\\a.png"))
        );
        assert_eq!(
            read("C:\\Users\\me\\junction\\a.png"),
            Some(PathBuf::from("D:\\real\\a.png"))
        );
        assert_eq!(
            read("C:\\Users\\me\\sibling\\a.png"),
            Some(PathBuf::from("C:\\Users\\other\\a.png"))
        );
        // Win32 takes `..` off as written, before any junction: the folder
        // that holds it, never the target's parent (`D:\`).
        assert_eq!(
            read("C:\\Users\\me\\junction\\..\\a.png"),
            Some(PathBuf::from("C:\\Users\\me\\a.png"))
        );
        assert_eq!(
            read("C:\\..\\Users\\.\\me\\a.png"),
            Some(PathBuf::from("C:\\Users\\me\\a.png"))
        );
        // Names close to a device's, which are not one.
        for name in ["console.png", "COM10.png", "nullish", "AUXILIARY"] {
            let path = format!("C:\\Users\\me\\{name}");
            assert_eq!(read(&path), Some(PathBuf::from(&path)), "{name}");
        }
        for path in [
            "C:\\Users\\me\\share\\a.png",
            "C:\\Users\\me\\unc\\a.png",
            "C:\\Users\\me\\pipe\\a.png",
            "C:\\Users\\me\\rooted\\a.png",
            "C:\\Users\\me\\driverel\\a.png",
            // A link reached through a link is checked too.
            "C:\\Users\\me\\junction\\hop\\a.png",
            "C:\\Users\\me\\loop\\a.png",
            // An alternate stream of another file.
            "C:\\Users\\me\\notes.txt:a.png",
            // A link it cannot read, a `/` in a target's part.
            "C:\\Users\\me\\odd\\a.png",
            "C:\\Users\\me\\odd",
            "C:\\Users\\me\\slashed",
            // A device under its DOS name.
            "C:\\Users\\me\\NUL",
            "C:\\Users\\me\\com1.png",
            "C:\\Users\\me\\Con .txt",
            "C:\\Users\\me\\LPT\u{b2}",
            "C:\\Users\\me\\x\\..\\aux",
            "\\\\server\\share\\a.png",
            "/Users/me/a.png",
        ] {
            assert_eq!(read(path), None, "{path}");
        }
        let long = format!("C:\\{}.png", "a".repeat(PEER_PATH_MAX));
        assert_eq!(read(&long), None);
    }

    #[test]
    fn a_real_junction_is_followed_on_windows() {
        if !cfg!(windows) {
            return;
        }
        let base = std::env::temp_dir().join(format!("arkadia-peer-{}", uuid::Uuid::new_v4()));
        let real = base.join("real");
        fs::create_dir_all(&real).unwrap();
        fs::write(real.join("a.png"), b"png").unwrap();
        let junction = base.join("junction");
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction)
            .arg(&real)
            .output()
            .is_ok_and(|o| o.status.success());
        if made {
            let through = junction.join("a.png");
            assert_eq!(
                peer_file(through.to_str().unwrap()),
                Some(real.join("a.png"))
            );
            // `junction\..` is `base`, as Windows opens it.
            let up = format!("{}\\..\\b.png", junction.to_str().unwrap());
            assert_eq!(peer_file(&up), Some(base.join("b.png")));
            fs::remove_dir(&junction).unwrap();
        }
        fs::remove_dir_all(&base).unwrap();
    }

    /// A link whose target is not text (`\\server\share\<lone surrogate>`,
    /// `/net/host/\xff`) is refused, never walked through as a folder.
    #[test]
    fn a_link_whose_target_is_not_text_stops_the_walk() {
        let base = std::env::temp_dir().join(format!("arkadia-peer-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        let odd = base.join("odd");
        #[cfg(windows)]
        let made = {
            use std::os::windows::ffi::OsStringExt;
            let target = base.join(std::ffi::OsString::from_wide(&[0xD800]));
            fs::create_dir(&target).unwrap();
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&odd)
                .arg(&target)
                .output()
                .is_ok_and(|o| o.status.success())
        };
        #[cfg(unix)]
        let made = {
            use std::os::unix::ffi::OsStrExt;
            let target = std::ffi::OsStr::from_bytes(b"/net/host/\xff");
            std::os::unix::fs::symlink(target, &odd).is_ok()
        };
        assert!(made, "the link is made");
        let odd = odd.to_str().unwrap();
        assert_eq!(read_symlink(odd), Link::Unreadable);
        assert_eq!(peer_file(&format!("{odd}/x.png")), None);
        assert_eq!(peer_path_found(odd), Err(PeerRefusal::NotLocal));
        if cfg!(unix) {
            assert_eq!(local_file(&format!("{odd}/x.png")), None);
        }
        let missing = base.join("missing");
        assert_eq!(read_symlink(missing.to_str().unwrap()), Link::No);
        assert_eq!(read_symlink(base.to_str().unwrap()), Link::No);
        if cfg!(windows) {
            // A junction is no folder: remove it before what it points to.
            fs::remove_dir(odd).unwrap();
        }
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_other_machine_learns_whether_a_file_or_a_folder_is_here() {
        let base = std::env::temp_dir().join(format!("arkadia-peer-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        // Any extension, a folder too: nothing but the entry's kind is read.
        let code = base.join("main.ts");
        fs::write(&code, b"secret").unwrap();
        for found in [&code, &base] {
            assert_eq!(peer_path_found(found.to_str().unwrap()), Ok(true));
        }
        let missing = base.join("missing.ts");
        assert_eq!(peer_path_found(missing.to_str().unwrap()), Ok(false));
        fs::remove_dir_all(&base).unwrap();

        let remote = if cfg!(windows) {
            "\\\\server\\share\\a.ts"
        } else {
            "/net/server/share/a.ts"
        };
        for path in [remote, "relative/a.ts", "", "/Users/me/a\0.ts"] {
            assert_eq!(peer_path_found(path), Err(PeerRefusal::NotLocal), "{path}");
        }
        if cfg!(windows) {
            for path in ["C:\\Users\\NUL", "C:\\x\\notes.txt:secret"] {
                assert_eq!(peer_path_found(path), Err(PeerRefusal::NotLocal), "{path}");
            }
        }
    }

    #[test]
    fn the_other_machine_reads_a_media_file_part_by_part() {
        let path = video_file(b"0123456789");
        let chunk = peer_chunk_of(&path, 4).unwrap();
        assert_eq!(
            (chunk.total, chunk.offset, chunk.mime),
            (10, 4, "video/mp4")
        );
        assert_eq!(chunk.data, "NDU2Nzg5");
        let end = peer_chunk_of(&path, 10).unwrap();
        assert_eq!(end.data, "");
        assert_eq!(peer_chunk_of(&path, 11), Err(PeerRefusal::BadOffset));
        fs::remove_file(&path).unwrap();

        let big = video_file(b"");
        File::options()
            .write(true)
            .open(&big)
            .unwrap()
            .set_len(PEER_CHUNK + 3)
            .unwrap();
        let first = peer_chunk_of(&big, 0).unwrap();
        assert_eq!(first.data.len(), PEER_CHUNK.div_ceil(3) as usize * 4);
        File::options()
            .write(true)
            .open(&big)
            .unwrap()
            .set_len(PEER_VIDEO_MAX + 1)
            .unwrap();
        assert_eq!(peer_chunk_of(&big, 0), Err(PeerRefusal::TooLarge));
        fs::remove_file(&big).unwrap();
    }

    #[test]
    fn the_other_machine_reads_images_and_videos_only() {
        let dir = std::env::temp_dir();
        let image = dir.join(format!("arkadia-peer-{}.PNG", uuid::Uuid::new_v4()));
        fs::write(&image, b"png").unwrap();
        let chunk = peer_chunk_of(&image, 0).unwrap();
        assert_eq!((chunk.mime, chunk.data.as_str()), ("image/png", "cG5n"));
        File::options()
            .write(true)
            .open(&image)
            .unwrap()
            .set_len(PEER_IMAGE_MAX + 1)
            .unwrap();
        assert_eq!(peer_chunk_of(&image, 0), Err(PeerRefusal::TooLarge));
        fs::remove_file(&image).unwrap();

        for name in ["notes.txt", "drawing.svg", "tool.exe", "noext"] {
            let other = dir.join(format!("arkadia-peer-{}-{name}", uuid::Uuid::new_v4()));
            fs::write(&other, b"secret").unwrap();
            assert_eq!(
                peer_chunk_of(&other, 0),
                Err(PeerRefusal::NotMedia),
                "{name}"
            );
            fs::remove_file(&other).unwrap();
        }
        // A folder named like an image.
        let folder = dir.join(format!("arkadia-peer-{}.png", uuid::Uuid::new_v4()));
        fs::create_dir(&folder).unwrap();
        assert_eq!(peer_chunk_of(&folder, 0), Err(PeerRefusal::NotFound));
        fs::remove_dir(&folder).unwrap();

        let remote = if cfg!(windows) {
            "\\\\server\\share\\a.png"
        } else {
            "/net/server/share/a.png"
        };
        assert_eq!(read_peer_chunk(remote, 0), Err(PeerRefusal::NotLocal));
        assert_eq!(
            read_peer_chunk("relative/a.png", 0),
            Err(PeerRefusal::NotLocal)
        );
    }

    #[test]
    fn only_arkadias_own_windows_get_the_file() {
        let path = video_file(b"0123456789");
        let uri = Url::parse_with_params(
            "http://arkmedia.localhost/",
            [("path", path.to_str().unwrap())],
        )
        .unwrap()
        .to_string();
        assert_eq!(
            respond(true, &uri, Some("bytes=0-1"), false).status(),
            StatusCode::PARTIAL_CONTENT
        );
        assert_eq!(
            respond(false, &uri, Some("bytes=0-1"), false).status(),
            StatusCode::FORBIDDEN
        );
        fs::remove_file(path).unwrap();
    }

    fn any_file(bytes: &[u8]) -> PathBuf {
        let path = std::env::temp_dir().join(format!("arkadia-local-{}.pdf", uuid::Uuid::new_v4()));
        fs::write(&path, bytes).unwrap();
        path
    }


    #[test]
    fn this_machine_reads_any_file_part_by_part_to_send_it() {
        assert_eq!(LOCAL_READ_MAX, 200 << 20);
        let bytes: Vec<u8> = (0..PEER_CHUNK * 2 + 5).map(|i| (i % 251) as u8).collect();
        let path = any_file(&bytes);
        let name = path.to_str().unwrap();
        let mut got = Vec::new();
        loop {
            let part = read_local_part(name, got.len() as u64).unwrap();
            assert_eq!(part.total, bytes.len() as u64);
            let data = part.data;
            assert!(data.len() as u64 <= PEER_CHUNK);
            if data.is_empty() {
                break;
            }
            got.extend(data);
        }
        assert_eq!(got, bytes);
        assert_eq!(
            read_local_part(name, bytes.len() as u64 + 1),
            Err(LocalRefusal::BadOffset)
        );
        fs::remove_file(&path).unwrap();

        let empty = any_file(b"");
        let part = read_local_part(empty.to_str().unwrap(), 0).unwrap();
        assert_eq!((part.total, part.data.len()), (0, 0));
        assert_eq!(local_part_of(&empty, 1, 10), Err(LocalRefusal::BadOffset));
        fs::remove_file(&empty).unwrap();
    }

    #[test]
    fn this_machine_checks_the_cap_on_every_part() {
        let path = any_file(b"0123456789");
        assert_eq!(local_part_of(&path, 0, 9), Err(LocalRefusal::TooLarge));
        assert!(local_part_of(&path, 0, 12).is_ok());
        // Grown past the cap between two parts.
        fs::write(&path, b"01234567890123456789").unwrap();
        assert_eq!(local_part_of(&path, 10, 12), Err(LocalRefusal::TooLarge));
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(LOCAL_READ_MAX + 1)
            .unwrap();
        assert_eq!(
            read_local_part(path.to_str().unwrap(), 0),
            Err(LocalRefusal::TooLarge)
        );
        fs::remove_file(&path).unwrap();
    }

    #[test]
    fn this_machine_sends_no_folder_share_or_special_file() {
        let dir = std::env::temp_dir().join(format!("arkadia-local-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(
            read_local_part(dir.to_str().unwrap(), 0),
            Err(LocalRefusal::Folder)
        );
        assert_eq!(
            read_local_part(dir.join("missing.pdf").to_str().unwrap(), 0),
            Err(LocalRefusal::NotFound)
        );
        #[cfg(unix)]
        {
            let fifo = dir.join("fifo");
            let made = std::process::Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .is_ok_and(|s| s.success());
            if made {
                assert_eq!(
                    read_local_part(fifo.to_str().unwrap(), 0),
                    Err(LocalRefusal::NotAFile)
                );
            }
        }
        fs::remove_dir_all(&dir).unwrap();
        // A share, its mixed-slash spelling, a device, a relative path.
        let refused = if cfg!(windows) {
            [
                "\\\\server\\share\\a.pdf",
                "/\\server\\share\\a.pdf",
                "C:\\Users\\me\\NUL",
                "relative\\a.pdf",
            ]
        } else {
            [
                "/net/server/share/a.pdf",
                "//server/share/a.pdf",
                "/dev/zero",
                "relative/a.pdf",
            ]
        };
        for path in refused {
            assert_eq!(
                read_local_part(path, 0),
                Err(LocalRefusal::NotLocal),
                "{path}"
            );
        }
    }

    #[test]
    fn a_part_goes_raw_its_size_first() {
        let part = LocalPart {
            total: 0x0102_0304_0506,
            data: vec![9, 8, 7],
        };
        assert_eq!(
            part.into_bytes(),
            [0, 0, 1, 2, 3, 4, 5, 6, 9, 8, 7].to_vec()
        );
        let empty = LocalPart {
            total: 0,
            data: Vec::new(),
        };
        assert_eq!(empty.into_bytes(), vec![0; LOCAL_PART_HEADER]);
    }

    #[test]
    fn the_clipboard_image_goes_as_png() {
        // 2 x 1: a red pixel, then a half transparent blue one.
        let rgba = [255, 0, 0, 255, 0, 0, 255, 128];
        let png = png_of_rgba(&rgba, 2, 1).unwrap();
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        let back = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!((back.width(), back.height()), (2, 1));
        assert_eq!(back.into_raw(), rgba.to_vec());
        assert_eq!(png_of_rgba(&[], 0, 0).unwrap(), Vec::<u8>::new());
        // Fewer bytes than its size says: refused, never padded.
        assert!(png_of_rgba(&rgba, 3, 1).is_err());
    }

    #[test]
    fn the_other_machine_and_the_phone_never_read_a_file_this_way() {
        use crate::remote::{client, peer_link};
        for cmd in ["local_file_part", "clipboard_image_png"] {
            assert!(!peer_link::COMMANDS.contains(&cmd));
            assert!(!client::COMMANDS.contains(&cmd));
            assert!(!client::PEER_COMMANDS.contains(&cmd));
            let args = serde_json::json!({ "path": "C:\\a.pdf", "offset": 0, "paneId": "p" });
            // Every call of the link, the phone's relayed ones included, is
            // checked by `peer_link::check_invoke`; the thin client's and the
            // peer seat's by `client::check_invoke`.
            let panes = std::collections::HashSet::from(["p".to_owned()]);
            assert!(peer_link::check_invoke(cmd, args.clone(), &panes).is_err());
            for seat in [client::Seat::Client, client::Seat::Peer] {
                assert!(client::check_invoke(cmd, &args, None, 1, seat).is_err());
            }
        }
    }
}
