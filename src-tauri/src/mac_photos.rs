//! The picker's « Photos » tab on the Mac: the iCloud Photos library through
//! PhotoKit (the Photos framework), as the iPhone shows it. pc1 lists the
//! iCloud for Windows folder instead (`photos.rs`); the Mac has no such
//! folder, and with optimized storage most of its originals are only in
//! iCloud anyway.
//!
//! A photo travels as `photos:<PHAsset localIdentifier>` in a `FileEntry`'s
//! path. Its tile (`thumbnail`) is a small JPEG PhotoKit renders, fetched
//! from iCloud when needed (a tile has no hover preview); `photo_export`
//! gets the full photo and writes it under `answer-images/photos`, which every
//! chat reads without asking, HEIC turned into JPEG (Claude reads neither
//! HEIC nor HEIF). The frontend calls `photo_export` on any picked path: one
//! without the prefix comes back unchanged.
//!
//! macOS asks once for Photos access (`NSPhotoLibraryUsageDescription`,
//! `Info.plist`), at the first listing. PhotoKit calls back on its own
//! threads: every request runs synchronously on a worker thread of its own
//! (`on_worker`), never the main one, and the command gives up after a delay
//! while that worker finishes on its own. Those waits (minutes for the
//! access prompt or an iCloud download) run on the blocking pool
//! (`off_runtime`), never on a thread of the async runtime that every other
//! command and the peer link share. The paths, names and formats are plain
//! code, tested on both systems; PhotoKit is compiled on macOS only.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::remote::upload;

/// Prefix of a PhotoKit photo's path.
const PREFIX: &str = "photos:";

/// Longest identifier taken: a `localIdentifier` is a UUID and a short suffix
/// (`…-4B8E/L0/001`).
const MAX_ID: usize = 200;

/// The answer when Photos access was refused.
const DENIED: &str = "Accès aux photos refusé : à autoriser dans Réglages Système › Confidentialité et sécurité › Photos.";

/// The answer when the access prompt was left unanswered past its wait.
const NO_ANSWER: &str = "Pas de réponse à la demande d'accès aux photos.";

/// The answer when the full photo did not arrive in time.
const NOT_FROM_ICLOUD: &str = "La photo n'a pas pu venir d'iCloud.";

/// A `photos:` path on a machine without PhotoKit (pc1).
const NO_PHOTOKIT: &str = "Photos library paths only exist on the Mac";

/// The PhotoKit identifier of a `photos:` path, or `None` for any other path
/// or an identifier with characters a `localIdentifier` never has.
pub(crate) fn asset_id(path: &str) -> Option<&str> {
    let id = path.strip_prefix(PREFIX)?;
    let fits = !id.is_empty()
        && id.len() <= MAX_ID
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-/_".contains(c));
    fits.then_some(id)
}

