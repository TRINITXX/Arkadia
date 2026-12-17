//! The in-app update (docs/portage-mac.md, « Bouton « Mettre à jour » »).
//! Each machine builds the next version by itself while Arkadia runs; this
//! module notices when it is ready, tells the page (`update_status`, event
//! `update-status`), and on `update_apply` starts a detached helper, then
//! quits the way the Quit menu does (`AppHandle::exit`: windows closed, the
//! `RunEvent::Exit` cleanup run, the single-instance lock released with the
//! process). `update_defer` (« À la prochaine ouverture ») keeps Arkadia
//! open and hides the button for that version; on macOS the helper then
//! swaps it in when Arkadia quits (`on_exit`), without reopening it. The
//! helper waits for this process to end, then:
//!
//! - Windows: `Rebuild Arkadia.bat` set the running exe aside and built the
//!   new one at the path Arkadia started from, so any next opening already
//!   runs it. Ready = a newer exe sits at that path and the rebuild said it
//!   is done (`arkadia.built`, written once the bundler is through), or it
//!   has stopped changing (`ExeWatch`); the helper starts it.
//! - macOS: `scripts/mac-release.sh` staged a signed `Arkadia.app` in
//!   `updates/ready/` with its `ready.json` (`read_ready`). `update_apply`
//!   claims it by renaming `ready/` first; the helper moves the running
//!   bundle aside, moves the new one in its place (never a write into a
//!   bundle), re-registers it with Launch Services and opens it.
//!
//! Release builds of the daily Arkadia only (`enabled`): a `tauri dev` copy
//! or the Lab never replaces the installed app.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

/// The page hears of every change of `UpdateStatus` under this name.
pub const EVENT: &str = "update-status";
/// Cheap checks (a stat or two, a small JSON): every 3 s, so the button
/// comes within seconds of the build's end (Alexis, 17/12/2026).
const POLL: Duration = Duration::from_secs(3);
/// Windows: how long the new exe must have stayed untouched. Cargo puts it
/// in place whole, but tauri's bundler then rewrites it in place (a bundle
/// type marker for each installer, then back), for a few tens of seconds.
const QUIET: Duration = Duration::from_secs(90);
/// The marker tauri's bundler patches into the exe; `UNK` once it is done.
const BUNDLE_MARKER: &[u8] = b"__TAURI_BUNDLE_TYPE_VAR_";
/// macOS: the bundle `scripts/mac-release-builder.zsh` stages.
const APP_NAME: &str = "Arkadia.app";
/// macOS: what the helper needs, nothing the user's shell set up.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MAC_HELPER_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin:\
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support";

/// What the page shows of the next version.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub ready: bool,
    /// macOS: the commit it was built from.
    pub commit: Option<String>,
    /// macOS: the version of `tauri.conf.json`.
    pub version: Option<String>,
    /// When it was built, `YYYY-MM-DDTHH:MM:SSZ` (Windows: the exe's date).
    pub built_at: Option<String>,
    /// « À la prochaine ouverture » was chosen for this version
    /// (`update_defer`): the page hides the button until another is ready.
    pub deferred: bool,
}

/// What `update_apply` installs.
#[derive(Clone, Debug, PartialEq)]
enum Found {
    /// Windows: the exe at the launch path, as it was when found ready.
    Exe(Stamp),
    /// macOS: the commit staged in `updates/ready/`.
    Bundle(String),
}

static FOUND: Mutex<Option<(UpdateStatus, Found)>> = Mutex::new(None);
/// The exe Arkadia started from, read once at launch (Windows: the rebuild
/// renames the running file, never this path).
static LAUNCH_EXE: OnceLock<PathBuf> = OnceLock::new();
static APPLYING: AtomicBool = AtomicBool::new(false);

fn enabled() -> bool {
    !cfg!(debug_assertions) && !crate::lab::LAB
}

/// Starts the watch, from `setup`. Does nothing in a debug build or the Lab.
pub fn spawn(app: AppHandle) {
    if !enabled() {
        return;
    }
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let _ = LAUNCH_EXE.set(exe.clone());
    // Before the first wait: the exe at the launch path is the running one.
    #[cfg(windows)]
    let mut watch = ExeWatch::new(exe);
    #[cfg(target_os = "macos")]
    let watch = match (bundle_of(&exe), updates_dir()) {
        (Some(_), Some(updates)) => BundleWatch {
            updates,
            identifier: tauri::Manager::config(&app).identifier.clone(),
        },
        // Not run from a bundle: nothing to replace.
        _ => return,
    };
    // A helper killed before it swapped (the Mac shut down) left its claim.
    #[cfg(target_os = "macos")]
    reclaim_stale(&watch.updates, unix_now());
    let _ = std::thread::Builder::new()
        .name("self-update".into())
        .spawn(move || loop {
            std::thread::sleep(POLL);
            #[cfg(windows)]
            let found = watch.poll(SystemTime::now());
            #[cfg(target_os = "macos")]
            let found = watch.poll();
            #[cfg(not(any(windows, target_os = "macos")))]
            let found: Option<(UpdateStatus, Found)> = None;
            publish(&app, found);
        });
}

