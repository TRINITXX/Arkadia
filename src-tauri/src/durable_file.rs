//! Whole-file reads and writes for the settings store (`store.json`) and its
//! backup ring, in the app data dir.
//!
//! `tauri-plugin-store` saves with an in-place `fs::write`. A PC crash in the
//! middle leaves a torn file, and on 2026-07-17 and again on 2026-12-01 it tore
//! `store.json` and every backup at once (all written within the same seconds).
//! Here a file is written to a temp sibling, flushed to disk, then renamed over
//! the target: after a crash the target is either the old file or the new one,
//! never half of one.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager};

/// A bare `*.json` file name: no directory part and no DOS device name
/// (`NUL.json`, `COM1.json` open a device), so a caller can only reach a
/// file of the app data dir itself.
fn is_valid_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let is_device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());
    name.len() <= 64
        && name.ends_with(".json")
        && !name.starts_with('.')
        && !is_device
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn resolve(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    if !is_valid_name(name) {
        return Err(format!("invalid store file name: {name}"));
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(name))
}

/// The file's text, or `None` when it is missing or not valid UTF-8 (torn).
pub fn read_whole(path: &Path) -> io::Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::InvalidData
            ) =>
        {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

/// Replaces `path` with `contents` whole: temp sibling, flush, rename.
pub fn write_whole(path: &Path, contents: impl AsRef<[u8]>) -> io::Result<()> {
    // Unique per call: two saves of the same file may run at once.
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("store path has no parent dir"))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| io::Error::other("store path has no file name"))?
        .to_string_lossy();
    fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(
        ".{file_name}.{}.{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let written = (|| {
        let mut out = fs::File::create(&tmp)?;
        // The replaced file keeps its mode: a private one (Claude Code's
        // `.claude.json`, 0600 on macOS) must not come back at the umask's.
        // Set before any byte is written.
        #[cfg(unix)]
        if let Ok(meta) = fs::metadata(path) {
            out.set_permissions(meta.permissions())?;
        }
        out.write_all(contents.as_ref())?;
        out.sync_all()?;
        drop(out);
        rename_with_retry(&tmp, path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

/// An antivirus scan or the search indexer can hold the target for a moment
/// on Windows: retry a denied or shared-locked rename a few times.
fn rename_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    let mut attempt = 0;
    loop {
        match fs::rename(from, to) {
            // 32 = ERROR_SHARING_VIOLATION, 33 = ERROR_LOCK_VIOLATION.
            Err(e)
                if attempt < 5
                    && (e.kind() == io::ErrorKind::PermissionDenied
                        || matches!(e.raw_os_error(), Some(32 | 33))) =>
            {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(20));
            }
            result => return result,
        }
    }
}

#[tauri::command]
pub async fn durable_file_read(app: AppHandle, name: String) -> Result<Option<String>, String> {
    let path = resolve(&app, &name)?;
    tauri::async_runtime::spawn_blocking(move || read_whole(&path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{name}: {e}"))
}

#[tauri::command]
pub async fn durable_file_write(app: AppHandle, name: String, text: String) -> Result<(), String> {
    let path = resolve(&app, &name)?;
    tauri::async_runtime::spawn_blocking(move || write_whole(&path, &text))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{name}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "arkadia-durable-{tag}-{}-{}",
            std::process::id(),
            SEQ_TEST.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }
    static SEQ_TEST: AtomicU64 = AtomicU64::new(0);

    #[cfg(unix)]
    #[test]
    fn a_private_file_stays_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("mode");
        let file = dir.join(".claude.json");
        fs::write(&file, "{}").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();

        write_whole(&file, "{\"pairedDeviceId\":\"x\"}").unwrap();

        let mode = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn replaces_an_existing_file_whole_and_leaves_no_temp_behind() {
        let dir = temp_dir("replace");
        let file = dir.join("store.json");
        fs::write(&file, "{\"old\":true}").unwrap();

        write_whole(&file, "{\"projects\":[]}").unwrap();

        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"projects\":[]}");
        let names: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["store.json".to_string()]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reads_a_missing_or_torn_file_as_none() {
        let dir = temp_dir("read");
        assert_eq!(read_whole(&dir.join("store.bak4.json")).unwrap(), None);
        let torn = dir.join("store.bak1.json");
        fs::write(&torn, [0xff, 0xfe, 0x00, 0x7b]).unwrap();
        assert_eq!(read_whole(&torn).unwrap(), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_bare_json_names_reach_the_data_dir() {
        assert!(is_valid_name("store.json"));
        assert!(is_valid_name("store.bak5.json"));
        assert!(is_valid_name("store.dev.json"));
        assert!(!is_valid_name("../store.json"));
        assert!(!is_valid_name("..\\store.json"));
        assert!(!is_valid_name("C:store.json"));
        assert!(!is_valid_name(".store.json.1.tmp"));
        assert!(!is_valid_name("store.txt"));
        assert!(!is_valid_name("NUL.json"));
        assert!(!is_valid_name("con.json"));
        assert!(!is_valid_name("COM1.json"));
        assert!(!is_valid_name("lpt9.bak.json"));
        assert!(is_valid_name("COMPANY.json"));
        assert!(!is_valid_name("store.json:stream"));
        assert!(!is_valid_name(""));
    }
}
