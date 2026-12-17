//! The gate: a tiny always-on companion of Arkadia for the phone. `tailscale
//! serve` routes `/gate/*` to it (prefix stripped): it says whether Arkadia
//! runs and starts it on request, which Arkadia cannot do while closed.
//!
//! Same executable as Arkadia, run with `--gate` (no window, no Tauri) from a
//! copy in `%LOCALAPPDATA%/Arkadia/gate`: an exe running from `target/` would
//! block every rebuild. Arkadia refreshes that copy, starts it, and registers
//! it to start with Windows (`install`, release builds only). The gate is
//! pc1's alone: on the Mac, `install` stops and removes the one an earlier
//! build left there.

use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};

use crate::popup::log_line;
use crate::remote::access::{decide, Access, RequestInfo};
use crate::remote::peer::is_tailscale_daemon;

/// Loopback port of the gate (`tailscale serve --set-path=/gate` points here).
pub const GATE_PORT: u16 = if cfg!(debug_assertions) { 47611 } else { 47610 };
const GATE_ARG: &str = "--gate";
const GATE_EXE: &str = "arkadia-gate.exe";
/// Windows' per-user autostart list.
#[cfg(not(target_os = "macos"))]
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(not(target_os = "macos"))]
const RUN_VALUE: &str = "ArkadiaGate";

fn gate_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Arkadia")
        .join("gate")
}

/// Where Arkadia records its own exe, for the gate to start it.
fn arkadia_path_file() -> PathBuf {
    gate_dir().join("arkadia-path.txt")
}

pub fn is_gate_mode() -> bool {
    std::env::args().any(|a| a == GATE_ARG)
}

/// True when Arkadia's phone server answers (so Arkadia runs). The daily
/// Arkadia always serves it, Arkadia Lab never does: from the Lab, it says
/// whether the daily one is open.
pub(crate) fn arkadia_running() -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], crate::remote::PORT));
    TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
}

/// Gate mode entry point, from `main`.
pub fn run() {
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => return log_line(&format!("[gate] no runtime: {e}")),
    };
    runtime.block_on(serve());
}

async fn serve() {
    // A second gate (Windows start + Arkadia start) finds the port taken.
    let listener = match tokio::net::TcpListener::bind(("127.0.0.1", GATE_PORT)).await {
        Ok(l) => l,
        Err(_) => return,
    };
    crate::remote::keep_to_self(&listener);
    log_line(&format!("[gate] listening on 127.0.0.1:{GATE_PORT}"));
    let access = Arc::new(Access::default());
    access.spawn_refresh();
    let router = Router::new()
        .route("/status", get(status_route))
        .route("/open", post(open_route))
        .with_state(access);
    let service = router.into_make_service_with_connect_info::<SocketAddr>();
    if let Err(e) = axum::serve(listener, service).await {
        log_line(&format!("[gate] stopped: {e}"));
    }
}

fn allowed(access: &Access, peer: SocketAddr, headers: &HeaderMap, check_origin: bool) -> bool {
    let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let forwarded_for = get("x-forwarded-for");
    let req = RequestInfo {
        host: get("host"),
        origin: get("origin"),
        forwarded_for,
        via_tailscale: forwarded_for.is_some() && is_tailscale_daemon(peer, GATE_PORT),
        check_origin,
    };
    decide(&req, &access.tailnet(), cfg!(debug_assertions), GATE_PORT)
        .inspect_err(|why| log_line(&format!("[gate] refused {forwarded_for:?}: {why}")))
        .is_ok()
}

async fn status_route(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    State(access): State<Arc<Access>>,
) -> Response {
    if !allowed(&access, peer, &headers, false) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let running = tokio::task::spawn_blocking(arkadia_running)
        .await
        .unwrap_or(false);
    Json(serde_json::json!({ "arkadia": running })).into_response()
}

async fn open_route(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    State(access): State<Arc<Access>>,
) -> Response {
    if !allowed(&access, peer, &headers, true) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let started = tokio::task::spawn_blocking(start_arkadia)
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
    match started {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => {
            log_line(&format!("[gate] cannot start Arkadia: {e}"));
            (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response()
        }
    }
}

fn start_arkadia() -> Result<(), String> {
    if arkadia_running() {
        return Ok(());
    }
    let exe = std::fs::read_to_string(arkadia_path_file()).map_err(|e| e.to_string())?;
    let exe = PathBuf::from(exe.trim());
    spawn_clean(&exe, "", exe.parent().unwrap_or(&gate_dir()))?;
    log_line("[gate] started Arkadia for the phone");
    Ok(())
}

/// Arkadia side: refreshes the gate copy, starts it and registers it with
/// Windows. Release builds only (a `tauri dev` copy must not replace it).
pub fn install() {
    if cfg!(debug_assertions) {
        return;
    }
    #[cfg(not(target_os = "macos"))]
    if let Err(e) = try_install() {
        log_line(&format!("[gate] install failed: {e}"));
    }
    #[cfg(target_os = "macos")]
    if let Err(e) = remove_left_gate() {
        log_line(&format!("[gate] old gate not removed: {e}"));
    }
}

/// The phone reaches pc1 only (CLAUDE.md, phone server pc1-only): an earlier
/// Mac build installed and started a gate all the same. Stops that one, by
/// its exact path, never another program's process, then removes its folder.
#[cfg(target_os = "macos")]
fn remove_left_gate() -> Result<(), String> {
    let dir = gate_dir();
    if !dir.exists() {
        return Ok(());
    }
    let exe = dir.join(GATE_EXE);
    let ps = std::process::Command::new("/bin/ps")
        .args(["-axo", "pid=,comm="])
        .output()
        .map_err(|e| format!("ps: {e}"))?;
    for pid in gate_pids(&String::from_utf8_lossy(&ps.stdout), &exe.to_string_lossy()) {
        let _ = std::process::Command::new("/bin/kill")
            .arg(pid.to_string())
            .status();
        log_line(&format!("[gate] stopped the Mac's gate (pid {pid})"));
    }
    std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    log_line("[gate] removed the Mac's gate");
    Ok(())
}

/// The pids `ps -axo pid=,comm=` lists for `exe`: on the Mac, `comm` is the
/// executable's full path, spaces included.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn gate_pids(ps: &str, exe: &str) -> Vec<u32> {
    ps.lines()
        .filter_map(|line| {
            let (pid, comm) = line.trim().split_once(' ')?;
            (comm.trim() == exe).then(|| pid.parse().ok())?
        })
        .collect()
}

