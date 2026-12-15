//! Files dropped or pasted on the Mac page (`/upload`, client devices only):
//! the Mac's file lands on this PC, where the sessions run, and its path here
//! goes where the desktop would put the dropped file's own (a chat's cards,
//! a terminal's prompt).
//!
//! Each lands in `answer-images\mac` of Arkadia's local folder: inside the
//! folder every chat session may read without asking (`answerImagesRoots`,
//! `chat-server/answerImages.ts`). Only a file name is taken from the client,
//! cleaned (`file_name`), never a folder; a name in use gets a number, never
//! overwrites. The body is streamed to the file (`write_body`), never held
//! whole in memory. Files older than `KEEP` are pruned at the next upload.

use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use futures_util::{Stream, StreamExt};
use tokio::io::{AsyncWrite, AsyncWriteExt};

/// Largest file the Mac may send: a screen recording of a few minutes.
pub const MAX_UPLOAD: usize = 200 * 1024 * 1024;

/// Names numbered `name (2)`… up to this one before a dated one: pasted
/// screenshots are all `image.png`, and a count with no end would cost one
/// more try per paste for the month they are kept.
const NUMBERED: u64 = 9;

/// As long as the answers' images (`KEEP_MS`): a resumed session may read
/// them again.
const KEEP: Duration = Duration::from_secs(30 * 86_400);

/// Longest name kept, in chars (extension included).
const MAX_NAME: usize = 120;

/// The folder the uploads land in.
pub fn upload_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Arkadia")
        .join("answer-images")
        .join("mac")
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

/// A new file in `dir` named `name`, or `name (2)`… up to `NUMBERED`, then
/// `name (<ms since 1970>)`, `name (<ms>-2)`…: never an existing file. The
/// file, open for writing, and its path.
pub fn create(dir: &Path, name: &str, now: SystemTime) -> io::Result<(File, PathBuf)> {
    fs::create_dir_all(dir)?;
    let (stem, ext) = split_ext(name);
    let stamp = now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default();
    // Ends: each try names another file, and a folder holds a finite count.
    let mut n: u64 = 0;
    loop {
        n += 1;
        let candidate = match n {
            1 => dir.join(name),
            2..=NUMBERED => dir.join(format!("{stem} ({n}){ext}")),
            _ if n == NUMBERED + 1 => dir.join(format!("{stem} ({stamp}){ext}")),
            _ => dir.join(format!("{stem} ({stamp}-{}){ext}", n - NUMBERED)),
        };
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => return Ok((file, candidate)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
}

/// A file being written, removed when dropped unless `keep` is called: the
/// handler may be dropped in the middle of the body (a closed connection),
/// never to reach its own clean-up.
pub struct Partial(Option<PathBuf>);

impl Partial {
    pub fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    /// The whole file's path: it stays.
    pub fn keep(mut self) -> PathBuf {
        self.0.take().unwrap_or_default()
    }
}

impl Drop for Partial {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            // Removed even while a write is still open on it (std shares
            // delete), at its last handle's close.
            let _ = fs::remove_file(path);
        }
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

/// Removes the files of `dir` last written before `now - KEEP`.
pub fn prune(dir: &Path, now: SystemTime) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        let old = meta
            .modified()
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > KEEP);
        if meta.is_file() && old {
            let _ = fs::remove_file(entry.path());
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

    /// The name `create` gave, with `bytes` written in it.
    fn save(dir: &Path, name: &str, bytes: &[u8], now: SystemTime) -> String {
        use std::io::Write;
        let (mut file, path) = create(dir, name, now).unwrap();
        file.write_all(bytes).unwrap();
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
    fn a_partial_file_is_removed_unless_kept() {
        let dir = tempfile::tempdir().unwrap();
        let cut = dir
            .path()
            .join(save(dir.path(), "a.mp4", b"x", SystemTime::now()));
        drop(Partial::new(cut.clone()));
        assert!(!cut.exists());
        let whole = dir
            .path()
            .join(save(dir.path(), "b.mp4", b"x", SystemTime::now()));
        assert_eq!(Partial::new(whole.clone()).keep(), whole);
        assert!(whole.exists());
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
}