/// Keeps the latest finding, and tells the page when what it shows changes.
fn publish(app: &AppHandle, found: Option<(UpdateStatus, Found)>) {
    let mut slot = FOUND.lock();
    let before = slot.as_ref().map(|(s, _)| s.clone()).unwrap_or_default();
    let found = carry_deferred(slot.as_ref(), found);
    let status = found.as_ref().map(|(s, _)| s.clone()).unwrap_or_default();
    *slot = found;
    // Told under the lock: a `update_defer` meanwhile is heard after it.
    if status != before {
        crate::popup::log_line(&format!("[update] status {status:?}"));
        let _ = app.emit(EVENT, status);
    }
}

/// The same version keeps its « À la prochaine ouverture »; another one (or
/// the same after a gap: a build started meanwhile) is offered anew.
fn carry_deferred(
    last: Option<&(UpdateStatus, Found)>,
    found: Option<(UpdateStatus, Found)>,
) -> Option<(UpdateStatus, Found)> {
    let (mut status, next) = found?;
    status.deferred = last.is_some_and(|(s, f)| s.deferred && *f == next);
    Some((status, next))
}

/// « À la prochaine ouverture »: no restart, the button hides for this
/// version. macOS installs it when Arkadia quits (`on_exit`).
#[tauri::command]
pub async fn update_defer(app: AppHandle) -> Result<(), String> {
    let mut slot = FOUND.lock();
    let (status, _) = slot.as_mut().ok_or("aucune nouvelle version n'est prête")?;
    if !status.deferred {
        status.deferred = true;
        crate::popup::log_line(&format!("[update] deferred {status:?}"));
    }
    // Told again even when already so, under the lock as `publish` does: a
    // page that missed it catches up on a second click.
    let _ = app.emit(EVENT, status.clone());
    Ok(())
}

/// Arkadia quits (`RunEvent::Exit`): a version put off to the next opening
/// goes in. macOS: the helper swaps the bundles once this process ended and
/// opens nothing. Windows: nothing to do, the rebuild already put the new
/// exe at the launch path.
pub fn on_exit() {
    if !enabled() || APPLYING.load(Ordering::SeqCst) {
        return;
    }
    let deferred = FOUND
        .lock()
        .as_ref()
        .filter(|(s, _)| s.deferred)
        .map(|(_, f)| f.clone());
    if let Some(found) = deferred {
        install_at_exit(&found);
    }
}

#[cfg(target_os = "macos")]
fn install_at_exit(found: &Found) {
    match start_helper(found, false) {
        Ok(()) => crate::popup::log_line("[update] installs once Arkadia ended"),
        Err(e) => crate::popup::log_line(&format!("[update] not installed at exit: {e}")),
    }
}

#[cfg(not(target_os = "macos"))]
fn install_at_exit(_found: &Found) {}

#[tauri::command]
pub async fn update_status() -> UpdateStatus {
    FOUND
        .lock()
        .as_ref()
        .map(|(s, _)| s.clone())
        .unwrap_or_default()
}

/// Hands over to the helper and quits. An error leaves Arkadia running.
#[tauri::command]
pub async fn update_apply(app: AppHandle) -> Result<(), String> {
    if !enabled() {
        return Err("la mise à jour ne vaut que pour l'appli installée".into());
    }
    let found = FOUND
        .lock()
        .as_ref()
        .map(|(_, f)| f.clone())
        .ok_or("aucune nouvelle version n'est prête")?;
    if APPLYING.swap(true, Ordering::SeqCst) {
        return Err("redémarrage déjà en cours".into());
    }
    if let Err(e) = start_helper(&found, true) {
        APPLYING.store(false, Ordering::SeqCst);
        crate::popup::log_line(&format!("[update] not applied: {e}"));
        return Err(e);
    }
    crate::popup::log_line("[update] helper started, quitting");
    app.exit(0);
    Ok(())
}

/// Windows: only for a restart now (`reopen`), the new exe being already in
/// place for any next opening.
#[cfg(windows)]
fn start_helper(found: &Found, _reopen: bool) -> Result<(), String> {
    let Found::Exe(ready) = found else {
        return Err("cette version n'est pas pour Windows".into());
    };
    let exe = LAUNCH_EXE.get().ok_or("chemin de lancement inconnu")?;
    // A new build may have started since: its exe is set aside or half done.
    if Stamp::of(exe).as_ref() != Some(ready) {
        return Err("la nouvelle version a changé : elle reviendra une fois compilée".into());
    }
    let dir = exe.parent().ok_or("l'exécutable n'a pas de dossier")?;
    let script = windows_helper_script(std::process::id(), exe);
    // No handle of ours goes with it (the phone server's socket among them).
    crate::gate::spawn_clean_console(&powershell_exe(), &powershell_args(&script), dir)
}

#[cfg(windows)]
fn powershell_exe() -> PathBuf {
    let system = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    PathBuf::from(system).join("System32\\WindowsPowerShell\\v1.0\\powershell.exe")
}

#[cfg(windows)]
fn powershell_args(script: &str) -> String {
    format!(
        "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
        encode_powershell(script)
    )
}