/// What an exported photo becomes: its own bytes under its own type, or a
/// JPEG PhotoKit renders upright.
#[derive(Debug, PartialEq, Eq)]
enum Export {
    Keep(&'static str),
    Jpeg,
}

/// Whether a photo stored as `uti` is rendered to JPEG whatever its
/// orientation (HEIC, HEIF, RAW, TIFF): its data is then never downloaded
/// just to read its type, the render is the only download.
fn rendered_whatever(uti: &str) -> bool {
    export_kind(uti, 1) == Export::Jpeg
}

/// The export of a photo whose data PhotoKit gave as `uti`, with this EXIF
/// orientation: kept as is when Claude reads the type and nothing needs
/// turning, otherwise (HEIC, HEIF, RAW, TIFF, a rotated capture) rendered
/// to JPEG.
fn export_kind(uti: &str, orientation: u32) -> Export {
    // 0: PhotoKit gave none, read as upright.
    if orientation > 1 {
        return Export::Jpeg;
    }
    match uti {
        "public.jpeg" => Export::Keep("jpg"),
        "public.png" => Export::Keep("png"),
        "com.compuserve.gif" => Export::Keep("gif"),
        "org.webmproject.webp" => Export::Keep("webp"),
        _ => Export::Jpeg,
    }
}

/// `original` with the extension `ext`, kept when it already says so
/// (`.JPG`, `.jpeg` for a JPEG), then cleaned as an uploaded name.
fn export_name(original: &str, ext: &str) -> String {
    let (stem, current) = match original.rsplit_once('.') {
        Some((stem, current)) => (stem, current.to_ascii_lowercase()),
        None => (original, String::new()),
    };
    let same = current == ext || (ext == "jpg" && current == "jpeg");
    let name = if stem.trim().is_empty() {
        format!("photo.{ext}")
    } else if same {
        original.to_string()
    } else {
        format!("{stem}.{ext}")
    };
    upload::file_name(&name).unwrap_or_else(|| format!("photo.{ext}"))
}

/// The folder exported photos land in: in `answer-images`, which every chat
/// reads without asking (`answerImagesRoots`, `chat-server/answerImages.ts`).
fn export_dir() -> PathBuf {
    upload::answer_images().join("photos")
}

/// Writes `bytes` in `dir` under `name`, or `name (2)`… : never over an
/// existing file (`upload::publish`). A cut write leaves no file under a
/// name a chat is given.
fn save(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<PathBuf> {
    upload::prune(dir, SystemTime::now());
    let (mut file, part) = upload::create_part(dir)?;
    let part = upload::Partial::new(part);
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    upload::publish(part.path(), dir, name, SystemTime::now())
}

/// The newest photos of the library, newest first, as the picker lists them.
#[cfg_attr(target_os = "macos", allow(unreachable_code))]
pub(crate) fn recent(limit: usize) -> Result<Vec<crate::photos::FileEntry>, String> {
    #[cfg(target_os = "macos")]
    return kit::recent(limit);
    let _ = limit;
    Err(NO_PHOTOKIT.into())
}

/// The tile's JPEG of a `photos:` photo, cached on disk like the folder
/// photos' thumbnails (`photos::thumbnail_bytes`).
#[cfg_attr(target_os = "macos", allow(unreachable_code))]
pub(crate) fn thumbnail(app: &tauri::AppHandle, id: &str) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "macos")]
    return kit::thumbnail(app, id);
    let _ = (app, id);
    Err(NO_PHOTOKIT.into())
}

/// Runs a blocking PhotoKit `job` on Tauri's blocking pool. A
/// `#[tauri::command(async)]` with a plain body runs on a thread of the
/// async runtime: ten photos coming from iCloud at once would hold them all
/// and freeze the peer link and every other async command.
pub(crate) async fn off_runtime<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|e| format!("photokit task: {e}"))?
}

/// A picked path as a file a chat can read: a `photos:` photo is fetched
/// whole (from iCloud if need be, `NOT_FROM_ICLOUD` past two minutes) and
/// written under `answer-images/photos`, its absolute path returned; any
/// other path comes back unchanged.
#[tauri::command]
pub async fn photo_export(path: String) -> Result<String, String> {
    let Some(id) = asset_id(&path).map(str::to_owned) else {
        return Ok(path);
    };
    off_runtime(move || export(&id)).await
}

/// `photo_export`'s download and write, blocking.
#[cfg_attr(target_os = "macos", allow(unreachable_code))]
fn export(id: &str) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    return kit::export(id);
    let _ = id;
    Err(NO_PHOTOKIT.into())
}