#[cfg(not(target_os = "macos"))]
fn try_install() -> Result<(), String> {
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = gate_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(arkadia_path_file(), me.to_string_lossy().as_bytes())
        .map_err(|e| e.to_string())?;

    let gate = dir.join(GATE_EXE);
    if digest(&gate) != digest(&me) {
        // An older gate holds its exe open: stop it before replacing it.
        hidden("taskkill", &["/IM", GATE_EXE, "/F"]);
        std::thread::sleep(Duration::from_millis(500));
        std::fs::copy(&me, &gate).map_err(|e| format!("copy: {e}"))?;
        log_line("[gate] installed a new gate");
    }

    let gate_cmd = format!("\"{}\" {GATE_ARG}", gate.display());
    hidden(
        "reg",
        &[
            "add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", &gate_cmd, "/f",
        ],
    );

    let up = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], GATE_PORT)),
        Duration::from_millis(300),
    )
    .is_ok();
    if !up {
        spawn_clean(&gate, GATE_ARG, &dir).map_err(|e| format!("start: {e}"))?;
    }
    Ok(())
}

/// Starts a program that outlives us (the gate, or Arkadia from the gate)
/// detached and without inheriting any handle: a child started the usual way
/// gets our inheritable handles, sockets included, and keeps them open.
#[cfg(windows)]
pub(crate) fn spawn_clean(exe: &Path, args: &str, cwd: &Path) -> Result<(), String> {
    spawn_clean_with(
        exe,
        args,
        cwd,
        windows::Win32::System::Threading::DETACHED_PROCESS,
    )
}

/// `spawn_clean` for a console program (PowerShell): detached, it gets no
/// console and never runs its script (measured 16/12/2026), so it gets a
/// hidden console of its own instead.
#[cfg(windows)]
pub(crate) fn spawn_clean_console(exe: &Path, args: &str, cwd: &Path) -> Result<(), String> {
    spawn_clean_with(
        exe,
        args,
        cwd,
        windows::Win32::System::Threading::CREATE_NO_WINDOW,
    )
}

#[cfg(windows)]
fn spawn_clean_with(
    exe: &Path,
    args: &str,
    cwd: &Path,
    console: windows::Win32::System::Threading::PROCESS_CREATION_FLAGS,
) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        CreateProcessW, CREATE_NEW_PROCESS_GROUP, PROCESS_INFORMATION, STARTUPINFOW,
    };
    let wide = |s: &std::ffi::OsStr| s.encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let app = wide(exe.as_os_str());
    let dir = wide(cwd.as_os_str());
    let mut cmdline = wide(format!("\"{}\" {args}", exe.display()).as_ref());
    let startup = STARTUPINFOW {
        cb: std::mem::size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut info = PROCESS_INFORMATION::default();
    // SAFETY: every buffer is NUL-terminated and outlives the call; the two
    // returned handles are closed right after.
    unsafe {
        CreateProcessW(
            PCWSTR(app.as_ptr()),
            Some(PWSTR(cmdline.as_mut_ptr())),
            None,
            None,
            false,
            console | CREATE_NEW_PROCESS_GROUP,
            None,
            PCWSTR(dir.as_ptr()),
            &startup,
            &mut info,
        )
        .map_err(|e| e.to_string())?;
        let _ = CloseHandle(info.hProcess);
        let _ = CloseHandle(info.hThread);
    }
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn spawn_clean(exe: &Path, args: &str, cwd: &Path) -> Result<(), String> {
    std::process::Command::new(exe)
        .args(args.split_whitespace())
        .current_dir(cwd)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "macos"))]
fn digest(path: &std::path::Path) -> Option<Vec<u8>> {
    use sha2::{Digest, Sha256};
    let bytes = std::fs::read(path).ok()?;
    Some(Sha256::digest(&bytes).to_vec())
}

/// Runs a system tool without flashing a console; its outcome is not needed.
#[cfg(not(target_os = "macos"))]
fn hidden(program: &str, args: &[&str]) {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: never flash a console over the app.
        cmd.creation_flags(0x0800_0000);
    }
    let _ = cmd.output();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only the gate's own copy is stopped on the Mac: Arkadia itself, or
    /// another program named like it elsewhere, stays.
    #[test]
    fn the_mac_stops_only_its_gate() {
        let exe = "/Users/me/Library/Application Support/Arkadia/gate/arkadia-gate.exe";
        let ps = format!(
            "    1 /sbin/launchd\n25240 {exe}\n56685 /Applications/Arkadia.app/Contents/MacOS/arkadia\n  812 /tmp/arkadia-gate.exe\n  913 {exe}.old\n"
        );
        assert_eq!(gate_pids(&ps, exe), [25240]);
        assert!(gate_pids("", exe).is_empty());
        assert!(gate_pids("abc /x\n", exe).is_empty());
    }
}