/// `reopen`: open the app once swapped (a restart), or leave it closed (the
/// quit after « À la prochaine ouverture »).
#[cfg(target_os = "macos")]
fn start_helper(found: &Found, reopen: bool) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    let Found::Bundle(commit) = found else {
        return Err("cette version n'est pas pour macOS".into());
    };
    let exe = LAUNCH_EXE.get().ok_or("chemin de lancement inconnu")?;
    let app = bundle_of(exe).ok_or("Arkadia ne tourne pas depuis une appli installée")?;
    let updates = updates_dir().ok_or("dossier Application Support introuvable")?;
    if app.starts_with(&updates) {
        return Err("Arkadia tourne depuis son dossier de mise à jour".into());
    }
    let claimed = updates.join(claimed_name(std::process::id(), unix_now()));
    claim(&updates, &claimed, commit)?;
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(updates.join("apply.log"));
    let mut cmd = mac_helper_command(
        std::process::id(),
        &claimed,
        &app,
        &updates,
        reopen,
        MAC_HELPER_PATH,
    );
    // Its own process group: nothing sent to Arkadia's reaches it.
    cmd.process_group(0).stdin(std::process::Stdio::null());
    if let Ok(log) = log {
        if let Ok(err) = log.try_clone() {
            cmd.stdout(log).stderr(err);
        }
    }
    match cmd.spawn() {
        Ok(_) => Ok(()),
        Err(e) => {
            give_back(&updates, &claimed);
            Err(format!("l'outil de remplacement n'a pas démarré : {e}"))
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn start_helper(_found: &Found, _reopen: bool) -> Result<(), String> {
    Err("pas de mise à jour sur ce système".into())
}

// ---------------------------------------------------------------- Windows

/// What tells two builds apart: Cargo and the bundler always change the date.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Stamp {
    len: u64,
    modified: SystemTime,
}

impl Stamp {
    fn of(path: &Path) -> Option<Stamp> {
        let meta = std::fs::metadata(path).ok()?;
        Some(Stamp {
            len: meta.len(),
            modified: meta.modified().ok()?,
        })
    }
}

/// What `Rebuild Arkadia.bat` writes beside the exe once the build and its
/// installers are done: newer than the exe, it is complete.
#[cfg_attr(not(windows), allow(dead_code))]
fn built_marker(exe: &Path) -> PathBuf {
    let stem = exe
        .file_stem()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    exe.with_file_name(format!("{stem}.built"))
}

/// The exe at the launch path, seen every `POLL`.
#[cfg_attr(not(windows), allow(dead_code))]
struct ExeWatch {
    exe: PathBuf,
    /// `built_marker`.
    built: PathBuf,
    /// The running build, as it was at launch.
    running: Option<Stamp>,
    /// The previous poll's sight: ready needs two in a row alike.
    seen: Option<Stamp>,
    /// The bundler marker's verdict for a stamp (the exe is read once).
    bundling: Option<(Stamp, bool)>,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl ExeWatch {
    fn new(exe: PathBuf) -> ExeWatch {
        let running = Stamp::of(&exe);
        ExeWatch {
            built: built_marker(&exe),
            exe,
            running,
            seen: None,
            bundling: None,
        }
    }

    /// The new build, once a complete one sits at the launch path. Missing
    /// (set aside for a build), older (a build put back after a failure) or
    /// still carrying a bundler marker: not ready. Without the rebuild's
    /// word that it is done (`built_marker` newer than it), changed since
    /// the last poll or younger than `QUIET`: not ready either.
    fn poll(&mut self, now: SystemTime) -> Option<(UpdateStatus, Found)> {
        let current = Stamp::of(&self.exe);
        let steady = current.is_some() && self.seen == current;
        self.seen = current;
        let (current, running) = (current?, self.running?);
        if current == running || current.modified <= running.modified {
            return None;
        }
        let finished = Stamp::of(&self.built).is_some_and(|m| m.modified >= current.modified);
        if !finished {
            let young = now.duration_since(current.modified).unwrap_or_default() < QUIET;
            if !steady || young {
                return None;
            }
        }
        let bundling = match self.bundling {
            Some((stamp, verdict)) if stamp == current => verdict,
            _ => {
                // Unreadable counts as unfinished.
                let verdict = std::fs::read(&self.exe).map_or(true, |b| bundling_marker(&b));
                self.bundling = Some((current, verdict));
                verdict
            }
        };
        if bundling {
            return None;
        }
        let status = UpdateStatus {
            ready: true,
            built_at: Some(utc_stamp(current.modified)),
            ..UpdateStatus::default()
        };
        Some((status, Found::Exe(current)))
    }
}

/// True while tauri's bundler has the exe patched for an installer (any
/// marker but `UNK`). An exe without the marker is not being bundled.
fn bundling_marker(bytes: &[u8]) -> bool {
    let n = BUNDLE_MARKER.len();
    bytes
        .windows(n + 3)
        .any(|w| &w[..n] == BUNDLE_MARKER && &w[n..] != b"UNK")
}

fn utc_stamp(t: SystemTime) -> String {
    chrono::DateTime::<chrono::Utc>::from(t)
        .format("%Y-%m-%dT%H:%M:%SZ")
        .to_string()
}

/// The PowerShell the helper runs. Waits for this Arkadia to end (5 min at
/// most, else leaves it alone): the pid only while it still names a process
/// of this exe's name, a pid handed on meanwhile is not waited for. Then
/// waits for a complete exe at the launch path, as `ExeWatch` does (the
/// rebuild's `built_marker` newer than it, or unchanged for 5 s and older
/// than `QUIET`: a build started meanwhile sets it aside, then the bundler
/// rewrites it in place), and starts it. After 15 min without one, the last build the rebuild set
/// aside (`old\arkadia-*.exe`) comes back rather than nothing.
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_helper_script(pid: u32, exe: &Path) -> String {
    let quote = |s: String| format!("'{}'", s.replace('\'', "''"));
    let dir = exe.parent().unwrap_or(exe);
    let name = exe
        .file_stem()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    format!(
        "$ErrorActionPreference = 'SilentlyContinue'\n\
         $exe = {exe}\n\
         $built = {built}\n\
         $dir = {dir}\n\
         $old = Get-Process -Id {pid} | Where-Object {{ $_.ProcessName -eq {name} }}\n\
         if ($old) {{ $old | Wait-Process -Timeout 300; if (-not $old.HasExited) {{ exit 1 }} }}\n\
         function Complete {{\n\
         \x20 $a = Get-Item -LiteralPath $exe; if (-not $a) {{ return $false }}\n\
         \x20 $m = Get-Item -LiteralPath $built; if ($m -and $m.LastWriteTimeUtc -ge $a.LastWriteTimeUtc) {{ return $true }}\n\
         \x20 Start-Sleep -Seconds 5\n\
         \x20 $b = Get-Item -LiteralPath $exe; if (-not $b) {{ return $false }}\n\
         \x20 $age = ((Get-Date).ToUniversalTime() - $b.LastWriteTimeUtc).TotalSeconds\n\
         \x20 return ($a.Length -eq $b.Length -and $a.LastWriteTimeUtc -eq $b.LastWriteTimeUtc -and $age -ge {quiet})\n\
         }}\n\
         $until = (Get-Date).AddMinutes(15)\n\
         while ((Get-Date) -lt $until) {{\n\
         \x20 if (Complete) {{ try {{ Start-Process -FilePath $exe -WorkingDirectory $dir -ErrorAction Stop; exit 0 }} catch {{}} }}\n\
         \x20 Start-Sleep -Seconds 5\n\
         }}\n\
         $last = Get-ChildItem -LiteralPath (Join-Path $dir 'old') -Filter 'arkadia-*.exe' | Sort-Object Name | Select-Object -Last 1\n\
         if ($last) {{ Start-Process -FilePath $last.FullName -WorkingDirectory $dir }}\n",
        exe = quote(exe.display().to_string()),
        built = quote(built_marker(exe).display().to_string()),
        dir = quote(dir.display().to_string()),
        name = quote(name),
        quiet = QUIET.as_secs(),
    )
}

/// `-EncodedCommand` takes base64 of UTF-16LE: no quoting through the
/// command line.
#[cfg_attr(not(windows), allow(dead_code))]
fn encode_powershell(script: &str) -> String {
    use base64::Engine;
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

// ------------------------------------------------------------------ macOS

/// `~/Library/Application Support/Arkadia/updates`, where the builder stages.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn updates_dir() -> Option<PathBuf> {
    Some(dirs::data_local_dir()?.join("Arkadia").join("updates"))
}

/// The `.app` folder holding `exe`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn bundle_of(exe: &Path) -> Option<PathBuf> {
    exe.ancestors()
        .find(|p| p.extension().is_some_and(|e| e == "app"))
        .map(Path::to_path_buf)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadyJson {
    commit: String,
    version: Option<String>,
    identifier: String,
    built_at: Option<String>,
}

fn read_json(path: &Path) -> Option<ReadyJson> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct BundleWatch {
    updates: PathBuf,
    identifier: String,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl BundleWatch {
    fn poll(&self) -> Option<(UpdateStatus, Found)> {
        read_ready(&self.updates, &self.identifier)
    }
}

/// The version staged in `updates/ready/`: this app's identifier, a bundle,
/// and not the commit the helper last installed (`current.json`; a commit
/// built twice is not offered twice).
fn read_ready(updates: &Path, identifier: &str) -> Option<(UpdateStatus, Found)> {
    let ready = updates.join("ready");
    let json = read_json(&ready.join("ready.json"))?;
    if json.identifier != identifier || json.commit.is_empty() {
        return None;
    }
    if !ready
        .join(APP_NAME)
        .join("Contents")
        .join("Info.plist")
        .is_file()
    {
        return None;
    }
    let installed = read_json(&updates.join("current.json")).map(|j| j.commit);
    if installed.as_deref() == Some(json.commit.as_str()) {
        return None;
    }
    let status = UpdateStatus {
        ready: true,
        commit: Some(json.commit.clone()),
        version: json.version,
        built_at: json.built_at,
        deferred: false,
    };
    Some((status, Found::Bundle(json.commit)))
}

/// Takes the staged version for this update: `ready/` renamed to `claimed`,
/// so a build finishing meanwhile stages beside it instead of under it.
/// The commit must still be the one offered, else it goes back.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn claim(updates: &Path, claimed: &Path, commit: &str) -> Result<(), String> {
    std::fs::rename(updates.join("ready"), claimed)
        .map_err(|e| format!("la nouvelle version a disparu : {e}"))?;
    let taken = read_json(&claimed.join("ready.json")).map(|j| j.commit);
    if taken.as_deref() != Some(commit) {
        give_back(updates, claimed);
        return Err("une autre version est arrivée entre-temps".into());
    }
    Ok(())
}

/// A helper's claim: `.applying-<pid>-<unix seconds>` (`reclaim_stale`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn claimed_name(pid: u32, now: u64) -> String {
    format!(".applying-{pid}-{now}")
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// A helper swaps within seconds once Arkadia ended, or gives up after 5
/// min: a claim older than this was left by a helper killed meanwhile.
const STALE_CLAIM_SECS: u64 = 600;

/// At launch, the claims of killed helpers go back to `ready/` (or away, a
/// newer version being there), so the button offers that version again. A
/// claim named before the time was in it is stale whatever its age.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn reclaim_stale(updates: &Path, now: u64) {
    let Ok(entries) = std::fs::read_dir(updates) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(rest) = name.strip_prefix(".applying-") else {
            continue;
        };
        let at = rest
            .split_once('-')
            .and_then(|(_, t)| t.parse::<u64>().ok());
        if at.is_none_or(|t| t + STALE_CLAIM_SECS < now) {
            crate::popup::log_line(&format!("[update] stale claim {name} given back"));
            give_back(updates, &entry.path());
        }
    }
}