#[cfg(target_os = "macos")]
mod kit {
    use std::collections::HashMap;
    use std::sync::mpsc;
    use std::sync::{LazyLock, Mutex};
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::msg_send;
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSImageCompressionFactor,
    };
    use objc2_foundation::{
        NSArray, NSData, NSDate, NSDictionary, NSNumber, NSSize, NSSortDescriptor, NSString,
    };
    use objc2_photos::{
        PHAccessLevel, PHAsset, PHAssetMediaType, PHAssetResource, PHAssetResourceType,
        PHAssetSourceType, PHAuthorizationStatus, PHFetchOptions, PHImageContentMode,
        PHImageManager, PHImageManagerMaximumSize, PHImageRequestOptions,
        PHImageRequestOptionsDeliveryMode, PHImageRequestOptionsResizeMode,
        PHImageRequestOptionsVersion, PHPhotoLibrary,
    };
    use tauri::Manager;

    use super::{
        export_dir, export_kind, export_name, rendered_whatever, save, Export, DENIED,
        NOT_FROM_ICLOUD, NO_ANSWER, PREFIX,
    };
    use crate::photos::{cache_key, FileEntry, THUMB_EDGE, THUMB_QUALITY};

    /// How long the first listing waits for the user to answer the access
    /// prompt.
    const ASK_WAIT: Duration = Duration::from_secs(600);
    /// A tile: a small derivative, even from iCloud.
    const RENDER_WAIT: Duration = Duration::from_secs(60);
    /// A full photo from iCloud.
    const EXPORT_WAIT: Duration = Duration::from_secs(120);
    /// JPEG quality of a converted export.
    const EXPORT_QUALITY: f64 = 0.9;

    /// Where access stands, without asking.
    pub(super) fn status() -> PHAuthorizationStatus {
        // SAFETY: a class method without preconditions.
        unsafe { PHPhotoLibrary::authorizationStatusForAccessLevel(PHAccessLevel::ReadWrite) }
    }

    fn allowed(status: PHAuthorizationStatus) -> bool {
        status == PHAuthorizationStatus::Authorized || status == PHAuthorizationStatus::Limited
    }

    /// Access to the library, asked for once (the system prompt) if it never
    /// was. Waits for the answer: never call it on the main thread, nor on
    /// the async runtime. Unanswered past `ASK_WAIT`: `NO_ANSWER`, not a
    /// refusal.
    fn ensure_access() -> Result<(), String> {
        let mut now = status();
        if now == PHAuthorizationStatus::NotDetermined {
            let (tx, rx) = mpsc::channel::<PHAuthorizationStatus>();
            let handler = RcBlock::new(move |answer: PHAuthorizationStatus| {
                let _ = tx.send(answer);
            });
            // SAFETY: the handler only sends on a channel, from whatever
            // queue PhotoKit calls it on.
            unsafe {
                PHPhotoLibrary::requestAuthorizationForAccessLevel_handler(
                    PHAccessLevel::ReadWrite,
                    &handler,
                )
            };
            now = rx.recv_timeout(ASK_WAIT).unwrap_or(now);
        }
        if allowed(now) {
            Ok(())
        } else if now == PHAuthorizationStatus::NotDetermined {
            Err(NO_ANSWER.into())
        } else {
            Err(DENIED.into())
        }
    }

    /// Fails with `DENIED` unless access was given: only the listing asks.
    fn check_access() -> Result<(), String> {
        if allowed(status()) {
            Ok(())
        } else {
            Err(DENIED.into())
        }
    }

    /// Runs `job` on a thread of its own, in an autorelease pool, and waits
    /// for it at most `limit`: past it, `late` is the answer and the thread
    /// ends on its own (a synchronous PhotoKit request has no timeout).
    fn on_worker<T: Send + 'static>(
        limit: Duration,
        late: &str,
        job: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("photokit".into())
            .spawn(move || {
                let _ = tx.send(autoreleasepool(|_| job()));
            })
            .map_err(|e| format!("photokit thread: {e}"))?;
        match rx.recv_timeout(limit) {
            Ok(done) => done,
            Err(mpsc::RecvTimeoutError::Timeout) => Err(late.into()),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err("PhotoKit request failed".into()),
        }
    }

    fn millis(date: Option<Retained<NSDate>>) -> u64 {
        date.map(|d| d.timeIntervalSince1970())
            .filter(|s| *s > 0.0)
            .map(|s| (s * 1000.0) as u64)
            .unwrap_or(0)
    }

    pub(super) fn recent(limit: usize) -> Result<Vec<FileEntry>, String> {
        ensure_access()?;
        Ok(autoreleasepool(|_| list(limit)))
    }

    fn list(limit: usize) -> Vec<FileEntry> {
        if limit == 0 {
            return Vec::new();
        }
        // SAFETY: plain PhotoKit objects and fetches, on this thread.
        unsafe {
            let options = PHFetchOptions::new();
            let newest = NSSortDescriptor::sortDescriptorWithKey_ascending(
                Some(&NSString::from_str("creationDate")),
                false,
            );
            options.setSortDescriptors(Some(&*NSArray::from_retained_slice(&[newest])));
            options.setFetchLimit(limit);
            options.setIncludeHiddenAssets(false);
            options.setIncludeAssetSourceTypes(PHAssetSourceType::TypeUserLibrary);
            let found =
                PHAsset::fetchAssetsWithMediaType_options(PHAssetMediaType::Image, Some(&*options));
            let count = found.count().min(limit);
            let mut out = Vec::with_capacity(count);
            for i in 0..count {
                let asset = found.objectAtIndex(i);
                let id = asset.localIdentifier().to_string();
                out.push(FileEntry {
                    name: name_of(&asset, &id),
                    mtime: millis(asset.creationDate()),
                    path: format!("{PREFIX}{id}"),
                    size: 0,
                    is_dir: false,
                    is_image: true,
                });
            }
            out
        }
    }

    /// Original file names by identifier: one PhotoKit query per photo, and
    /// a name never changes.
    static NAMES: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

    /// The photo's resources (original, edited version…), a local query.
    fn resources(asset: &PHAsset) -> Vec<Retained<PHAssetResource>> {
        // SAFETY: a fetch on this thread.
        unsafe { PHAssetResource::assetResourcesForAsset(asset) }.to_vec()
    }

    /// The first resource of `kind`.
    fn of_type(
        resources: &[Retained<PHAssetResource>],
        kind: PHAssetResourceType,
    ) -> Option<&PHAssetResource> {
        // SAFETY: a plain getter.
        resources
            .iter()
            .find(|r| unsafe { r.r#type() } == kind)
            .map(|r| &**r)
    }

    /// The photo's original file name (`IMG_1234.HEIC`), else its identifier.
    fn name_of(asset: &PHAsset, id: &str) -> String {
        if let Some(name) = NAMES.lock().ok().and_then(|n| n.get(id).cloned()) {
            return name;
        }
        let resources = resources(asset);
        let pick = of_type(&resources, PHAssetResourceType::Photo)
            .or_else(|| resources.first().map(|r| &**r));
        // SAFETY: a plain getter.
        let name = pick
            .map(|r| unsafe { r.originalFilename() }.to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| id.to_string());
        if let Ok(mut names) = NAMES.lock() {
            names.insert(id.to_string(), name.clone());
        }
        name
    }

    /// The type of the data `original` would give (the edited version's if
    /// any), read from the resources without downloading anything.
    fn current_uti(asset: &PHAsset) -> Option<String> {
        let resources = resources(asset);
        let current = of_type(&resources, PHAssetResourceType::FullSizePhoto)
            .or_else(|| of_type(&resources, PHAssetResourceType::Photo))?;
        // `contentType`, its successor, is a `UTType`: one more crate
        // (`objc2-uniform-type-identifiers`) for the same string.
        // SAFETY: a plain getter.
        #[allow(deprecated)]
        let uti = unsafe { current.uniformTypeIdentifier() };
        Some(uti.to_string())
    }

    /// The asset of `id`, or an error once it left the library.
    fn asset(id: &str) -> Result<Retained<PHAsset>, String> {
        let ids = NSArray::from_retained_slice(&[NSString::from_str(id)]);
        // SAFETY: a fetch on this thread.
        unsafe { PHAsset::fetchAssetsWithLocalIdentifiers_options(&ids, None).firstObject() }
            .ok_or_else(|| "this photo is no longer in the library".to_string())
    }

    /// Options of a synchronous request that may download from iCloud.
    fn request_options() -> Retained<PHImageRequestOptions> {
        // SAFETY: plain setters on a new object.
        unsafe {
            let options = PHImageRequestOptions::new();
            options.setSynchronous(true);
            options.setNetworkAccessAllowed(true);
            options.setVersion(PHImageRequestOptionsVersion::Current);
            options.setDeliveryMode(PHImageRequestOptionsDeliveryMode::HighQualityFormat);
            options
        }
    }

    /// The photo rendered upright as JPEG, its long edge `edge` pixels at
    /// most (`None`: full size). Blocks the calling thread.
    fn render(asset: &PHAsset, edge: Option<u32>, quality: f64) -> Result<Vec<u8>, String> {
        let options = request_options();
        let size = match edge {
            Some(edge) => {
                // SAFETY: a plain setter.
                unsafe { options.setResizeMode(PHImageRequestOptionsResizeMode::Exact) };
                NSSize::new(edge as f64, edge as f64)
            }
            // SAFETY: a constant of the framework.
            None => unsafe { PHImageManagerMaximumSize },
        };
        let (tx, rx) = mpsc::channel::<Result<Vec<u8>, String>>();
        let handler = RcBlock::new(move |image: *mut NSImage, _info: *mut NSDictionary| {
            // SAFETY: PhotoKit passes null or a valid image.
            let out = match unsafe { image.as_ref() } {
                Some(image) => jpeg(image, quality),
                None => Err("Photos gave no image".into()),
            };
            let _ = tx.send(out);
        });
        // SAFETY: synchronous, so the handler runs on this thread before the
        // call returns; it only encodes and sends on a channel.
        unsafe {
            PHImageManager::defaultManager()
                .requestImageForAsset_targetSize_contentMode_options_resultHandler(
                    asset,
                    size,
                    PHImageContentMode::AspectFit,
                    Some(&*options),
                    &handler,
                )
        };
        rx.recv_timeout(EXPORT_WAIT)
            .unwrap_or_else(|_| Err("Photos gave no image".into()))
    }

    /// `image` as JPEG bytes at `quality` (0 to 1).
    fn jpeg(image: &NSImage, quality: f64) -> Result<Vec<u8>, String> {
        let tiff = image.TIFFRepresentation().ok_or("image without bitmap")?;
        let rep = NSBitmapImageRep::imageRepWithData(&tiff).ok_or("image without bitmap")?;
        let factor = NSNumber::new_f64(quality);
        // SAFETY: a constant of the framework.
        let key = unsafe { NSImageCompressionFactor };
        let value: &AnyObject = &factor;
        let properties = NSDictionary::from_slices(&[key], &[value]);
        // SAFETY: the compression factor is an NSNumber, as AppKit expects.
        let data = unsafe {
            rep.representationUsingType_properties(NSBitmapImageFileType::JPEG, &properties)
        }
        .ok_or("JPEG encoding failed")?;
        Ok(data.to_vec())
    }

    /// The photo's own data (the edited version if any), its type and EXIF
    /// orientation, downloaded from iCloud if need be. Blocks the calling
    /// thread.
    fn original(asset: &PHAsset) -> Result<(Vec<u8>, String, u32), String> {
        let options = request_options();
        let (tx, rx) = mpsc::channel::<Result<(Vec<u8>, String, u32), String>>();
        let handler = RcBlock::new(
            move |data: *mut NSData,
                  uti: *mut NSString,
                  orientation: u32,
                  _info: *mut NSDictionary| {
                // SAFETY: PhotoKit passes null or valid objects.
                let out = match unsafe { (data.as_ref(), uti.as_ref()) } {
                    (Some(data), Some(uti)) => Ok((data.to_vec(), uti.to_string(), orientation)),
                    (Some(data), None) => Ok((data.to_vec(), String::new(), orientation)),
                    _ => Err(NOT_FROM_ICLOUD.to_string()),
                };
                let _ = tx.send(out);
            },
        );
        let manager = unsafe { PHImageManager::defaultManager() };
        // Sent by hand: the generated binding takes a block whose orientation
        // is `CGImagePropertyOrientation`, only there with the `objc2-image-io`
        // feature (one more crate for one integer). That type is a uint32_t,
        // which the block here receives as `u32`.
        // SAFETY: the selector's arguments are an asset, options and a block
        // of this signature; synchronous, so it runs on this thread.
        let _: i32 = unsafe {
            msg_send![
                &*manager,
                requestImageDataAndOrientationForAsset: asset,
                options: &*options,
                resultHandler: &*handler
            ]
        };
        rx.recv_timeout(EXPORT_WAIT)
            .unwrap_or_else(|_| Err(NOT_FROM_ICLOUD.into()))
    }

    pub(super) fn thumbnail(app: &tauri::AppHandle, id: &str) -> Result<Vec<u8>, String> {
        check_access()?;
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {e}"))?
            .join("thumbs");
        let id = id.to_string();
        on_worker(
            RENDER_WAIT,
            "Photos took too long for this thumbnail",
            move || {
                let asset = asset(&id)?;
                // SAFETY: a plain getter.
                let stamp = millis(unsafe { asset.modificationDate() });
                let path = format!("{PREFIX}{id}");
                let cached = dir.join(format!(
                    "{}.jpg",
                    cache_key(&path, stamp.into(), THUMB_EDGE.into())
                ));
                if let Ok(bytes) = std::fs::read(&cached) {
                    return Ok(bytes);
                }
                let bytes = render(&asset, Some(THUMB_EDGE), f64::from(THUMB_QUALITY) / 100.0)?;
                // Best-effort, as the folder thumbnails.
                if std::fs::create_dir_all(&dir).is_ok() {
                    let _ = std::fs::write(&cached, &bytes);
                }
                Ok(bytes)
            },
        )
    }

    pub(super) fn export(id: &str) -> Result<String, String> {
        check_access()?;
        let id = id.to_string();
        let (bytes, name) = on_worker(EXPORT_WAIT, NOT_FROM_ICLOUD, move || {
            let asset = asset(&id)?;
            let original_name = name_of(&asset, &id);
            let as_jpeg = |asset: &PHAsset| {
                render(asset, None, EXPORT_QUALITY)
                    .map(|bytes| (bytes, export_name(&original_name, "jpg")))
                    .map_err(|_| NOT_FROM_ICLOUD.to_string())
            };
            // HEIC and the like are rendered whatever their orientation:
            // straight to the render, the photo downloaded once.
            if current_uti(&asset).is_some_and(|uti| rendered_whatever(&uti)) {
                return as_jpeg(&asset);
            }
            let (data, uti, orientation) = original(&asset)?;
            match export_kind(&uti, orientation) {
                Export::Keep(ext) => Ok((data, export_name(&original_name, ext))),
                Export::Jpeg => as_jpeg(&asset),
            }
        })?;
        let dir = export_dir();
        let path = save(&dir, &name, &bytes).map_err(|e| format!("{}: {e}", dir.display()))?;
        Ok(path.to_string_lossy().into_owned())
    }
}

/// The access status as PhotoKit reports it, for the smoke test.
#[cfg(all(test, target_os = "macos"))]
fn access_status() -> isize {
    kit::status().0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn only_a_photos_path_names_an_asset() {
        assert_eq!(
            asset_id("photos:8F3B2D1C-1A2B-4C3D-9E8F-0123456789AB/L0/001"),
            Some("8F3B2D1C-1A2B-4C3D-9E8F-0123456789AB/L0/001")
        );
        assert_eq!(asset_id("C:\\roll\\IMG_1.HEIC"), None);
        assert_eq!(asset_id("/Users/a/Pictures/x.jpg"), None);
        assert_eq!(asset_id("photos:"), None);
        assert_eq!(asset_id("Photos:ABC"), None);
        // Only what a `localIdentifier` holds: no dot, space or NUL.
        assert_eq!(asset_id("photos:ABC/../../etc"), None);
        assert_eq!(asset_id("photos:ABC DEF"), None);
        assert_eq!(asset_id("photos:ABC\0"), None);
        assert_eq!(
            asset_id(&format!("photos:{}", "A".repeat(MAX_ID + 1))),
            None
        );
    }

    #[test]
    fn heic_and_turned_photos_become_jpeg() {
        assert_eq!(export_kind("public.heic", 1), Export::Jpeg);
        assert_eq!(export_kind("public.heif", 1), Export::Jpeg);
        assert_eq!(export_kind("com.adobe.raw-image", 1), Export::Jpeg);
        assert_eq!(export_kind("public.tiff", 0), Export::Jpeg);
        // A portrait capture: its pixels lie on their side.
        assert_eq!(export_kind("public.jpeg", 6), Export::Jpeg);
        assert_eq!(export_kind("public.png", 3), Export::Jpeg);
    }

    #[test]
    fn only_formats_claude_reads_are_downloaded_before_their_render() {
        assert!(rendered_whatever("public.heic"));
        assert!(rendered_whatever("public.heif"));
        assert!(rendered_whatever("com.adobe.raw-image"));
        assert!(rendered_whatever("public.tiff"));
        // These keep their bytes when upright: their orientation is needed.
        assert!(!rendered_whatever("public.jpeg"));
        assert!(!rendered_whatever("public.png"));
        assert!(!rendered_whatever("com.compuserve.gif"));
        assert!(!rendered_whatever("org.webmproject.webp"));
    }

    #[test]
    fn upright_formats_claude_reads_keep_their_bytes() {
        assert_eq!(export_kind("public.jpeg", 1), Export::Keep("jpg"));
        assert_eq!(export_kind("public.png", 1), Export::Keep("png"));
        assert_eq!(export_kind("public.png", 0), Export::Keep("png"));
        assert_eq!(export_kind("com.compuserve.gif", 1), Export::Keep("gif"));
        assert_eq!(export_kind("org.webmproject.webp", 1), Export::Keep("webp"));
    }

    #[test]
    fn export_name_takes_the_new_type() {
        assert_eq!(export_name("IMG_0001.HEIC", "jpg"), "IMG_0001.jpg");
        assert_eq!(export_name("IMG_0002.JPG", "jpg"), "IMG_0002.JPG");
        assert_eq!(export_name("IMG_0003.jpeg", "jpg"), "IMG_0003.jpeg");
        assert_eq!(export_name("Capture.PNG", "png"), "Capture.PNG");
        assert_eq!(export_name("noext", "jpg"), "noext.jpg");
        // Never a hidden file, nor a bare extension.
        assert_eq!(export_name(".hidden", "png"), "photo.png");
        // A name from the library is cleaned as an uploaded one.
        assert_eq!(export_name("a:b/c$.HEIC", "jpg"), "c.jpg");
        assert_eq!(export_name("", "jpg"), "photo.jpg");
    }

    #[test]
    fn a_saved_photo_never_replaces_another() {
        let tmp = tempfile::tempdir().unwrap();
        let first = save(tmp.path(), "IMG_1.jpg", b"one").unwrap();
        let second = save(tmp.path(), "IMG_1.jpg", b"two").unwrap();
        assert_eq!(first, tmp.path().join("IMG_1.jpg"));
        assert_eq!(second, tmp.path().join("IMG_1 (2).jpg"));
        assert_eq!(fs::read(&first).unwrap(), b"one");
        assert_eq!(fs::read(&second).unwrap(), b"two");
        // No `.part` left behind.
        let left: Vec<_> = fs::read_dir(tmp.path()).unwrap().flatten().collect();
        assert_eq!(left.len(), 2);
    }

    #[test]
    fn exports_land_in_the_folder_chats_read() {
        assert!(export_dir().starts_with(upload::answer_images()));
        assert!(export_dir().ends_with("photos"));
    }

    #[test]
    fn any_other_path_comes_back_unchanged() {
        let path = "C:\\Users\\a\\Downloads\\x.png".to_string();
        let export = |p: &str| tauri::async_runtime::block_on(photo_export(p.into()));
        assert_eq!(export(&path), Ok(path));
        // pc1 has no library; the test binary on the Mac has no access.
        assert!(export("photos:ABC/L0/001").is_err());
    }

    /// PhotoKit answers from a binary without Photos access, without
    /// crashing and without asking (only the listing asks).
    #[cfg(target_os = "macos")]
    #[test]
    fn photokit_reports_an_access_status() {
        assert!((0..=4).contains(&access_status()));
    }
}