/// A claimed version back to `ready/`, unless a newer one is there.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn give_back(updates: &Path, claimed: &Path) {
    let ready = updates.join("ready");
    if ready.exists() || std::fs::rename(claimed, &ready).is_err() {
        let _ = std::fs::remove_dir_all(claimed);
    }
}

/// The helper's script, run by `/bin/sh` with `pid claimed app updates
/// reopen`: waits for Arkadia to end (5 min at most, then gives the version
/// back and leaves), swaps the bundles with `mv` only (the old one kept as
/// `updates/previous/`), records the installed commit, and with `reopen` 1
/// opens the app, the new one or, if the swap failed, the old one. Deaf to
/// the TERM and HUP a shutdown sends: Arkadia quitting for one starts it.
const MAC_HELPER: &str = r#"set -u
trap '' TERM HUP
pid=$1 claimed=$2 app=$3 updates=$4 reopen=$5
say() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
give_back() {
  if [ -e "$updates/ready" ]; then rm -rf "$claimed"; else mv "$claimed" "$updates/ready"; fi
}
n=0
while kill -0 "$pid" 2> /dev/null; do
  n=$((n + 1))
  if [ "$n" -ge 1500 ]; then say "Arkadia ($pid) still running: update dropped"; give_back; exit 1; fi
  sleep 0.2
done
out="$updates/.outgoing.$$"
rm -rf "$out" && mkdir -p "$out"
if [ -d "$claimed/Arkadia.app" ] && mv "$app" "$out/Arkadia.app"; then
  if mv "$claimed/Arkadia.app" "$app"; then
    rm -rf "$updates/previous"
    mv "$out" "$updates/previous" || rm -rf "$out"
    cp "$claimed/ready.json" "$updates/.current.$$" && mv "$updates/.current.$$" "$updates/current.json"
    rm -rf "$claimed"
    say "installed $app"
  else
    mv "$out/Arkadia.app" "$app"
    rm -rf "$out"
    say "could not move the new version in: previous app kept"
    give_back
  fi
else
  rm -rf "$out"
  say "could not move $app aside: update dropped"
  give_back
fi
lsregister -f "$app"
if [ "$reopen" = 1 ]; then open "$app"; fi
"#;

/// `/bin/sh` running `MAC_HELPER` on these paths, with `path` as its PATH.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn mac_helper_command(
    pid: u32,
    claimed: &Path,
    app: &Path,
    updates: &Path,
    reopen: bool,
    path: &str,
) -> Command {
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(MAC_HELPER)
        .arg("arkadia-update")
        .arg(pid.to_string())
        .arg(claimed)
        .arg(app)
        .arg(updates)
        .arg(if reopen { "1" } else { "0" })
        .env("PATH", path);
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const ID: &str = "com.trinitx.arkadia";

    fn set_age(path: &Path, age: Duration) {
        let f = fs::OpenOptions::new().write(true).open(path).unwrap();
        f.set_modified(SystemTime::now() - age).unwrap();
    }

    fn later() -> SystemTime {
        SystemTime::now() + QUIET + Duration::from_secs(1)
    }

    /// Running build written, then the watch started (as at launch).
    fn launched() -> (tempfile::TempDir, PathBuf, ExeWatch) {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("arkadia.exe");
        fs::write(&exe, b"build 1 __TAURI_BUNDLE_TYPE_VAR_UNK").unwrap();
        set_age(&exe, Duration::from_secs(3600));
        let watch = ExeWatch::new(exe.clone());
        (dir, exe, watch)
    }

    #[test]
    fn the_running_build_is_never_offered() {
        let (_dir, _exe, mut watch) = launched();
        assert!(watch.poll(later()).is_none());
        assert!(watch.poll(later()).is_none());
    }

    #[test]
    fn a_new_build_is_ready_once_it_stopped_changing() {
        let (_dir, exe, mut watch) = launched();
        fs::write(&exe, b"build 2, longer __TAURI_BUNDLE_TYPE_VAR_UNK").unwrap();
        // Just written: young, and seen once.
        assert!(watch.poll(SystemTime::now()).is_none());
        // Seen twice alike but still young.
        assert!(watch.poll(SystemTime::now()).is_none());
        let (status, found) = watch.poll(later()).expect("ready");
        assert!(status.ready);
        assert!(status.built_at.is_some_and(|t| t.ends_with('Z')));
        assert_eq!(found, Found::Exe(Stamp::of(&exe).unwrap()));
    }

    #[test]
    fn a_build_the_rebuild_called_done_is_ready_at_once() {
        let (_dir, exe, mut watch) = launched();
        fs::write(&exe, b"build 2 __TAURI_BUNDLE_TYPE_VAR_UNK").unwrap();
        fs::write(built_marker(&exe), b"").unwrap();
        // Seen once, just written: ready all the same.
        assert!(watch.poll(SystemTime::now()).is_some());
    }

    #[test]
    fn a_marker_older_than_the_exe_or_mid_bundling_does_not_count() {
        let (_dir, exe, mut watch) = launched();
        let marker = built_marker(&exe);
        fs::write(&marker, b"").unwrap();
        set_age(&marker, Duration::from_secs(600));
        fs::write(&exe, b"build 2 __TAURI_BUNDLE_TYPE_VAR_UNK").unwrap();
        // The last build's marker: the usual wait.
        assert!(watch.poll(SystemTime::now()).is_none());
        assert!(watch.poll(SystemTime::now()).is_none());
        // Newer, but the exe still patched for an installer.
        fs::write(&exe, b"build 2 __TAURI_BUNDLE_TYPE_VAR_MSI").unwrap();
        set_age(&exe, Duration::from_secs(2));
        fs::write(&marker, b"").unwrap();
        assert!(watch.poll(SystemTime::now()).is_none());
    }

    #[test]
    fn a_deferred_version_stays_deferred_until_another_comes() {
        let status = UpdateStatus {
            ready: true,
            ..UpdateStatus::default()
        };
        let bundle = |c: &str| (status.clone(), Found::Bundle(c.into()));
        let deferred = (
            UpdateStatus {
                deferred: true,
                ..status.clone()
            },
            Found::Bundle("a".into()),
        );
        let same = carry_deferred(Some(&deferred), Some(bundle("a"))).unwrap();
        assert!(same.0.deferred);
        let other = carry_deferred(Some(&deferred), Some(bundle("b"))).unwrap();
        assert!(!other.0.deferred);
        assert!(carry_deferred(Some(&deferred), None).is_none());
        let fresh = carry_deferred(None, Some(bundle("a"))).unwrap();
        assert!(!fresh.0.deferred);
    }

    #[test]
    fn a_build_still_being_written_waits() {
        let (_dir, exe, mut watch) = launched();
        fs::write(&exe, b"build 2 __TAURI_BUNDLE_TYPE_VAR_UNK").unwrap();
        assert!(watch.poll(later()).is_none());
        // Rewritten between two polls (the bundler's patch): seen once again.
        // Dates set apart: two writes within one clock tick share a date.
        fs::write(&exe, b"build 2 __TAURI_BUNDLE_TYPE_VAR_MSI").unwrap();
        set_age(&exe, Duration::from_secs(3));
        assert!(watch.poll(later()).is_none());
        // Stable but patched for an installer.
        assert!(watch.poll(later()).is_none());
        fs::write(&exe, b"build 2 __TAURI_BUNDLE_TYPE_VAR_UNK").unwrap();
        set_age(&exe, Duration::from_secs(1));
        assert!(watch.poll(later()).is_none());
        assert!(watch.poll(later()).is_some());
    }

    #[test]
    fn a_missing_or_older_exe_is_not_ready() {
        let (_dir, exe, mut watch) = launched();
        // Set aside for a build.
        fs::remove_file(&exe).unwrap();
        assert!(watch.poll(later()).is_none());
        assert!(watch.poll(later()).is_none());
        // An older build put back (`copy` keeps its date).
        fs::write(&exe, b"build 0").unwrap();
        set_age(&exe, Duration::from_secs(7200));
        assert!(watch.poll(later()).is_none());
        assert!(watch.poll(later()).is_none());
    }

    #[test]
    fn the_bundler_marker_is_read_whole() {
        assert!(!bundling_marker(b"no marker at all"));
        assert!(!bundling_marker(b"..__TAURI_BUNDLE_TYPE_VAR_UNK.."));
        assert!(bundling_marker(b"..__TAURI_BUNDLE_TYPE_VAR_NSS.."));
        assert!(bundling_marker(
            b"__TAURI_BUNDLE_TYPE_VAR_UNK __TAURI_BUNDLE_TYPE_VAR_MSI"
        ));
    }

    #[test]
    fn the_windows_helper_waits_then_starts_the_launch_path() {
        let exe =
            Path::new(r"C:\Users\x\Desktop\Claude's Desktop\Arkadia\target\release\arkadia.exe");
        let script = windows_helper_script(4242, exe);
        assert!(script.contains("$old = Get-Process -Id 4242 | Where-Object"));
        // A Windows path has a parent and a stem only on Windows.
        #[cfg(windows)]
        assert!(script.contains("{ $_.ProcessName -eq 'arkadia' }"));
        assert!(script.contains("$old | Wait-Process -Timeout 300"));
        assert!(script.contains("-ge 90)"));
        assert!(script.contains("$m.LastWriteTimeUtc -ge $a.LastWriteTimeUtc) { return $true }"));
        assert!(script.contains(
            r"$exe = 'C:\Users\x\Desktop\Claude''s Desktop\Arkadia\target\release\arkadia.exe'"
        ));
        // A Windows path has a parent only on Windows.
        #[cfg(windows)]
        assert!(script
            .contains(r"$dir = 'C:\Users\x\Desktop\Claude''s Desktop\Arkadia\target\release'"));
        // Wait, then start: in this order.
        assert!(script.find("Wait-Process").unwrap() < script.find("Start-Process").unwrap());

        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encode_powershell(&script))
            .unwrap();
        let units: Vec<u16> = bytes
            .chunks(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(String::from_utf16(&units).unwrap(), script);
    }

    /// The helper's PowerShell, started as `start_helper` starts it, runs
    /// its script: a detached one never did (16/12/2026, Arkadia quit for
    /// the update and nothing reopened it).
    #[cfg(windows)]
    #[test]
    fn the_helper_s_powershell_runs_once_started() {
        // PowerShell runs elsewhere: a live cwd would keep the folder from going.
        let dir = tempfile::tempdir().unwrap();
        let mark = dir.path().join("ran.txt");
        let script = format!(
            "Set-Content -LiteralPath '{}' 'ran'",
            mark.display().to_string().replace('\'', "''")
        );
        crate::gate::spawn_clean_console(
            &powershell_exe(),
            &powershell_args(&script),
            &std::env::temp_dir(),
        )
        .unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(30);
        while !mark.exists() && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(200));
        }
        assert!(mark.exists(), "the helper's PowerShell never ran");
    }

    /// `updates/ready/` as the builder stages it.
    fn staged(updates: &Path, commit: &str, identifier: &str) {
        let ready = updates.join("ready");
        let contents = ready.join(APP_NAME).join("Contents");
        fs::create_dir_all(contents.join("MacOS")).unwrap();
        fs::write(contents.join("Info.plist"), "plist").unwrap();
        fs::write(contents.join("MacOS").join("arkadia"), commit).unwrap();
        let json = format!(
            r#"{{"commit":"{commit}","version":"0.1.0","identifier":"{identifier}","builtAt":"2026-12-15T18:00:00Z"}}"#
        );
        fs::write(ready.join("ready.json"), json).unwrap();
    }

    #[test]
    fn a_staged_bundle_is_ready() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_ready(dir.path(), ID).is_none());
        staged(dir.path(), "abc123", ID);
        let (status, found) = read_ready(dir.path(), ID).expect("ready");
        assert_eq!(
            status,
            UpdateStatus {
                ready: true,
                commit: Some("abc123".into()),
                version: Some("0.1.0".into()),
                built_at: Some("2026-12-15T18:00:00Z".into()),
                deferred: false,
            }
        );
        assert_eq!(found, Found::Bundle("abc123".into()));
    }

    #[test]
    fn a_foreign_incomplete_or_installed_bundle_is_not_offered() {
        let dir = tempfile::tempdir().unwrap();
        staged(dir.path(), "abc123", "com.trinitx.arkadia.mac");
        assert!(read_ready(dir.path(), ID).is_none());

        let dir = tempfile::tempdir().unwrap();
        staged(dir.path(), "abc123", ID);
        fs::remove_dir_all(dir.path().join("ready").join(APP_NAME)).unwrap();
        assert!(read_ready(dir.path(), ID).is_none());

        let dir = tempfile::tempdir().unwrap();
        staged(dir.path(), "abc123", ID);
        fs::write(dir.path().join("ready").join("ready.json"), "{ cut").unwrap();
        assert!(read_ready(dir.path(), ID).is_none());

        let dir = tempfile::tempdir().unwrap();
        staged(dir.path(), "abc123", ID);
        fs::copy(
            dir.path().join("ready").join("ready.json"),
            dir.path().join("current.json"),
        )
        .unwrap();
        assert!(read_ready(dir.path(), ID).is_none());
    }

    #[test]
    fn a_claim_takes_ready_and_gives_back_a_swapped_one() {
        let dir = tempfile::tempdir().unwrap();
        let claimed = dir.path().join(".applying-1");
        staged(dir.path(), "abc123", ID);
        claim(dir.path(), &claimed, "abc123").unwrap();
        assert!(!dir.path().join("ready").exists());
        assert!(claimed.join(APP_NAME).is_dir());

        // A newer build staged between the offer and the click: it stays.
        let dir = tempfile::tempdir().unwrap();
        staged(dir.path(), "def456", ID);
        assert!(claim(dir.path(), &claimed_in(dir.path()), "abc123").is_err());
        assert!(
            read_ready(dir.path(), ID).is_some_and(|(s, _)| s.commit.as_deref() == Some("def456"))
        );

        // Nothing staged any more.
        let dir = tempfile::tempdir().unwrap();
        assert!(claim(dir.path(), &claimed_in(dir.path()), "abc123").is_err());
    }

    fn claimed_in(updates: &Path) -> PathBuf {
        updates.join(".applying-1")
    }

    #[test]
    fn a_killed_helper_s_claim_goes_back_at_launch() {
        let dir = tempfile::tempdir().unwrap();
        let updates = dir.path();
        staged(updates, "abc123", ID);
        let old = updates.join(claimed_name(9, 1_000));
        claim(updates, &old, "abc123").unwrap();
        // A fresh claim (a helper at work) stays.
        let fresh = updates.join(claimed_name(8, 5_000));
        fs::create_dir_all(&fresh).unwrap();
        reclaim_stale(updates, 5_010);
        assert!(!old.exists());
        assert!(fresh.exists());
        assert!(read_ready(updates, ID).is_some());
        // The old name, without its time: stale.
        let unnamed = updates.join(".applying-7");
        fs::rename(updates.join("ready"), &unnamed).unwrap();
        reclaim_stale(updates, 5_010);
        assert!(read_ready(updates, ID).is_some());
    }

    #[test]
    fn the_mac_helper_gets_its_paths_as_arguments() {
        let cmd = mac_helper_command(
            77,
            Path::new("/u/.applying-77"),
            Path::new("/Applications/Arkadia.app"),
            Path::new("/u"),
            false,
            "/usr/bin:/bin",
        );
        assert_eq!(cmd.get_program(), "/bin/sh");
        let args: Vec<_> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args[0], "-c");
        assert_eq!(args[1], MAC_HELPER);
        assert_eq!(
            &args[2..],
            [
                "arkadia-update",
                "77",
                "/u/.applying-77",
                "/Applications/Arkadia.app",
                "/u",
                "0"
            ]
        );
        let path = cmd
            .get_envs()
            .find(|(k, _)| *k == "PATH")
            .and_then(|(_, v)| v);
        assert_eq!(path.unwrap(), "/usr/bin:/bin");
    }

    #[test]
    fn the_bundle_is_found_above_the_exe() {
        assert_eq!(
            bundle_of(Path::new(
                "/Applications/Arkadia.app/Contents/MacOS/arkadia"
            )),
            Some(PathBuf::from("/Applications/Arkadia.app"))
        );
        assert_eq!(bundle_of(Path::new("/Users/x/target/debug/arkadia")), None);
    }

    /// The real script on a fake install: a fake Arkadia (`sleep`), fake
    /// `open` and `lsregister` that log their arguments.
    #[cfg(target_os = "macos")]
    mod mac_run {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        struct Setup {
            _dir: tempfile::TempDir,
            updates: PathBuf,
            app: PathBuf,
            calls: PathBuf,
            path: String,
        }

        fn setup() -> Setup {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().to_path_buf();
            let updates = root.join("updates");
            let app = root.join("Applications").join(APP_NAME);
            fs::create_dir_all(app.join("Contents").join("MacOS")).unwrap();
            fs::write(app.join("Contents").join("MacOS").join("arkadia"), "old").unwrap();
            let bin = root.join("bin");
            fs::create_dir_all(&bin).unwrap();
            let calls = root.join("calls.log");
            for tool in ["open", "lsregister"] {
                let p = bin.join(tool);
                fs::write(
                    &p,
                    format!("#!/bin/sh\necho \"{tool} $*\" >> '{}'\n", calls.display()),
                )
                .unwrap();
                fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            }
            let path = format!("{}:/usr/bin:/bin", bin.display());
            Setup {
                _dir: dir,
                updates,
                app,
                calls,
                path,
            }
        }

        fn run(s: &Setup, claimed: &Path, reopen: bool) -> std::process::ExitStatus {
            // The old Arkadia: alive for a moment after the helper starts,
            // reaped at once (a zombie still answers `kill -0`).
            let mut arkadia = Command::new("sleep").arg("1").spawn().unwrap();
            let pid = arkadia.id();
            let reaper = std::thread::spawn(move || arkadia.wait());
            let status = mac_helper_command(pid, claimed, &s.app, &s.updates, reopen, &s.path)
                .status()
                .unwrap();
            reaper.join().unwrap().unwrap();
            status
        }

        fn binary(app: &Path) -> String {
            fs::read_to_string(app.join("Contents").join("MacOS").join("arkadia")).unwrap()
        }

        #[test]
        fn the_new_bundle_replaces_the_old_one_after_it_quit() {
            let s = setup();
            staged(&s.updates, "abc123", ID);
            let claimed = s.updates.join(".applying-1");
            claim(&s.updates, &claimed, "abc123").unwrap();
            assert!(run(&s, &claimed, true).success());
            assert_eq!(binary(&s.app), "abc123");
            assert_eq!(binary(&s.updates.join("previous").join(APP_NAME)), "old");
            assert!(!claimed.exists());
            assert!(read_ready(&s.updates, ID).is_none());
            let current = read_json(&s.updates.join("current.json")).unwrap();
            assert_eq!(current.commit, "abc123");
            let calls = fs::read_to_string(&s.calls).unwrap();
            let app = s.app.display();
            assert_eq!(calls, format!("lsregister -f {app}\nopen {app}\n"));
            // The same commit staged again is not offered again.
            staged(&s.updates, "abc123", ID);
            assert!(read_ready(&s.updates, ID).is_none());
        }

        #[test]
        fn a_missing_new_bundle_keeps_and_reopens_the_old_app() {
            let s = setup();
            staged(&s.updates, "abc123", ID);
            let claimed = s.updates.join(".applying-1");
            claim(&s.updates, &claimed, "abc123").unwrap();
            fs::remove_dir_all(claimed.join(APP_NAME)).unwrap();
            assert!(run(&s, &claimed, true).success());
            assert_eq!(binary(&s.app), "old");
            assert!(!s.updates.join("current.json").exists());
            // Given back (whatever it holds, the watch checks it again).
            assert!(s.updates.join("ready").join("ready.json").is_file());
            let calls = fs::read_to_string(&s.calls).unwrap();
            assert!(calls.ends_with(&format!("open {}\n", s.app.display())));
        }

        #[test]
        fn at_a_quit_for_the_next_opening_it_swaps_and_opens_nothing() {
            let s = setup();
            staged(&s.updates, "abc123", ID);
            let claimed = s.updates.join(".applying-1");
            claim(&s.updates, &claimed, "abc123").unwrap();
            assert!(run(&s, &claimed, false).success());
            assert_eq!(binary(&s.app), "abc123");
            let calls = fs::read_to_string(&s.calls).unwrap();
            assert_eq!(calls, format!("lsregister -f {}\n", s.app.display()));
        }
    }
}
