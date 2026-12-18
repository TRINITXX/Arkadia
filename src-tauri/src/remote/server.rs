//! HTTP side: serves the phone and client pages from the app's embedded
//! frontend and runs one WebSocket session per connected phone or client.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State as AxState};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, watch};

use super::access::{self, decide, wake_relay, Access, RequestInfo, Role};
use super::client::{self, Cut, Relay, Seat};
use super::mac;
use super::mac_presence::HEARTBEAT;
use super::pc1_presence;
use super::peer::is_tailscale_daemon;
use super::peer_link;
use super::phone::{save_push_token, FOLLOW};
use super::touch::Seen;
use super::upload;
use super::{RemoteHub, PORT};
use crate::conversation::{
    evict_phone_cache, image_bytes, read_conversation_delta_for_phone, ConvCacheMap,
};
use crate::media::{read_video, MediaError};
use crate::popup::log_line;
use crate::sessions::{self, SessionIndex};
use crate::terminal::{self, SessionMap};

/// Floor between two frames sent to a phone: a busy pane renders at ~60 Hz,
/// the phone only needs the latest picture.
const FRAME_GAP: Duration = Duration::from_millis(33);
/// Keeps the socket alive through proxies and the phone's network.
const PING_EVERY: Duration = Duration::from_secs(25);
/// How long a replaced client session's writer may take to send its last
/// words (`Cut::replace`) before it is aborted.
const REPLACED_FLUSH: Duration = Duration::from_secs(2);
const BIND_RETRY: Duration = Duration::from_secs(3);
/// Bounds of one `Inputs` sequence: enough to clear a long prompt
/// (`promptClear`, 21 writes 20 ms apart), never a stall of the socket.
const MAX_INPUT_PARTS: usize = 64;
const MAX_INPUT_GAP_MS: u64 = 200;
/// The answer to a client message from a device that is not one.
const CLIENT_ONLY: &str = "client devices only";
/// Refusal of an action only the Mac's own Arkadia asks (`may_act`).
const PEER_ONLY: &str = "the other machine's Arkadia only";

#[derive(Clone)]
struct Ctx {
    app: AppHandle,
    hub: Arc<RemoteHub>,
    access: Arc<Access>,
}

impl Ctx {
    /// Lets the request through, with the device's Tailscale IP when it came
    /// through Tailscale, or logs why not.
    fn check(
        &self,
        peer: SocketAddr,
        headers: &HeaderMap,
        websocket: bool,
    ) -> Result<Option<IpAddr>, &'static str> {
        let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
        let forwarded_for = get("x-forwarded-for");
        let req = RequestInfo {
            host: get("host"),
            origin: get("origin"),
            forwarded_for,
            // Only worth asking Windows when a device is claimed.
            via_tailscale: forwarded_for.is_some() && is_tailscale_daemon(peer, PORT),
            check_origin: websocket,
        };
        decide(&req, &self.access.tailnet(), cfg!(debug_assertions), PORT).inspect_err(|why| {
            log_line(&format!(
                "[remote] refused {} from {:?}: {why}",
                if websocket { "socket" } else { "request" },
                req.forwarded_for
            ))
        })
    }
}

pub async fn serve(app: AppHandle, hub: Arc<RemoteHub>, access: Arc<Access>) {
    super::presence::spawn();
    // The port may still be held for a moment (a previous Arkadia closing):
    // keep trying rather than leave the phone without a server.
    let mut warned = false;
    let listener = loop {
        match tokio::net::TcpListener::bind(("127.0.0.1", PORT)).await {
            Ok(l) => break l,
            Err(e) => {
                if !warned {
                    log_line(&format!(
                        "[remote] cannot listen on 127.0.0.1:{PORT} yet: {e}"
                    ));
                    warned = true;
                }
                tokio::time::sleep(BIND_RETRY).await;
            }
        }
    };
    super::keep_to_self(&listener);
    log_line(&format!("[remote] listening on 127.0.0.1:{PORT}"));
    let router = Router::new()
        .route("/ws", get(ws_route))
        .route("/image", get(image_route))
        .route("/thumb", get(thumb_route))
        .route("/video", get(video_route))
        .route("/upload", post(upload_route))
        .fallback(get(static_route))
        .with_state(Ctx { app, hub, access });
    let service = router.into_make_service_with_connect_info::<SocketAddr>();
    if let Err(e) = axum::serve(listener, service).await {
        log_line(&format!("[remote] server stopped: {e}"));
    }
}

/// Whether `path` stays inside the frontend. A debug build's asset resolver
/// reads `dist/` + path from the disk without filtering `..`: refused here,
/// along with a backslash and the escapes that would spell one of them.
fn inside_frontend(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    !path.contains('\\')
        && !path.split('/').any(|segment| segment == "..")
        && !["%2e", "%2f", "%5c", "%25"]
            .iter()
            .any(|e| lower.contains(e))
}

/// The phone page and its files, from the frontend bundled in the exe.
async fn static_route(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    uri: Uri,
    headers: HeaderMap,
    AxState(ctx): AxState<Ctx>,
) -> Response {
    if ctx.check(peer, &headers, false).is_err() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let path = match uri.path() {
        "/" => "mobile.html",
        p => p.trim_start_matches('/'),
    };
    if !inside_frontend(path) {
        return StatusCode::NOT_FOUND.into_response();
    }
    // Never the desktop page: it only works inside Tauri.
    let asset = servable(path)
        .then(|| ctx.app.asset_resolver().get(path.to_string()))
        .flatten();
    // A missing file comes back as the desktop index.html (Tauri's fallback).
    let asset = asset.filter(|a| is_page(path) || !a.mime_type.starts_with("text/html"));
    let Some(asset) = asset else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // Hashed bundle files never change; the page itself must always be fresh.
    let cache = if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    (
        [
            (header::CONTENT_TYPE, asset.mime_type),
            (header::CACHE_CONTROL, cache.to_string()),
        ],
        asset.bytes,
    )
        .into_response()
}

/// The pages served: the phone's and the client's (`client.html`, whose
/// socket only a client device may use: `may_send`).
fn is_page(path: &str) -> bool {
    path == "mobile.html" || path == "client.html"
}

/// Whether `path` is a file of the frontend this server hands out.
/// sw.js: the phone's offline cache of its page (see public/sw.js).
fn servable(path: &str) -> bool {
    is_page(path) || path == "sw.js" || path.starts_with("assets/") || path.starts_with("mobile/")
}

/// An image the modern view shows (pasted, screenshot, path in a message),
/// with the desktop's own checks (image types only, size cap).
async fn image_route(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(query): Query<ImageQuery>,
    headers: HeaderMap,
    AxState(ctx): AxState<Ctx>,
) -> Response {
    if ctx.check(peer, &headers, false).is_err() {
        return StatusCode::FORBIDDEN.into_response();
    }
    // Only the phone page's own fetches: another site open on the phone
    // could otherwise probe which images exist on the PC.
    let same_origin =
        headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) == Some("same-origin");
    if !same_origin {
        return StatusCode::FORBIDDEN.into_response();
    }
    // `image_bytes` refuses network paths, which would make the PC sign in
    // to another machine.
    let path = query.path;
    match tauri::async_runtime::spawn_blocking(move || {
        let bytes = image_bytes(&path)?;
        let ext = path
            .rsplit('.')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        Ok::<_, String>((bytes, ext))
    })
    .await
    {
        Ok(Ok((bytes, ext))) => {
            let mime = match ext.as_str() {
                "jpg" | "jpeg" => "image/jpeg",
                "gif" => "image/gif",
                "webp" => "image/webp",
                "bmp" => "image/bmp",
                "svg" => "image/svg+xml",
                _ => "image/png",
            };
            (
                [
                    (header::CONTENT_TYPE, mime),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                    (
                        header::HeaderName::from_static("cross-origin-resource-policy"),
                        "same-origin",
                    ),
                    // An SVG opened on its own must not run scripts here.
                    (
                        header::CONTENT_SECURITY_POLICY,
                        "sandbox; default-src 'none'",
                    ),
                ],
                bytes,
            )
                .into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
struct ImageQuery {
    path: String,
}

/// A photo or download's thumbnail for the iPhone's picker, with the desktop
/// picker's checks (still images, local disk, size cap) and /image's guard.
async fn thumb_route(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(query): Query<ImageQuery>,
    headers: HeaderMap,
    AxState(ctx): AxState<Ctx>,
) -> Response {
    if ctx.check(peer, &headers, false).is_err() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let same_origin =
        headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) == Some("same-origin");
    if !same_origin {
        return StatusCode::FORBIDDEN.into_response();
    }
    let app = ctx.app.clone();
    match tauri::async_runtime::spawn_blocking(move || {
        crate::photos::thumbnail_bytes(&app, &query.path)
    })
    .await
    {
        Ok(Ok(bytes)) => (
            [
                (header::CONTENT_TYPE, "image/jpeg"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (
                    header::HeaderName::from_static("cross-origin-resource-policy"),
                    "same-origin",
                ),
            ],
            bytes,
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// A video the conversation mentions, in the byte ranges the phone's player
/// asks for: it seeks without the whole file crossing the network.
async fn video_route(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    method: Method,
    Query(query): Query<ImageQuery>,
    headers: HeaderMap,
    AxState(ctx): AxState<Ctx>,
) -> Response {
    if ctx.check(peer, &headers, false).is_err() {
        return StatusCode::FORBIDDEN.into_response();
    }
    // As for /image, another site open on the phone must not probe the PC's
    // files. A request without the header is refused too: the header is all
    // that tells the phone page from a page elsewhere playing the same URL.
    let same_origin =
        headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) == Some("same-origin");
    if !same_origin {
        return StatusCode::FORBIDDEN.into_response();
    }
    let range = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let head = method == Method::HEAD;
    let read = tauri::async_runtime::spawn_blocking(move || {
        read_video(&query.path, range.as_deref(), head)
    })
    .await;
    let common = [
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (
            header::HeaderName::from_static("cross-origin-resource-policy"),
            "same-origin",
        ),
    ];
    match read {
        Ok(Ok(chunk)) => {
            let status = StatusCode::from_u16(chunk.status).unwrap_or(StatusCode::OK);
            let mut res = (
                status,
                common,
                [
                    (header::CONTENT_TYPE, chunk.mime),
                    (header::ACCEPT_RANGES, "bytes"),
                ],
            )
                .into_response();
            if let Some(range) = chunk.content_range().and_then(|r| r.parse().ok()) {
                res.headers_mut().insert(header::CONTENT_RANGE, range);
            }
            *res.body_mut() = chunk.body.into();
            res
        }
        Ok(Err(MediaError::Unsatisfiable { total })) => (
            StatusCode::RANGE_NOT_SATISFIABLE,
            common,
            [(header::CONTENT_RANGE, format!("bytes */{total}"))],
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// A file dropped or pasted on the Mac page, saved in `upload::upload_dir`
/// under a cleaned name (`upload::file_name`): its path on this PC, as JSON
/// (`{"path": …}`). Client devices only, and only the page's own fetches: a
/// page elsewhere could otherwise fill the disk.
async fn upload_route(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(query): Query<UploadQuery>,
    headers: HeaderMap,
    AxState(ctx): AxState<Ctx>,
    body: Body,
) -> Response {
    let Ok(device) = ctx.check(peer, &headers, false) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let role = device.and_then(|ip| access::role(&ctx.access.tailnet(), ip));
    let same_origin =
        headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) == Some("same-origin");
    if !may_upload(role) || !same_origin {
        return StatusCode::FORBIDDEN.into_response();
    }
    // Announced too big: refused before a file is made.
    let announced = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if announced.is_some_and(|n| n > upload::MAX_UPLOAD as u64) {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let Some(name) = upload::file_name(&query.name) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let created = tauri::async_runtime::spawn_blocking(move || {
        let dir = upload::upload_dir();
        upload::prune(&dir, std::time::SystemTime::now());
        upload::create_part(&dir)
    })
    .await;
    let (file, part) = match created {
        Ok(Ok(created)) => created,
        Ok(Err(e)) => {
            log_line(&format!("[remote] client file not saved: {e}"));
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    // Never half a file under a name a chat reads as the whole: written as a
    // hidden `.part`, removed unless whole (`Partial`, even if the handler is
    // dropped), and named once whole (`publish`). A quit in the middle leaves
    // only the `.part`, for `prune`.
    let partial = upload::Partial::new(part);
    let mut file = tokio::fs::File::from_std(file);
    let written = upload::write_body(&mut file, body.into_data_stream(), upload::MAX_UPLOAD).await;
    drop(file);
    let (status, why) = match written {
        Ok(_) => {
            let published = tauri::async_runtime::spawn_blocking(move || {
                let dir = upload::upload_dir();
                let now = std::time::SystemTime::now();
                let path = upload::publish(partial.path(), &dir, &name, now);
                // Its `.part` name removed: the file stays under `path`.
                drop(partial);
                path
            })
            .await;
            match published {
                Ok(Ok(path)) => {
                    log_line(&format!("[remote] client file saved: {}", path.display()));
                    return Json(serde_json::json!({ "path": path.to_string_lossy() }))
                        .into_response();
                }
                Ok(Err(e)) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
                Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
            }
        }
        Err(upload::WriteError::TooBig) => (StatusCode::PAYLOAD_TOO_LARGE, "too big".to_string()),
        Err(upload::WriteError::Body) => (StatusCode::BAD_REQUEST, "body cut".to_string()),
        Err(upload::WriteError::Disk(e)) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    log_line(&format!("[remote] client file not saved: {why}"));
    status.into_response()
}

/// Only a client device sends a file: never a phone, nor the dev server's
/// direct connection (no device, `None`).
fn may_upload(role: Option<Role>) -> bool {
    role == Some(Role::Client)
}

#[derive(Deserialize)]
struct UploadQuery {
    name: String,
}

/// `/ws?page=`: the client page's load id, which tells its own abandoned
/// socket from another page's (`client::Relay::new`). The phone sends none.
/// `peer=1`: the Mac's own Arkadia, linked as a peer (`peer_link`).
#[derive(Deserialize)]
struct WsQuery {
    page: Option<String>,
    peer: Option<String>,
}

/// Only a client device opens a peer link: never a phone, nor the dev
/// server's direct connection (a phone here). And only on pc1: the Mac opens
/// its link itself (`peer_client`), so an inbound one there would replace it
/// and feed the Mac's page a fake pc1.
fn may_link(side: peer_link::Side, role: Role, peer: bool) -> bool {
    !peer || (side == peer_link::Side::Pc1 && role == Role::Client)
}

async fn ws_route(
    ws: WebSocketUpgrade,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    AxState(ctx): AxState<Ctx>,
) -> Response {
    let Ok(device) = ctx.check(peer, &headers, true) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    // Fixed for the session: a change of list cuts it at the next ping. The
    // dev server's direct connection is a phone.
    let role = match device {
        Some(ip) => match access::role(&ctx.access.tailnet(), ip) {
            Some(role) => role,
            None => return StatusCode::FORBIDDEN.into_response(),
        },
        None => Role::Phone,
    };
    let peer = query.peer.as_deref() == Some("1");
    if !may_link(peer_link::Side::here(), role, peer) {
        log_line("[remote] refused a peer link from a device that is no client");
        return StatusCode::FORBIDDEN.into_response();
    }
    let who = device.map_or("local".to_string(), |ip| ip.to_string());
    let kind = match (role, peer) {
        (Role::Client, true) => "peer",
        (Role::Client, false) => "client",
        (Role::Phone, _) => "phone",
    };
    ws.on_upgrade(move |socket| async move {
        log_line(&format!("[remote] {kind} connected ({who})"));
        session(socket, ctx, device, role, peer, client::page_id(query.page)).await;
        log_line(&format!("[remote] {kind} left ({who})"));
    })
}

/// What the phone sends. Terminal commands mirror the desktop's Tauri ones.
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum ClientMsg {
    /// Stream this pane's frames (replaces the previous one); `None` = none.
    Watch {
        pane: Option<String>,
    },
    /// The chat pane the phone shows (`None`: none): its chat's events follow
    /// (`RemoteHub::chat_line`). Its past comes from the window's `chatOpen`.
    Chat {
        pane: Option<String>,
    },
    Input {
        pane: String,
        data: String,
    },
    /// Writes spaced on the PC itself: Claude Code reads a write of over
    /// ~40 bytes as a paste and drops its control keys (REVIEW.md « Rafale de
    /// touches »), and the network may bunch writes the phone spaced.
    Inputs {
        pane: String,
        parts: Vec<String>,
        gap_ms: u64,
    },
    Resize {
        pane: String,
        cols: u16,
        rows: u16,
    },
    Scroll {
        pane: String,
        delta: i32,
    },
    /// Back to the live bottom: the phone opened a pane left scrolled up.
    Bottom {
        pane: String,
    },
    /// A wheel notch for an app that tracks the mouse (button 64 up, 65 down).
    Wheel {
        pane: String,
        col: u16,
        row: u16,
        button: u8,
    },
    /// A left click (press then release) for an app that tracks the mouse.
    Click {
        pane: String,
        col: u16,
        row: u16,
    },
    /// Something only the desktop window can do (new tab, toolbar button,
    /// account…): relayed as `remote-action`, answered by `remote_reply`.
    Action {
        id: u64,
        action: serde_json::Value,
    },
    /// Every past Claude session, newest first.
    Sessions {
        id: u64,
    },
    /// Past sessions whose conversation contains `query`.
    Search {
        id: u64,
        query: String,
    },
    /// The modern view's incremental read of a pane's conversation (same
    /// generation/have contract as `read_conversation_delta`).
    Conv {
        id: u64,
        pane: String,
        generation: u64,
        have: usize,
    },
    /// The picker's recent photos or downloads (`list_recent_files`).
    Files {
        id: u64,
        source: String,
        limit: usize,
    },
    /// The last code block Claude wrote in the pane (`read_last_code_block`).
    Code {
        id: u64,
        pane: String,
    },
    /// The iPhone app's push token, for the panes it drives (`phone`).
    Push {
        token: String,
    },
    /// Client devices only: a desktop command run on this PC as the client
    /// webview (`client::COMMANDS`), answered by `reply`.
    Invoke {
        id: u64,
        cmd: String,
        #[serde(default)]
        args: serde_json::Value,
    },
    /// Client devices only: forward this desktop event (`client::EVENTS`).
    Listen {
        event: String,
    },
    Unlisten {
        event: String,
    },
    /// Client devices only: whether Alexis is in front of the Mac, from its
    /// shell, on every change and every 60 s (`mac`). `idle`: whole seconds
    /// since the Mac's last input, from the unified app only
    /// (`touch::who_rings`).
    Presence {
        present: bool,
        #[serde(default)]
        idle: Option<u64>,
    },
    /// Peer links only: the Mac's own snapshot (`RemoteSnapshot`).
    #[serde(rename = "peerState")]
    PeerState {
        state: serde_json::Value,
        /// The Mac addresses a phone's chat lines to it (`peer:phone:<n>`):
        /// absent from an older Mac, whose phone chats pc1 refuses.
        #[serde(default, rename = "phoneChats")]
        phone_chats: bool,
    },
    /// Peer links only: the Mac's answer to a `peerInvoke` or `peerAction`.
    #[serde(rename = "peerReply")]
    PeerReply {
        id: u64,
        #[serde(default)]
        result: Option<serde_json::Value>,
        #[serde(default)]
        error: Option<String>,
    },
    /// Peer links only: an event of the Mac (`peer_link::EVENTS`). Read
    /// without parsing its payload when written as the Mac writes it
    /// (`peer_link::split_event`).
    #[serde(rename = "peerEvent")]
    PeerEvent {
        name: String,
        payload: serde_json::Value,
    },
    /// Peer links only: the Mac's popup took notification `id`
    /// (`mac::NOTIFICATION_EVENT`): pc1 may stay silent (`mac::tell`).
    #[serde(rename = "peerNotified")]
    PeerNotified {
        id: u64,
    },
    /// Peer links only: a Mac session finished or asks while Alexis is at
    /// pc1 and away from the Mac (`pc1::NOTIFY`): pc1's popup shows it and
    /// says `notified` when it took it (`remote::pc1`).
    #[serde(rename = "peerNotify")]
    PeerNotify {
        note: serde_json::Value,
    },
}

/// Whether a device of `role` may send `msg` on its socket (`peer`: a peer
/// link): the client messages need a client device, the peer messages a
/// peer link, the rest is the phone's protocol.
fn may_send(role: Role, peer: bool, msg: &ClientMsg) -> bool {
    let peer_only = matches!(
        msg,
        ClientMsg::PeerState { .. }
            | ClientMsg::PeerReply { .. }
            | ClientMsg::PeerEvent { .. }
            | ClientMsg::PeerNotified { .. }
            | ClientMsg::PeerNotify { .. }
    );
    if peer_only {
        return peer && role == Role::Client;
    }
    let client_only = matches!(
        msg,
        ClientMsg::Invoke { .. }
            | ClientMsg::Listen { .. }
            | ClientMsg::Unlisten { .. }
            | ClientMsg::Presence { .. }
    );
    role == Role::Client || !client_only
}

/// Whether a device of `role` may run `action` on the desktop (`peer`: a
/// peer link): a tab's layout and account need the Mac's own Arkadia
/// (`peer_link::PEER_ONLY_ACTIONS`), the Mac page's own actions (its
/// artifact panel) a client device, the rest is the phone's protocol.
fn may_act(role: Role, peer: bool, action: &serde_json::Value) -> bool {
    let kind = action.get("kind").and_then(|v| v.as_str());
    if kind.is_some_and(|k| peer_link::PEER_ONLY_ACTIONS.contains(&k)) {
        return peer && role == Role::Client;
    }
    let client_only = matches!(kind, Some("artifactClose" | "artifactClosePanel"));
    role == Role::Client || !client_only
}

/// Why `may_act` refused `action`.
fn act_refusal(action: &serde_json::Value) -> &'static str {
    let kind = action.get("kind").and_then(|v| v.as_str());
    if kind.is_some_and(|k| peer_link::PEER_ONLY_ACTIONS.contains(&k)) {
        PEER_ONLY
    } else {
        CLIENT_ONLY
    }
}

/// An action as pc1's page gets it (`remote-action`). The Mac's (`peer`)
/// of `peer_link::ACTIONS`: rebuilt by the check the Mac ran before
/// sending, on pc1's own ids (`own`, its snapshot), a slash action with
/// `origin: "peer"` written here. Anyone else's as sent, less an `origin`:
/// a phone or the thin client never passes for the Mac.
fn relayed_action(
    peer: bool,
    mut action: serde_json::Value,
    own: Option<&str>,
) -> Result<serde_json::Value, String> {
    let kind = action.get("kind").and_then(|v| v.as_str());
    if peer && kind.is_some_and(|k| peer_link::ACTIONS.contains(&k)) {
        let own = own
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .ok_or("pc1 has not published its tabs yet")?;
        return peer_link::check_action(&action, &peer_link::ActionIds::own(&own));
    }
    if let Some(fields) = action.as_object_mut() {
        fields.remove("origin");
    }
    Ok(action)
}

/// The pane an `action` makes driven from the phone (`FOLLOW.phone_action`):
/// a button the phone pressed for it. Never the Mac's: Alexis at the Mac
/// is at a screen of the PC, and the iPhone stays quiet for that pane.
fn phone_driven_pane(role: Role, action: &serde_json::Value) -> Option<&str> {
    if role != Role::Phone {
        return None;
    }
    action.get("paneId").and_then(|v| v.as_str())
}

/// `remote-action` payload: which phone asked, its request id, the action.
#[derive(Serialize, Clone)]
struct RelayedAction {
    client: u64,
    id: u64,
    action: serde_json::Value,
}

fn text(json: String) -> Message {
    Message::Text(json.into())
}

/// The next change of whether Alexis is at pc1, for a peer link; never for
/// another socket (`None`).
async fn pc1_presence_changed(presence: &mut Option<watch::Receiver<Seen>>) -> Option<Seen> {
    match presence {
        Some(rx) => {
            rx.changed().await.ok()?;
            let present = *rx.borrow_and_update();
            Some(present)
        }
        None => std::future::pending().await,
    }
}

/// pc1's answer to a Mac session's notification (`PeerNotify`): the word
/// that its popup took it, only while Alexis is at pc1 (`id`: none for a
/// refused one). Without it, the Mac rings.
fn pc1_took(id: Option<u64>, present: bool) -> Option<String> {
    let id = id.filter(|_| present)?;
    Some(serde_json::json!({ "t": super::pc1::NOTIFIED, "id": id }).to_string())
}

/// One phone's session. `device` (its Tailscale IP) is re-checked against the
/// allowlist at every ping: removing a device, or changing its `role`, cuts
/// it off within `PING_EVERY`.
async fn session(
    socket: WebSocket,
    ctx: Ctx,
    device: Option<IpAddr>,
    role: Role,
    peer: bool,
    page: Option<String>,
) {
    let (mut sink, mut stream) = socket.split();
    // Two outboxes: frames only ever wait for their own (small) queue, so on a
    // slow link a busy pane cannot crowd out replies, the snapshot or pings,
    // which the writer always sends first.
    let (out, mut out_rx) = mpsc::channel::<Message>(64);
    let (frames_out, mut frames_rx) = mpsc::channel::<Message>(2);
    // A chat's events: every one counts (its state is built from them all).
    let (chat_out, mut chat_rx) = mpsc::unbounded_channel::<Message>();
    // The last sign the peer is there: a message from it, or a write the link
    // took. `watch_pongs` reads it for client devices only.
    let last_alive = Arc::new(Mutex::new(Instant::now()));
    let writer_alive = last_alive.clone();
    let mut writer = tokio::spawn(async move {
        loop {
            let msg = tokio::select! {
                biased;
                Some(msg) = out_rx.recv() => msg,
                Some(event) = chat_rx.recv() => event,
                Some(frame) = frames_rx.recv() => frame,
                else => break,
            };
            // A close is the last word (a replaced client session's).
            let closing = matches!(msg, Message::Close(_));
            if sink.send(msg).await.is_err() || closing {
                break;
            }
            // A slow link still drains: its pong may wait behind megabytes of
            // frames and replays, the session is alive all the same.
            *writer_alive.lock() = Instant::now();
        }
    });

    // Kept by the phone for when the PC is off and this server with it.
    if let Some(relay) = wake_relay() {
        let msg = serde_json::json!({ "t": "wake", "url": relay.url, "token": relay.token });
        let _ = out.send(text(msg.to_string())).await;
    }
    let client = ctx.hub.add_client(out.clone());
    // Client devices only: a newer client session, or a peer silent past
    // `watch_pongs`, ends this one. A phone's is never cut so.
    let cut = Cut::new(writer.abort_handle(), out.clone());
    // A client device's events share the chat queue: none may be dropped.
    // A peer link runs on its own seat: the thin client page keeps its own.
    let seat = if peer { Seat::Peer } else { Seat::Client };
    let mut relay = (role == Role::Client).then(|| {
        Relay::new(
            ctx.app.clone(),
            seat,
            chat_out.clone(),
            frames_out.clone(),
            cut.clone(),
            page,
        )
    });
    let watchdog =
        (role == Role::Client).then(|| tokio::spawn(watch_pongs(last_alive.clone(), cut.clone())));
    ctx.hub.add_chat_outbox(client, chat_out);
    if peer {
        // The events pc1 hears from the Mac, and the Mac panes pc1 shows.
        ctx.hub.peer.open(client, out.clone());
        super::refresh_phone_state_later(&ctx.hub);
    }
    // A peer link hears whether Alexis is at pc1 at once, on each change and
    // every `HEARTBEAT`: the Mac forgets a report after `mac::PRESENCE_TTL`.
    let mut pc1_here = peer.then(pc1_presence::watch);
    if let Some(rx) = pc1_here.as_mut() {
        let present = *rx.borrow_and_update();
        let _ = out.send(text(pc1_presence::message(present))).await;
    }
    let mut pc1_beat = tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
    // A phone sees the Mac's tabs too while its link is open; a client
    // device, pc1's alone.
    let mut state_rx = if role == Role::Phone {
        ctx.hub.watch_phone_state()
    } else {
        ctx.hub.watch_state()
    };
    state_rx.mark_changed();
    let mut frames: Option<tokio::task::JoinHandle<()>> = None;
    // A phone's calls on Mac panes, in its order (`mac_sender`), once it
    // makes one.
    let mut mac_calls: Option<mpsc::Sender<MacCalls>> = None;
    let mac_errors = MacErrors::default();
    let mut ping = tokio::time::interval(PING_EVERY);

    loop {
        tokio::select! {
            incoming = stream.next() => {
                if let Some(Ok(_)) = incoming {
                    *last_alive.lock() = Instant::now();
                }
                let raw = match incoming {
                    Some(Ok(Message::Text(raw))) => raw,
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => continue,
                };
                if peer {
                    if let Some((name, payload)) = peer_link::split_event(raw.as_str()) {
                        peer_event(&ctx, client, name, payload);
                        continue;
                    }
                }
                let msg = match serde_json::from_str::<ClientMsg>(raw.as_str()) {
                    Ok(msg) => msg,
                    Err(e) => {
                        let _ = out.send(error(&format!("bad message: {e}"))).await;
                        continue;
                    }
                };
                if !may_send(role, peer, &msg) {
                    let refusal = match &msg {
                        ClientMsg::Invoke { id, .. } => {
                            text(reply::<()>(*id, Err(CLIENT_ONLY.into())).to_string())
                        }
                        _ => error(CLIENT_ONLY),
                    };
                    let _ = out.send(refusal).await;
                    continue;
                }
                // A phone's terminal message on a Mac pane goes by the link,
                // queued in order without waiting for the Mac (`send_to_mac`).
                if role == Role::Phone {
                    match send_to_mac(&ctx.hub, &msg, &mut mac_calls, &out, &mac_errors) {
                        MacRoute::Here => {}
                        MacRoute::Queued => continue,
                        MacRoute::Answer(answer) => {
                            let _ = out.send(answer).await;
                            continue;
                        }
                    }
                }
                match msg {
                    ClientMsg::Watch { pane } => {
                        FOLLOW.set_watching(client, pane.clone());
                        if let Some(task) = frames.take() {
                            task.abort();
                        }
                        if role == Role::Phone {
                            let here = |p: &str, out| stream_frames(&ctx, p, out);
                            let (task, refusal) = watch_for_phone(
                                &ctx.hub,
                                client,
                                pane.as_deref(),
                                frames_out.clone(),
                                here,
                            );
                            frames = task;
                            if let Some(refusal) = refusal {
                                let _ = out.send(error(refusal)).await;
                            }
                        } else if let Some(pane) = pane {
                            frames = Some(stream_frames(&ctx, &pane, frames_out.clone()));
                        }
                    }
                    ClientMsg::Chat { pane } => {
                        // A Mac chat's lines follow it whatever the registry
                        // says now: each is routed as it comes, and one the
                        // registry names later is replayed then
                        // (`PeerLink::show_chat_to_phone`, `receive_state`).
                        if role == Role::Phone {
                            ctx.hub.peer.show_chat_to_phone(client, pane.as_deref());
                        }
                        // Shown: no ring for it (`PhoneFollow::should_notify`).
                        let left = ctx.hub.show_chat(client, pane.clone());
                        match pane {
                            Some(p) => FOLLOW.set_watching(client, Some(p)),
                            None => {
                                if let Some(left) = left {
                                    FOLLOW.stop_watching(client, &left);
                                }
                            }
                        }
                    }
                    ClientMsg::Action { id, action } => {
                        if !may_act(role, peer, &action) {
                            let refused = serde_json::json!({
                                "t": "reply",
                                "id": id,
                                "result": { "error": act_refusal(&action) },
                            });
                            let _ = out.send(text(refused.to_string())).await;
                            continue;
                        }
                        let own = ctx.hub.snapshot();
                        let action = match relayed_action(peer, action, own.as_deref()) {
                            Ok(action) => action,
                            Err(e) => {
                                let refused = serde_json::json!({
                                    "t": "reply",
                                    "id": id,
                                    "result": { "error": e },
                                });
                                let _ = out.send(text(refused.to_string())).await;
                                continue;
                            }
                        };
                        // On a Mac tab, pane or chat: by the link with the
                        // phone's address, or refused, never pc1's page,
                        // which knows none of the Mac's.
                        let mac = |p: &str| ctx.hub.peer.routes_phone_pane(p);
                        let mac_tab = |t: &str| ctx.hub.peer.routes_phone_tab(t);
                        match phone_action_on_mac(role, client, &action, mac, mac_tab) {
                            None => {}
                            Some(Err(refusal)) => {
                                let refused = serde_json::json!({
                                    "t": "reply",
                                    "id": id,
                                    "result": { "error": refusal },
                                });
                                let _ = out.send(text(refused.to_string())).await;
                                continue;
                            }
                            Some(Ok(call)) => {
                                act_on_mac(ctx.hub.clone(), id, call, out.clone());
                                continue;
                            }
                        }
                        if let Some(pane) = phone_driven_pane(role, &action) {
                            FOLLOW.phone_action(pane, std::time::Instant::now());
                        }
                        let relayed = RelayedAction { client, id, action };
                        if let Err(e) = ctx.app.emit_to("main", "remote-action", relayed) {
                            let _ = out.send(error(&format!("desktop window unreachable: {e}"))).await;
                        }
                    }
                    ClientMsg::Conv { id, pane, generation, have } => {
                        let app = ctx.app.clone();
                        let out = out.clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            let cache = app.state::<ConvCacheMap>();
                            let read = read_conversation_delta_for_phone(&cache, client, &pane, generation, have);
                            let reply = match read {
                                Ok(delta) => serde_json::json!({ "t": "reply", "id": id, "result": delta }),
                                Err(e) => serde_json::json!({ "t": "reply", "id": id, "error": e }),
                            };
                            let _ = out.blocking_send(text(reply.to_string()));
                        });
                    }
                    ClientMsg::Files { id, source, limit } => {
                        let app = ctx.app.clone();
                        let out = out.clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            let listed = crate::photos::list_recent_files(app, source, limit);
                            let _ = out.blocking_send(text(reply(id, listed).to_string()));
                        });
                    }
                    ClientMsg::Code { id, pane } => {
                        let out = out.clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            let block = crate::conversation::read_last_code_block(pane);
                            let _ = out.blocking_send(text(reply(id, block).to_string()));
                        });
                    }
                    ClientMsg::Push { token } => save_push_token(&token),
                    ClientMsg::Invoke { .. } | ClientMsg::Listen { .. }
                        if !relay.as_ref().is_some_and(Relay::is_current) =>
                    {
                        // Replaced by a newer client session: its cut is on
                        // the way, nothing more runs for this one.
                        break;
                    }
                    ClientMsg::Invoke { id, cmd, args } => {
                        // In order, as on the desktop's main thread: a sync
                        // command (a keystroke) runs before the next message.
                        let app = ctx.app.clone();
                        let out = out.clone();
                        let snapshot = ctx.hub.snapshot();
                        let session = relay.as_ref().map_or(0, Relay::session);
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            client::invoke(&app, seat, snapshot, client, session, id, cmd, args, out)
                        })
                        .await;
                    }
                    ClientMsg::Presence { present, idle } => {
                        // A replaced session's page no longer speaks for the Mac.
                        // The thin client page and the peer link each keep
                        // their own report (`mac`).
                        if relay.as_ref().is_some_and(Relay::is_current) {
                            mac::report(client, peer, Seen::from_message(present, idle));
                        }
                    }
                    ClientMsg::Listen { event } => {
                        let listened = relay.as_mut().map(|r| r.listen(&event));
                        match listened {
                            Some(Err(e)) => {
                                let _ = out.send(error(&e)).await;
                            }
                            // Only a page that hears it may silence the iPhone.
                            Some(Ok(())) if event == mac::NOTIFICATION_EVENT => {
                                mac::listening(client, peer, true);
                            }
                            _ => {}
                        }
                    }
                    ClientMsg::Unlisten { event } => {
                        if let Some(r) = relay.as_mut() {
                            r.unlisten(&event);
                            if event == mac::NOTIFICATION_EVENT {
                                mac::listening(client, peer, false);
                            }
                        }
                    }
                    ClientMsg::PeerState { state, phone_chats } => {
                        let own = ctx.hub.snapshot();
                        ctx.hub.peer.set_phone_chats(client, phone_chats);
                        match ctx.hub.peer.receive_state(client, &state, own.as_deref()) {
                            Ok(Some(payload)) => {
                                super::refresh_phone_state_later(&ctx.hub);
                                let _ = ctx.app.emit_str_to("main", peer_link::STATE_EVENT, payload);
                            }
                            // The same snapshot again within a session (a
                            // return answers `Some`): the phone's refresh is
                            // cheap and kept.
                            Ok(None) => super::refresh_phone_state_later(&ctx.hub),
                            Err(e) => {
                                let _ = out.send(error(&e)).await;
                            }
                        }
                    }
                    ClientMsg::PeerReply { id, result, error } => {
                        let answer = match error {
                            Some(e) => Err(e),
                            None => Ok(result.unwrap_or_default()),
                        };
                        ctx.hub.peer.receive_reply(client, id, answer);
                    }
                    ClientMsg::PeerEvent { name, payload } => {
                        peer_event(&ctx, client, &name, &payload.to_string());
                    }
                    ClientMsg::PeerNotified { id } => mac::taken(id),
                    ClientMsg::PeerNotify { note } => {
                        // Shown as a local session's (chime, popup, taskbar
                        // dot), the Mac's logo on it; a click opens its tab.
                        let id = crate::popup::show_remote_signal(&ctx.app, &note.to_string());
                        if let Some(took) = pc1_took(id, pc1_presence::present_now()) {
                            if out.send(text(took)).await.is_err() {
                                break;
                            }
                        }
                    }
                    ClientMsg::Sessions { .. } | ClientMsg::Search { .. } => {
                        // A full scan can take seconds: off the socket loop.
                        let app = ctx.app.clone();
                        let out = out.clone();
                        tauri::async_runtime::spawn_blocking(move || list_sessions(&app, msg, &out));
                    }
                    _ => {
                        // In order: the next keystroke waits for this one.
                        let app = ctx.app.clone();
                        let result = tauri::async_runtime::spawn_blocking(move || run(&app, msg)).await;
                        if let Ok(Err(e)) = result {
                            let _ = out.send(error(&e)).await;
                        }
                    }
                }
            }
            changed = state_rx.changed() => {
                if changed.is_err() {
                    break;
                }
                let snapshot = state_rx.borrow_and_update().clone();
                if let Some(s) = snapshot {
                    if out.send(text(format!(r#"{{"t":"state","state":{s}}}"#))).await.is_err() {
                        break;
                    }
                }
            }
            Some(present) = pc1_presence_changed(&mut pc1_here) => {
                if out.send(text(pc1_presence::message(present))).await.is_err() {
                    break;
                }
            }
            _ = pc1_beat.tick(), if peer => {
                if out.send(text(pc1_presence::message(pc1_presence::now()))).await.is_err() {
                    break;
                }
            }
            _ = ping.tick() => {
                if device.is_some_and(|ip| access::role(&ctx.access.tailnet(), ip) != Some(role)) {
                    log_line("[remote] device no longer allowed as it was, closing its session");
                    break;
                }
                if out.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
            _ = cut.wait() => break,
        }
    }
    if let Some(task) = watchdog {
        task.abort();
    }
    if peer {
        if let Some(payload) = ctx.hub.peer.close(client) {
            super::refresh_phone_state_later(&ctx.hub);
            let _ = ctx.app.emit_str_to("main", peer_link::STATE_EVENT, payload);
        }
    }
    // Every relayed listener goes with the socket.
    drop(relay);
    if role == Role::Client {
        mac::left(client);
    }
    FOLLOW.set_watching(client, None);
    if role == Role::Phone {
        ctx.hub.peer.show_to_phone(client, None);
        ctx.hub.peer.show_chat_to_phone(client, None);
        ctx.hub.peer.forget_phone_held(client);
    }
    ctx.hub.remove_client(client);
    evict_phone_cache(&ctx.app.state::<ConvCacheMap>(), client, None);
    if let Some(task) = frames {
        task.abort();
    }
    // Replaced: the writer sends the page its last words, then stops on its
    // own. Aborted at once, it would lose them and the page would reconnect.
    if cut.replaced() {
        let _ = tokio::time::timeout(REPLACED_FLUSH, &mut writer).await;
    }
    writer.abort();
}

/// Client devices only: a peer gone without a FIN (hotel wifi) fails no write
/// in time, while its relay files every chat's events in an unbounded queue.
/// Two ping periods with neither a message from the peer nor a write the link
/// took cut the session; the page reconnects and resyncs. A slow but working
/// link keeps draining, so it is never cut for a late pong. Its own task: the
/// session's loop may be stuck on a full outbox.
async fn watch_pongs(last_alive: Arc<Mutex<Instant>>, cut: Cut) {
    let mut every = tokio::time::interval(PING_EVERY);
    loop {
        every.tick().await;
        if last_alive.lock().elapsed() > PING_EVERY * 2 {
            log_line("[remote] client silent past two pings, closing its session");
            cut.cut();
            return;
        }
    }
}

/// A Mac event for pc1's page and the phones, where `PeerLink::relay_event`
/// sends it (`RemoteHub::relay_peer_event`).
fn peer_event(ctx: &Ctx, client: u64, name: &str, payload: &str) {
    if let Some(event) = ctx.hub.relay_peer_event(client, name, payload) {
        let _ = ctx.app.emit_str_to("main", peer_link::EVENT, event);
    }
}

/// The phone's refusal of what pc1 cannot do on a Mac pane yet.
const MAC_PANE_REFUSED: &str = "Pas disponible pour un volet du Mac.";

/// The calls a phone's terminal message makes on the Mac, in order, and
/// the gap between two (`inputs`).
#[derive(Debug, PartialEq)]
struct MacCalls {
    calls: Vec<(&'static str, serde_json::Value)>,
    gap: Duration,
}

/// A phone's terminal message on a Mac pane (`mac`): the link's commands
/// that do what `run` does here, or a refusal (`bottom`, `conv`, `code`,
/// which the link does not carry). `None`: not a Mac pane's, it runs here.
/// The phone's `FOLLOW` is pc1's panes' alone: the Mac's do not ring here.
fn mac_terminal_calls(
    msg: &ClientMsg,
    mac: impl Fn(&str) -> bool,
) -> Option<Result<MacCalls, &'static str>> {
    use serde_json::json;
    let pane = match msg {
        ClientMsg::Input { pane, .. }
        | ClientMsg::Inputs { pane, .. }
        | ClientMsg::Resize { pane, .. }
        | ClientMsg::Scroll { pane, .. }
        | ClientMsg::Bottom { pane }
        | ClientMsg::Wheel { pane, .. }
        | ClientMsg::Click { pane, .. }
        | ClientMsg::Conv { pane, .. }
        | ClientMsg::Code { pane, .. } => pane,
        _ => return None,
    };
    if !mac(pane) {
        return None;
    }
    let input = |data: &str| {
        (
            "send_input",
            json!({ "sessionId": pane, "bytes": data.as_bytes() }),
        )
    };
    let mouse = |col: u16, row: u16, button: u8, pressed: bool| {
        (
            "send_mouse_event",
            json!({
                "sessionId": pane, "col": col, "row": row, "button": button,
                "modifiers": 0, "motion": false, "pressed": pressed,
            }),
        )
    };
    let mut gap = Duration::ZERO;
    let calls = match msg {
        ClientMsg::Input { data, .. } => vec![input(data)],
        ClientMsg::Inputs { parts, gap_ms, .. } => {
            gap = Duration::from_millis((*gap_ms).min(MAX_INPUT_GAP_MS));
            parts
                .iter()
                .take(MAX_INPUT_PARTS)
                .map(|p| input(p))
                .collect()
        }
        ClientMsg::Resize { cols, rows, .. } => vec![(
            "resize_terminal",
            json!({ "sessionId": pane, "cols": cols, "rows": rows }),
        )],
        ClientMsg::Scroll { delta, .. } => vec![(
            "scroll_terminal",
            json!({ "sessionId": pane, "delta": delta }),
        )],
        ClientMsg::Wheel {
            col, row, button, ..
        } if matches!(button, 64 | 65) => vec![mouse(*col, *row, *button, true)],
        ClientMsg::Wheel { .. } => return Some(Err("Bouton de molette inconnu.")),
        ClientMsg::Click { col, row, .. } => {
            vec![mouse(*col, *row, 0, true), mouse(*col, *row, 0, false)]
        }
        _ => return Some(Err(MAC_PANE_REFUSED)),
    };
    Some(Ok(MacCalls { calls, gap }))
}

/// The phone's error when its Mac calls pile up behind a link that no
/// longer answers (`MAC_QUEUE`).
const MAC_BUSY: &str = "Le Mac ne répond plus : ce message n'est pas parti.";
/// The phone's error for a Mac pane past the panes the Mac sends at once
/// (`PeerLink::show_to_phone`).
const MAC_PANES_FULL: &str =
    "Trop de volets du Mac sont déjà affichés : celui-ci ne peut pas s'afficher.";
/// A phone session's Mac messages waiting to leave (`mac_sender`).
const MAC_QUEUE: usize = 64;

/// A phone's message on a Mac pane: its calls handed to the session's
/// queue (`mac_sender`), or refused. Never waits for the Mac: a half-dead
/// link would hold the whole session (pc1's panes, the snapshot, pings) up
/// to `CALL_TIMEOUT` a keystroke.
fn send_to_mac(
    hub: &Arc<RemoteHub>,
    msg: &ClientMsg,
    queue: &mut Option<mpsc::Sender<MacCalls>>,
    out: &mpsc::Sender<Message>,
    errors: &MacErrors,
) -> MacRoute {
    let Some(route) = mac_terminal_calls(msg, |p| hub.peer.routes_phone_pane(p)) else {
        return MacRoute::Here;
    };
    match route {
        Ok(calls) => {
            let queue =
                queue.get_or_insert_with(|| mac_sender(hub.clone(), out.clone(), errors.clone()));
            match queue.try_send(calls) {
                Ok(()) => MacRoute::Queued,
                Err(_) => MacRoute::Answer(error(MAC_BUSY)),
            }
        }
        Err(refusal) => MacRoute::Answer(match msg {
            ClientMsg::Conv { id, .. } | ClientMsg::Code { id, .. } => {
                text(reply::<()>(*id, Err(refusal.into())).to_string())
            }
            _ => error(refusal),
        }),
    }
}

/// Where a phone's message goes (`send_to_mac`).
#[derive(Debug)]
enum MacRoute {
    /// Not a Mac pane's: it runs here.
    Here,
    /// Queued for the Mac (`mac_sender`).
    Queued,
    /// Refused, or not queued: what to tell the phone now.
    Answer(Message),
}

/// A phone session's errors of its Mac calls. A link failure (`phone_error`)
/// is told once, in French, until a call goes through or the link opens or
/// closes again (`PeerLink::epoch`): a drop fails every queued call, and the
/// phone would get one notice each.
#[derive(Clone, Default)]
struct MacErrors {
    /// The epoch of the link failure last told.
    told: Arc<Mutex<Option<u64>>>,
}

impl MacErrors {
    /// What to tell the phone of `answer`, if anything.
    fn message(&self, hub: &RemoteHub, answer: &peer_link::Answer) -> Option<Message> {
        let e = match answer {
            Ok(_) => {
                *self.told.lock() = None;
                return None;
            }
            Err(e) => e,
        };
        let Some(french) = peer_link::phone_error(e) else {
            return Some(error(e));
        };
        let epoch = hub.peer.epoch();
        let mut told = self.told.lock();
        if *told == Some(epoch) {
            return None;
        }
        *told = Some(epoch);
        Some(error(french))
    }

    async fn tell(&self, hub: &RemoteHub, out: &mpsc::Sender<Message>, answer: peer_link::Answer) {
        if let Some(message) = self.message(hub, &answer) {
            let _ = out.send(message).await;
        }
    }
}

/// A phone session's calls on Mac panes, run in the phone's order by a task
/// of their own, off the session's loop. Ends once the session drops its
/// sender and what was queued left.
fn mac_sender(
    hub: Arc<RemoteHub>,
    out: mpsc::Sender<Message>,
    errors: MacErrors,
) -> mpsc::Sender<MacCalls> {
    let (tx, mut rx) = mpsc::channel(MAC_QUEUE);
    tokio::spawn(async move {
        while let Some(calls) = rx.recv().await {
            run_on_mac(&hub, calls, &out, &errors).await;
        }
    });
    tx
}

/// Runs a phone's terminal message on the Mac. The link is in order and the
/// Mac runs its calls in order, so a call leaves without waiting for the
/// one before, its error told the phone on the side. Only the parts of an
/// `inputs` with a gap wait for the Mac's answer to the part before, the gap
/// counted from there: spaced from pc1 alone, the network could bunch them
/// and the Mac would take them for a paste. Its first error ends it.
async fn run_on_mac(
    hub: &Arc<RemoteHub>,
    calls: MacCalls,
    out: &mpsc::Sender<Message>,
    errors: &MacErrors,
) {
    let count = calls.calls.len();
    for (i, (cmd, args)) in calls.calls.into_iter().enumerate() {
        if i > 0 && !calls.gap.is_zero() {
            tokio::time::sleep(calls.gap).await;
        }
        let call = peer_link::Call::Invoke {
            cmd: cmd.to_owned(),
            args,
        };
        // A terminal call is never held: `sent` answers at once.
        let sent = match hub.peer.send_for_phone(call, Instant::now()) {
            Ok(call) => hub.peer.sent(call).await,
            Err(e) => Err(e),
        };
        let (id, deadline, rx) = match sent {
            Ok(sent) => sent,
            Err(e) => {
                errors.tell(hub, out, Err(e)).await;
                return;
            }
        };
        if !calls.gap.is_zero() && i + 1 < count {
            let answer = hub.peer.wait(id, deadline, rx).await;
            let failed = answer.is_err();
            errors.tell(hub, out, answer).await;
            if failed {
                return;
            }
        } else {
            let (hub, out, errors) = (hub.clone(), out.clone(), errors.clone());
            tokio::spawn(async move {
                let answer = hub.peer.wait(id, deadline, rx).await;
                errors.tell(&hub, &out, answer).await;
            });
        }
    }
}

/// Actions of the phone that act on a pane, refused on a Mac pane: pc1's
/// page would run them on its own (a toolbar button opens a tab here).
const REFUSED_ON_MAC: &[&str] = &[
    "runButton",
    "promptButton",
    "chatToggle",
    "chatKeepAccount",
    "chatSessions",
    "chatResume",
    "chatRewindPoints",
    "chatRewind",
    "chatMcp",
];

/// The phone's refusal of a chat command it may not send on pc1 either
/// (`phoneChat.ts`'s words).
const CHAT_REFUSED: &str = "commande refusée depuis le téléphone";

/// A phone's `action` on the Mac's tab, pane or chat (`mac`, `mac_tab`),
/// from phone `client`: `Ok`: the call the link carries (`closeTab`; a
/// chat's `chatOpen`, a replay to this phone, and `chatCommand`, filtered as
/// `phoneChatCommand` does); `Err`: refused. `None`: pc1's page runs it, as
/// before. Checked after `may_act`: nothing the phone may not do on pc1
/// opens on the Mac.
fn phone_action_on_mac(
    role: Role,
    client: u64,
    action: &serde_json::Value,
    mac: impl Fn(&str) -> bool,
    mac_tab: impl Fn(&str) -> bool,
) -> Option<Result<peer_link::Call, &'static str>> {
    use serde_json::json;
    if role != Role::Phone {
        return None;
    }
    let kind = action.get("kind").and_then(|v| v.as_str())?;
    if kind == "closeTab" {
        let tab = action.get("tabId").and_then(|v| v.as_str())?;
        let close = peer_link::Call::Act {
            action: json!({ "kind": "closeTab", "tabId": tab }),
        };
        return mac_tab(tab).then_some(Ok(close));
    }
    if matches!(kind, "chatOpen" | "chatCommand") {
        let chat = action
            .get("chatId")
            .and_then(|v| v.as_str())
            .filter(|c| mac(c))?;
        // `restart` starts nothing on the Mac: its own page runs its chats.
        let command = if kind == "chatOpen" {
            json!({ "type": "start", "chatId": chat })
        } else {
            match peer_link::phone_chat_command(chat, &action["command"]) {
                Some(command) => command,
                None => return Some(Err(CHAT_REFUSED)),
            }
        };
        return Some(Ok(peer_link::Call::Invoke {
            cmd: "chat_command".into(),
            args: json!({ "command": command, "phone": client }),
        }));
    }
    if !REFUSED_ON_MAC.contains(&kind) {
        return None;
    }
    let on_mac = ["paneId", "chatId"]
        .iter()
        .filter_map(|k| action.get(*k).and_then(|v| v.as_str()))
        .any(mac);
    on_mac.then_some(Err(MAC_PANE_REFUSED))
}

/// Sends a phone's action on the Mac by the link (`phone_action_on_mac`),
/// queued now, in the phone's order. The Mac's page answers a `closeTab` as
/// pc1's would (`remote_reply`); a chat command answers `{}` once the Mac
/// ran it, as pc1's page does. Relayed as the phone's `reply`, a link
/// failure in French. A chat command made before the Mac's first
/// `peerState` waits for it (`PeerLink::sent`), off the socket loop too.
/// Each action gets its own reply: never folded as `MacErrors` does.
fn act_on_mac(hub: Arc<RemoteHub>, id: u64, call: peer_link::Call, out: mpsc::Sender<Message>) {
    let chat = matches!(call, peer_link::Call::Invoke { .. });
    let sent = hub.peer.send_for_phone(call, Instant::now());
    tokio::spawn(async move {
        let sent = match sent {
            Ok(call) => hub.peer.sent(call).await,
            Err(e) => Err(e),
        };
        let answer = match sent {
            Ok((call, deadline, rx)) => hub.peer.wait(call, deadline, rx).await,
            Err(e) => Err(e),
        };
        let answer = match answer {
            Ok(_) if chat => Ok(serde_json::json!({})),
            Err(e) => Err(peer_link::phone_error(&e).map_or(e, str::to_owned)),
            ok => ok,
        };
        let result = answer.unwrap_or_else(|e| serde_json::json!({ "error": e }));
        let reply = serde_json::json!({ "t": "reply", "id": id, "result": result });
        let _ = out.send(text(reply.to_string())).await;
    });
}

/// Answers a `Sessions` or `Search` request with the matching list.
fn list_sessions(app: &AppHandle, msg: ClientMsg, out: &mpsc::Sender<Message>) {
    let index = app.state::<SessionIndex>();
    let (id, result) = match msg {
        ClientMsg::Search { id, query } => (
            id,
            serde_json::to_value(sessions::search_claude_sessions(query, index)),
        ),
        ClientMsg::Sessions { id } => (
            id,
            serde_json::to_value(sessions::list_claude_sessions(index)),
        ),
        _ => return,
    };
    let reply = serde_json::json!({ "t": "reply", "id": id, "result": result.unwrap_or_default() });
    let _ = out.blocking_send(text(reply.to_string()));
}

/// Forwards a pane's frames to the phone, at most one per `FRAME_GAP`, always
/// the latest. Asks the pane for a fresh frame first so an idle one shows up,
/// and starts its shell if it is dormant: the phone shows its terminal, as a
/// terminal view on the PC does (`SessionMap::wake`).
fn stream_frames(ctx: &Ctx, pane: &str, out: mpsc::Sender<Message>) -> tokio::task::JoinHandle<()> {
    let rx = ctx.hub.watch_frames(pane);
    let app = ctx.app.clone();
    let id = pane.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<SessionMap>().wake(&id);
        let _ = terminal::request_render(id, app.state::<SessionMap>(), app.clone());
    });
    forward_frames(rx, out)
}

/// The frames of the pane phone `client` watches from now on (`None`:
/// none). A Mac pane's come by the link (`RemoteHub::relay_peer_event`),
/// nothing woken on pc1; any other's from `here` (`stream_frames`). Both
/// listen on the hub's channel of the pane, and the Mac is told of the pane
/// whatever the route: one pc1 does not know yet (pc1 restarted, the link
/// not back) reaches the phone once the Mac's snapshot names it, one that
/// leaves the registry is no longer asked (`PeerLink::receive_state`).
/// Returns the refusal to tell the phone: a Mac pane past the cap.
fn watch_for_phone(
    hub: &RemoteHub,
    client: u64,
    pane: Option<&str>,
    out: mpsc::Sender<Message>,
    here: impl FnOnce(&str, mpsc::Sender<Message>) -> tokio::task::JoinHandle<()>,
) -> (Option<tokio::task::JoinHandle<()>>, Option<&'static str>) {
    let Some(pane) = pane else {
        hub.peer.show_to_phone(client, None);
        return (None, None);
    };
    // Listening first: the frame the Mac is asked for is not lost.
    let task = if hub.peer.routes_phone_pane(pane) {
        forward_frames(hub.watch_frames(pane), out)
    } else {
        here(pane, out)
    };
    let refusal = (!hub.peer.show_to_phone(client, Some(pane))).then_some(MAC_PANES_FULL);
    (Some(task), refusal)
}

/// Sends a pane's latest frame to the phone, at most one per `FRAME_GAP`.
fn forward_frames(
    mut rx: tokio::sync::watch::Receiver<Option<Arc<str>>>,
    out: mpsc::Sender<Message>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            let frame = rx.borrow_and_update().clone();
            if let Some(f) = frame {
                if out
                    .send(text(format!(r#"{{"t":"frame","frame":{f}}}"#)))
                    .await
                    .is_err()
                {
                    break;
                }
                tokio::time::sleep(FRAME_GAP).await;
            }
            if rx.changed().await.is_err() {
                break;
            }
        }
    })
}

fn run(app: &AppHandle, msg: ClientMsg) -> Result<(), String> {
    let sessions = app.state::<SessionMap>();
    match msg {
        ClientMsg::Watch { .. }
        | ClientMsg::Chat { .. }
        | ClientMsg::Action { .. }
        | ClientMsg::Sessions { .. }
        | ClientMsg::Search { .. }
        | ClientMsg::Conv { .. }
        | ClientMsg::Files { .. }
        | ClientMsg::Code { .. }
        | ClientMsg::Push { .. }
        | ClientMsg::Invoke { .. }
        | ClientMsg::Listen { .. }
        | ClientMsg::Unlisten { .. }
        | ClientMsg::Presence { .. }
        | ClientMsg::PeerState { .. }
        | ClientMsg::PeerReply { .. }
        | ClientMsg::PeerEvent { .. }
        | ClientMsg::PeerNotified { .. }
        | ClientMsg::PeerNotify { .. } => Ok(()),
        ClientMsg::Input { pane, data } => {
            FOLLOW.phone_input(&pane);
            terminal::write_input(pane, data.into_bytes(), sessions)
        }
        ClientMsg::Inputs {
            pane,
            parts,
            gap_ms,
        } => {
            FOLLOW.phone_input(&pane);
            let gap = Duration::from_millis(gap_ms.min(MAX_INPUT_GAP_MS));
            for (i, part) in parts.into_iter().take(MAX_INPUT_PARTS).enumerate() {
                if i > 0 {
                    // Off the socket loop (spawn_blocking): the next message waits.
                    std::thread::sleep(gap);
                }
                terminal::write_input(pane.clone(), part.into_bytes(), sessions.clone())?;
            }
            Ok(())
        }
        ClientMsg::Resize { pane, cols, rows } => {
            terminal::resize_terminal(pane, cols, rows, sessions, app.clone())
        }
        ClientMsg::Scroll { pane, delta } => {
            terminal::scroll_terminal(pane, delta, sessions, app.clone())
        }
        ClientMsg::Bottom { pane } => terminal::scroll_to_bottom(pane, sessions, app.clone()),
        ClientMsg::Wheel {
            pane,
            col,
            row,
            button,
        } if matches!(button, 64 | 65) => {
            terminal::send_mouse_event(pane, col, row, button, 0, false, true, sessions)
        }
        ClientMsg::Wheel { button, .. } => Err(format!("not a wheel button: {button}")),
        ClientMsg::Click { pane, col, row } => {
            FOLLOW.phone_input(&pane);
            terminal::send_mouse_event(
                pane.clone(),
                col,
                row,
                0,
                0,
                false,
                true,
                sessions.clone(),
            )?;
            terminal::send_mouse_event(pane, col, row, 0, 0, false, false, sessions)
        }
    }
}

/// A request's answer: its result, or the error the phone shows.
fn reply<T: Serialize>(id: u64, result: Result<T, String>) -> serde_json::Value {
    match result {
        Ok(value) => serde_json::json!({ "t": "reply", "id": id, "result": value }),
        Err(e) => serde_json::json!({ "t": "reply", "id": id, "error": e }),
    }
}

fn error(message: &str) -> Message {
    text(serde_json::json!({ "t": "error", "message": message }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(json: &str) -> ClientMsg {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn serves_the_phone_and_client_pages_never_the_desktop_one() {
        for path in ["mobile.html", "client.html", "sw.js", "assets/index-1.js"] {
            assert!(servable(path), "{path}");
        }
        for path in ["index.html", "popup.html", "", "../index.html"] {
            assert!(!servable(path), "{path}");
        }
        assert!(is_page("client.html") && !is_page("sw.js"));
    }

    /// The phone keeps today's protocol: the client messages are refused to it.
    #[test]
    fn only_a_client_device_may_relay_commands_and_events() {
        let client_msgs = [
            msg(r#"{"t":"invoke","id":1,"cmd":"send_input","args":{"sessionId":"a"}}"#),
            msg(r#"{"t":"invoke","id":2,"cmd":"list_live_panes"}"#),
            // The sessions and reminders of the Mac page stay the client's.
            msg(r#"{"t":"invoke","id":3,"cmd":"session_preview","args":{"path":"a"}}"#),
            msg(r#"{"t":"invoke","id":4,"cmd":"reminder_set_at","args":{"id":"r"}}"#),
            msg(r#"{"t":"invoke","id":5,"cmd":"reminder_set_repeat","args":{"id":"r"}}"#),
            msg(r#"{"t":"invoke","id":6,"cmd":"reminder_requeue","args":{"doneId":"r"}}"#),
            // So do its accounts' credits and local model.
            msg(r#"{"t":"invoke","id":7,"cmd":"credits_refresh"}"#),
            msg(r#"{"t":"invoke","id":8,"cmd":"local_model_state"}"#),
            msg(r#"{"t":"invoke","id":9,"cmd":"local_model_stop"}"#),
            msg(r#"{"t":"listen","event":"local-model-state"}"#),
            // Only the Mac's page says whether Alexis is in front of it.
            msg(r#"{"t":"presence","present":true}"#),
            msg(r#"{"t":"listen","event":"mac-notification"}"#),
            msg(r#"{"t":"listen","event":"terminal-render"}"#),
            msg(r#"{"t":"unlisten","event":"terminal-render"}"#),
        ];
        for m in &client_msgs {
            assert!(!may_send(Role::Phone, false, m));
            assert!(may_send(Role::Client, false, m));
            assert!(
                may_send(Role::Client, true, m),
                "a peer link does all a client does"
            );
        }
        let phone_msg = msg(r#"{"t":"input","pane":"a","data":"x"}"#);
        assert!(may_send(Role::Phone, false, &phone_msg));
        assert!(may_send(Role::Client, false, &phone_msg));
    }

    /// pc1 says it took a Mac session's notification only while Alexis is
    /// at pc1, and never one its popup refused: the Mac rings otherwise.
    #[test]
    fn pc1_takes_a_mac_notification_only_while_alexis_is_there() {
        let took: serde_json::Value =
            serde_json::from_str(&pc1_took(Some(4), true).unwrap()).unwrap();
        assert_eq!(took, serde_json::json!({"t": "notified", "id": 4}));
        assert_eq!(pc1_took(Some(4), false), None);
        assert_eq!(pc1_took(None, true), None);
    }

    /// The Mac's snapshot, answers and events come from a peer link alone:
    /// never the phone, never the thin client page.
    #[test]
    fn only_a_peer_link_speaks_for_the_mac_s_own_arkadia() {
        let peer_msgs = [
            msg(r#"{"t":"peerState","state":{"active":[]}}"#),
            msg(r#"{"t":"peerReply","id":1,"result":null}"#),
            msg(r#"{"t":"peerReply","id":2,"error":"no"}"#),
            msg(r#"{"t":"peerEvent","name":"terminal-closed","payload":"a"}"#),
            msg(r#"{"t":"peerNotified","id":1}"#),
            msg(r#"{"t":"peerNotify","note":{"id":1,"paneId":"p","kind":"done"}}"#),
        ];
        for m in &peer_msgs {
            assert!(may_send(Role::Client, true, m));
            assert!(!may_send(Role::Client, false, m), "the thin client page");
            assert!(!may_send(Role::Phone, false, m));
            assert!(!may_send(Role::Phone, true, m));
        }
        use peer_link::Side;
        assert!(may_link(Side::Pc1, Role::Client, true));
        assert!(may_link(Side::Pc1, Role::Client, false));
        assert!(may_link(Side::Pc1, Role::Phone, false));
        assert!(
            !may_link(Side::Pc1, Role::Phone, true),
            "a phone never links as a peer"
        );
        assert!(
            !may_link(Side::Mac, Role::Client, true),
            "the Mac opens its link itself, never takes one in"
        );
        assert!(may_link(Side::Mac, Role::Client, false));
    }

    /// Lot 4's leftover: a button run from the Mac must not hand its pane to
    /// the iPhone.
    #[test]
    fn only_the_phone_s_actions_make_a_pane_phone_driven() {
        let action = serde_json::json!({ "kind": "runButton", "paneId": "p" });
        assert_eq!(phone_driven_pane(Role::Phone, &action), Some("p"));
        assert_eq!(phone_driven_pane(Role::Client, &action), None);
        let no_pane = serde_json::json!({ "kind": "newTab" });
        assert_eq!(phone_driven_pane(Role::Phone, &no_pane), None);
    }

    /// The Mac page closes pc1's artifacts; the phone has no panel to close.
    #[test]
    fn only_a_client_device_may_close_artifacts() {
        for action in [
            serde_json::json!({ "kind": "artifactClose", "tabId": "t", "key": "artifact-1" }),
            serde_json::json!({ "kind": "artifactClosePanel", "tabId": "t" }),
        ] {
            assert!(!may_act(Role::Phone, false, &action), "{action}");
            assert!(may_act(Role::Client, false, &action), "{action}");
            assert!(may_act(Role::Client, true, &action), "{action}");
        }
        let shared = serde_json::json!({ "kind": "closeTab", "tabId": "t" });
        assert!(may_act(Role::Phone, false, &shared));
        assert!(may_act(Role::Client, false, &shared));
        assert!(may_act(Role::Phone, false, &serde_json::json!({})));
    }

    const PC1_PANE: &str = "1d2e3f40-0000-4000-8000-000000000001";
    const PC1_SNAPSHOT: &str = r#"{"active": [{"id": "proj-1", "tabs": [
        {"id": "tab-1", "panes": [
            {"id": "1d2e3f40-0000-4000-8000-000000000001", "chat": true},
            {"id": "1d2e3f40-0000-4000-8000-000000000002"}
        ]},
        {"id": "tab-2", "panes": [{"id": "1d2e3f40-0000-4000-8000-000000000003"}]}
    ]}], "groups": [], "accounts": {"current": "a1", "max": 2,
        "accounts": [{"id": "a1"}, {"id": "a2"}], "local": {"id": "local"}}}"#;

    /// A tab's layout and account: the Mac's own Arkadia alone, never a
    /// phone nor the thin client page.
    #[test]
    fn only_the_peer_link_lays_out_a_tab_or_changes_its_account() {
        for action in [
            serde_json::json!({"kind": "tabAccount", "tabId": "tab-1", "accountId": "a2"}),
            serde_json::json!({"kind": "splitPane", "tabId": "tab-1", "paneId": PC1_PANE,
                "direction": "vertical"}),
            serde_json::json!({"kind": "closePane", "tabId": "tab-1", "paneId": PC1_PANE}),
            serde_json::json!({"kind": "setRatio", "tabId": "tab-1", "path": [], "ratio": 0.5}),
        ] {
            assert!(may_act(Role::Client, true, &action), "{action}");
            assert!(!may_act(Role::Client, false, &action), "{action}");
            assert!(!may_act(Role::Phone, false, &action), "{action}");
            assert!(!may_act(Role::Phone, true, &action), "{action}");
            assert_eq!(act_refusal(&action), PEER_ONLY);
        }
        // The phone's own chat actions stay its.
        let toggle = serde_json::json!({"kind": "chatToggle", "paneId": PC1_PANE});
        assert!(may_act(Role::Phone, false, &toggle));
    }

    /// The Mac's actions reach pc1's page rebuilt on pc1's ids, slash ones
    /// marked `peer` by pc1; nobody else's ever carries that mark.
    #[test]
    fn the_mac_s_actions_are_rebuilt_on_pc1_s_ids() {
        let own = Some(PC1_SNAPSHOT);
        let split = serde_json::json!({"kind": "splitPane", "tabId": "tab-1",
            "paneId": PC1_PANE, "direction": "horizontal", "cmd": "x"});
        assert_eq!(
            relayed_action(true, split, own),
            Ok(serde_json::json!({"kind": "splitPane", "tabId": "tab-1",
                "paneId": PC1_PANE, "direction": "horizontal"}))
        );
        // A pane of another tab, an unknown account, no snapshot yet.
        let elsewhere = serde_json::json!({"kind": "closePane", "tabId": "tab-2",
            "paneId": PC1_PANE});
        assert!(relayed_action(true, elsewhere, own).is_err());
        let account = serde_json::json!({"kind": "tabAccount", "tabId": "tab-1",
            "accountId": "a9"});
        assert!(relayed_action(true, account, own).is_err());
        let close = serde_json::json!({"kind": "closeTab", "tabId": "tab-1"});
        assert!(relayed_action(true, close.clone(), None).is_err());
        assert_eq!(relayed_action(true, close.clone(), own), Ok(close));
        let sessions = serde_json::json!({"kind": "chatSessions", "chatId": PC1_PANE,
            "origin": "phone"});
        assert_eq!(
            relayed_action(true, sessions.clone(), own),
            Ok(
                serde_json::json!({"kind": "chatSessions", "chatId": PC1_PANE,
                "origin": "peer"})
            )
        );
        // A phone's or the thin client's: as sent, never marked.
        let forged = serde_json::json!({"kind": "chatSessions", "chatId": PC1_PANE,
            "origin": "peer"});
        assert_eq!(
            relayed_action(false, forged, own),
            Ok(serde_json::json!({"kind": "chatSessions", "chatId": PC1_PANE}))
        );
        // The Mac page's other actions go as before.
        let artifact = serde_json::json!({"kind": "artifactClose", "tabId": "t", "key": "k"});
        assert_eq!(relayed_action(true, artifact.clone(), own), Ok(artifact));
    }

    const MAC_PANE: &str = "8f0c7a52-0000-4000-8000-00000000000a";
    const MAC_CHAT: &str = "8f0c7a52-0000-4000-8000-00000000000b";
    const MAC_SNAPSHOT: &str = r#"{"active": [{"id": "proj-1", "tabs": [
        {"id": "tab-mac-1", "panes": [{"id": "8f0c7a52-0000-4000-8000-00000000000a"}]},
        {"id": "tab-mac-2", "panes": [
            {"id": "8f0c7a52-0000-4000-8000-00000000000b", "chat": true}
        ]}
    ]}], "groups": []}"#;

    /// pc1's hub with the Mac linked (session 1) and its outbox.
    fn linked_hub() -> (Arc<RemoteHub>, mpsc::Receiver<Message>) {
        let hub = RemoteHub {
            peer: peer_link::PeerLink::new(peer_link::Side::Pc1),
            ..RemoteHub::default()
        };
        let (out, mut rx) = mpsc::channel(64);
        hub.peer.open(1, out);
        let mac = serde_json::from_str(MAC_SNAPSHOT).unwrap();
        hub.peer.receive_state(1, &mac, None).unwrap();
        while rx.try_recv().is_ok() {}
        (Arc::new(hub), rx)
    }

    async fn next_json(rx: &mut mpsc::Receiver<Message>) -> serde_json::Value {
        match rx.recv().await {
            Some(Message::Text(t)) => serde_json::from_str(t.as_str()).unwrap(),
            other => panic!("{other:?}"),
        }
    }

    fn mac_input(data: &str) -> ClientMsg {
        let input = serde_json::json!({"t": "input", "pane": MAC_PANE, "data": data});
        msg(&input.to_string())
    }

    /// A phone's keys on a Mac pane leave by the link in the phone's order:
    /// each part of an `inputs` once the Mac answered the one before and the
    /// gap passed, a later message only after the whole `inputs`. pc1's
    /// panes run here.
    #[tokio::test]
    async fn a_phone_s_inputs_on_a_mac_pane_keep_their_order_and_spacing() {
        let (hub, mut link) = linked_hub();
        let (out, mut phone) = mpsc::channel(8);
        let mut queue = None;
        let errors = MacErrors::default();
        let pc1 = msg(r#"{"t":"input","pane":"pc1","data":"x"}"#);
        assert!(matches!(
            send_to_mac(&hub, &pc1, &mut queue, &out, &errors),
            MacRoute::Here
        ));
        let inputs = msg(&format!(
            r#"{{"t":"inputs","pane":"{MAC_PANE}","parts":["a","\r"],"gap_ms":40}}"#
        ));
        for message in [inputs, mac_input("z")] {
            assert!(matches!(
                send_to_mac(&hub, &message, &mut queue, &out, &errors),
                MacRoute::Queued
            ));
        }
        let first = next_json(&mut link).await;
        assert_eq!(
            (first["t"].as_str(), first["cmd"].as_str()),
            (Some("peerInvoke"), Some("send_input"))
        );
        assert_eq!(
            first["args"],
            serde_json::json!({"sessionId": MAC_PANE, "bytes": [97]})
        );
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(
            link.try_recv().is_err(),
            "the second part waits for the Mac, the next message behind it"
        );
        let answered = Instant::now();
        hub.peer.receive_reply(
            1,
            first["id"].as_u64().unwrap(),
            Ok(serde_json::Value::Null),
        );
        let second = next_json(&mut link).await;
        assert!(answered.elapsed() >= Duration::from_millis(40), "spaced");
        assert_eq!(second["args"]["bytes"], serde_json::json!([13]));
        // The last part's answer is not waited for: the next one follows.
        let third = next_json(&mut link).await;
        assert_eq!(third["args"]["bytes"], serde_json::json!([122]));
        hub.peer
            .receive_reply(1, second["id"].as_u64().unwrap(), Err("gone".into()));
        assert_eq!(
            next_json(&mut phone).await,
            serde_json::json!({"t": "error", "message": "gone"})
        );

        let mac = |p: &str| hub.peer.routes_phone_pane(p);
        let click = msg(&format!(
            r#"{{"t":"click","pane":"{MAC_PANE}","col":3,"row":4}}"#
        ));
        let calls = mac_terminal_calls(&click, mac).unwrap().unwrap().calls;
        let pressed: Vec<(&str, &serde_json::Value)> =
            calls.iter().map(|(c, a)| (*c, &a["pressed"])).collect();
        assert_eq!(
            pressed,
            [
                ("send_mouse_event", &true.into()),
                ("send_mouse_event", &false.into())
            ]
        );
    }

    /// The Mac does not answer (a half-dead link): the session hands on its
    /// keys at once, sync, so pc1's next message runs right after, and the
    /// next Mac keys leave without waiting either. The errors come later.
    #[tokio::test]
    async fn a_mac_that_does_not_answer_never_holds_the_phone_s_session() {
        let (hub, mut link) = linked_hub();
        let (out, mut phone) = mpsc::channel(8);
        let mut queue = None;
        let errors = MacErrors::default();
        assert!(matches!(
            send_to_mac(&hub, &mac_input("a"), &mut queue, &out, &errors),
            MacRoute::Queued
        ));
        let pc1 = msg(r#"{"t":"input","pane":"pc1","data":"x"}"#);
        assert!(
            matches!(
                send_to_mac(&hub, &pc1, &mut queue, &out, &errors),
                MacRoute::Here
            ),
            "runs here"
        );
        assert!(matches!(
            send_to_mac(&hub, &mac_input("b"), &mut queue, &out, &errors),
            MacRoute::Queued
        ));
        let sent: Vec<serde_json::Value> = vec![
            next_json(&mut link).await["args"]["bytes"].clone(),
            next_json(&mut link).await["args"]["bytes"].clone(),
        ];
        assert_eq!(sent, [serde_json::json!([97]), serde_json::json!([98])]);
        // The link goes: both keys fail, the phone hears it once, in French.
        hub.peer.close(1);
        assert_eq!(
            next_json(&mut phone).await,
            serde_json::json!({"t": "error", "message": MAC_LEFT})
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(phone.try_recv().is_err(), "one notice per drop");
    }

    const MAC_LEFT: &str = "Le Mac s'est déconnecté : ce message n'est peut-être pas arrivé.";
    const MAC_AWAY: &str = "Le Mac n'est pas connecté : ce message n'est pas parti.";

    fn message_json(message: Option<Message>) -> Option<serde_json::Value> {
        message.map(|m| match m {
            Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
            other => panic!("{other:?}"),
        })
    }

    /// A link failure is told once per drop, in French, whatever the calls
    /// it failed; again after the link opens or closes, or a call went
    /// through. The Mac's own errors are each told as they come.
    #[test]
    fn a_link_drop_is_told_once_in_french() {
        let (hub, _link) = linked_hub();
        let errors = MacErrors::default();
        let told = |answer: peer_link::Answer| message_json(errors.message(&hub, &answer));
        let left = || Err("the Mac left".to_string());
        assert_eq!(
            told(left()),
            Some(serde_json::json!({"t": "error", "message": MAC_LEFT}))
        );
        assert_eq!(told(left()), None, "the same drop");
        for _ in 0..2 {
            assert_eq!(
                told(Err("no such pane".into())),
                Some(serde_json::json!({"t": "error", "message": "no such pane"}))
            );
        }
        // The link closes: a new failure, told once.
        hub.peer.close(1);
        let away = || Err("the Mac is not connected".to_string());
        assert_eq!(told(away()).unwrap()["message"], MAC_AWAY);
        assert_eq!(told(away()), None);
        // It comes back and drops again: told again.
        let (out, _link) = mpsc::channel(64);
        hub.peer.open(2, out);
        assert_eq!(told(left()).unwrap()["message"], MAC_LEFT);
        // A call that went through: the next failure is told.
        assert_eq!(told(Ok(serde_json::Value::Null)), None);
        assert_eq!(told(left()).unwrap()["message"], MAC_LEFT);
    }

    /// What the phone may not do on pc1 stays refused on a Mac pane, and
    /// what pc1's page would run on its own panes is refused there.
    #[test]
    fn a_phone_command_refused_on_pc1_stays_refused_on_a_mac_pane() {
        let (hub, _link) = linked_hub();
        let mac = |p: &str| hub.peer.routes_phone_pane(p);
        let mac_tab = |t: &str| hub.peer.routes_phone_tab(t);
        // Client messages: refused by `may_send` first, never relayed.
        let invoke = msg(&format!(
            r#"{{"t":"invoke","id":1,"cmd":"send_input","args":{{"sessionId":"{MAC_PANE}"}}}}"#
        ));
        assert!(!may_send(Role::Phone, false, &invoke));
        assert!(mac_terminal_calls(&invoke, mac).is_none());
        for refused in [
            format!(r#"{{"t":"bottom","pane":"{MAC_PANE}"}}"#),
            format!(r#"{{"t":"conv","id":1,"pane":"{MAC_PANE}","generation":0,"have":0}}"#),
            format!(r#"{{"t":"code","id":1,"pane":"{MAC_PANE}"}}"#),
            format!(r#"{{"t":"wheel","pane":"{MAC_PANE}","col":1,"row":1,"button":3}}"#),
        ] {
            assert!(
                matches!(mac_terminal_calls(&msg(&refused), mac), Some(Err(_))),
                "{refused}"
            );
        }
        // A client-only action stays `may_act`'s, refused first.
        let artifact =
            serde_json::json!({"kind": "artifactClose", "tabId": "tab-mac-1", "key": "k"});
        assert!(!may_act(Role::Phone, false, &artifact));
        assert_eq!(
            phone_action_on_mac(Role::Phone, 5, &artifact, mac, mac_tab),
            None
        );
        for kind in REFUSED_ON_MAC {
            let on_pane = serde_json::json!({"kind": kind, "paneId": MAC_PANE});
            let on_chat = serde_json::json!({"kind": kind, "chatId": MAC_PANE, "paneId": "pc1"});
            for action in [on_pane, on_chat] {
                assert_eq!(
                    phone_action_on_mac(Role::Phone, 5, &action, mac, mac_tab),
                    Some(Err(MAC_PANE_REFUSED)),
                    "{action}"
                );
            }
            let here = serde_json::json!({"kind": kind, "paneId": "pc1", "chatId": "pc1"});
            assert_eq!(
                phone_action_on_mac(Role::Phone, 5, &here, mac, mac_tab),
                None
            );
        }
        let new_tab = serde_json::json!({"kind": "runButton", "projectId": "p", "paneId": null});
        assert_eq!(
            phone_action_on_mac(Role::Phone, 5, &new_tab, mac, mac_tab),
            None
        );
        // The Mac's own page keeps its actions as before.
        let close = serde_json::json!({"kind": "closeTab", "tabId": "tab-mac-1"});
        assert_eq!(
            phone_action_on_mac(Role::Client, 5, &close, mac, mac_tab),
            None
        );
    }

    /// A phone watching a Mac pane: the Mac is told and asked for a frame,
    /// never pc1's page; its frames reach the phone. Gone with the watch.
    #[tokio::test]
    async fn a_phone_watching_a_mac_pane_gets_its_frames_by_the_link() {
        let (hub, mut link) = linked_hub();
        let (out, mut phone) = mpsc::channel(2);
        let here = |_: &str, _| -> tokio::task::JoinHandle<()> { panic!("woken on pc1") };
        let (task, refusal) = watch_for_phone(&hub, 5, Some(MAC_PANE), out.clone(), here);
        let task = task.unwrap();
        assert_eq!(refusal, None);
        let told = next_json(&mut link).await;
        assert_eq!(
            (told["cmd"].as_str(), &told["args"]),
            (
                Some("set_shown_panes"),
                &serde_json::json!({"panes": [MAC_PANE]})
            )
        );
        let asked = next_json(&mut link).await;
        assert_eq!(asked["cmd"], "request_render");
        assert_eq!(asked["args"]["sessionId"], MAC_PANE);
        let frame = format!(r#"{{"session_id":"{MAC_PANE}","cols":80}}"#);
        assert_eq!(
            hub.relay_peer_event(1, "terminal-render", &frame),
            None,
            "pc1's page does not show it"
        );
        assert_eq!(
            next_json(&mut phone).await,
            serde_json::json!({"t": "frame", "frame": {"session_id": MAC_PANE, "cols": 80}})
        );
        // `watch null`: the Mac stops, a late frame reaches no one.
        task.abort();
        let here = |_: &str, _| -> tokio::task::JoinHandle<()> { panic!("nothing watched") };
        assert!(watch_for_phone(&hub, 5, None, out, here).0.is_none());
        assert_eq!(
            next_json(&mut link).await["args"]["panes"],
            serde_json::json!([])
        );
        assert_eq!(hub.relay_peer_event(1, "terminal-render", &frame), None);
    }

    /// pc1 restarted, the link not back: the phone watches a Mac pane pc1
    /// does not know (pc1's route), and gets its frames once the Mac's
    /// snapshot names it, never stuck on loading.
    #[tokio::test]
    async fn a_watch_before_the_mac_s_snapshot_gets_its_frames_once_it_comes() {
        let hub = Arc::new(RemoteHub {
            peer: peer_link::PeerLink::new(peer_link::Side::Pc1),
            ..RemoteHub::default()
        });
        let (link_out, mut link) = mpsc::channel(64);
        hub.peer.open(1, link_out);
        while link.try_recv().is_ok() {}
        let (out, mut phone) = mpsc::channel(2);
        let mut here_for = None;
        let here = |p: &str, out| {
            here_for = Some(p.to_owned());
            forward_frames(hub.watch_frames(p), out)
        };
        let (task, refusal) = watch_for_phone(&hub, 5, Some(MAC_PANE), out, here);
        assert_eq!(refusal, None);
        assert_eq!(here_for.as_deref(), Some(MAC_PANE), "not the Mac's yet");
        assert!(link.try_recv().is_err(), "nothing asked of the Mac yet");
        let mac = serde_json::from_str(MAC_SNAPSHOT).unwrap();
        hub.peer.receive_state(1, &mac, None).unwrap();
        let told = next_json(&mut link).await;
        assert_eq!(told["args"], serde_json::json!({"panes": [MAC_PANE]}));
        let asked = next_json(&mut link).await;
        assert_eq!(asked["cmd"], "request_render");
        let frame = format!(r#"{{"session_id":"{MAC_PANE}","cols":80}}"#);
        assert_eq!(hub.relay_peer_event(1, "terminal-render", &frame), None);
        assert_eq!(next_json(&mut phone).await["frame"]["session_id"], MAC_PANE);
        task.unwrap().abort();
    }

    /// A Mac pane past the panes the Mac sends at once: the phone hears why
    /// instead of loading for ever.
    #[tokio::test]
    async fn a_mac_pane_past_the_cap_is_refused_in_french() {
        let pane = |i: usize| format!("8f0c7a52-0000-4000-8000-{i:012}");
        let hub = Arc::new(RemoteHub {
            peer: peer_link::PeerLink::new(peer_link::Side::Pc1),
            ..RemoteHub::default()
        });
        let (link_out, mut link) = mpsc::channel(256);
        hub.peer.open(1, link_out);
        let panes: Vec<serde_json::Value> = (0..=64)
            .map(|i| serde_json::json!({"id": pane(i)}))
            .collect();
        let mac =
            serde_json::json!({"active": [{"id": "p", "tabs": [{"id": "t", "panes": panes}]}]});
        hub.peer.receive_state(1, &mac, None).unwrap();
        let page: Vec<String> = (0..64).map(pane).collect();
        let shown = peer_link::Call::Invoke {
            cmd: "set_shown_panes".into(),
            args: serde_json::json!({ "panes": page }),
        };
        hub.peer.call(shown, Instant::now()).unwrap();
        while link.try_recv().is_ok() {}
        let (out, _phone) = mpsc::channel(2);
        let here = |_: &str, _| -> tokio::task::JoinHandle<()> { panic!("woken on pc1") };
        let (task, refusal) = watch_for_phone(&hub, 5, Some(&pane(64)), out, here);
        assert_eq!(refusal, Some(MAC_PANES_FULL));
        assert!(link.try_recv().is_err(), "nothing asked of the Mac");
        task.unwrap().abort();
    }

    /// The phone's `closeTab` of a Mac tab goes to the link, never pc1's
    /// page, and the Mac's answer comes back as the phone's reply.
    #[tokio::test]
    async fn closing_a_mac_tab_goes_to_the_link() {
        let (hub, mut link) = linked_hub();
        let mac = |p: &str| hub.peer.routes_phone_pane(p);
        let mac_tab = |t: &str| hub.peer.routes_phone_tab(t);
        let close = serde_json::json!({"kind": "closeTab", "tabId": "tab-mac-1"});
        assert_eq!(
            phone_action_on_mac(Role::Phone, 5, &close, mac, mac_tab),
            Some(Ok(peer_link::Call::Act {
                action: close.clone()
            }))
        );
        let pc1_tab = serde_json::json!({"kind": "closeTab", "tabId": "tab-1-x"});
        assert_eq!(
            phone_action_on_mac(Role::Phone, 5, &pc1_tab, mac, mac_tab),
            None
        );
        let (out, mut phone) = mpsc::channel(8);
        let call = peer_link::Call::Act { action: close };
        act_on_mac(hub.clone(), 7, call, out);
        let sent = next_json(&mut link).await;
        assert_eq!(sent["t"], "peerAction");
        assert_eq!(
            sent["action"],
            serde_json::json!({"kind": "closeTab", "tabId": "tab-mac-1"})
        );
        hub.peer
            .receive_reply(1, sent["id"].as_u64().unwrap(), Ok(serde_json::json!({})));
        assert_eq!(
            next_json(&mut phone).await,
            serde_json::json!({"t": "reply", "id": 7, "result": {}})
        );
        // The Mac gone: the phone hears why, pc1's page still nothing.
        hub.peer.close(1);
        let (out, mut phone) = mpsc::channel(8);
        let call = peer_link::Call::Act {
            action: serde_json::json!({"kind": "closeTab", "tabId": "tab-mac-1"}),
        };
        act_on_mac(hub.clone(), 8, call, out);
        let reply = next_json(&mut phone).await;
        assert_eq!(reply["result"]["error"], MAC_AWAY);
    }

    /// Phones 5 and 6 with their chat queues, showing `five` and `six`, as
    /// a `chat` message does.
    fn chat_phones(
        hub: &RemoteHub,
        five: &str,
        six: &str,
    ) -> (
        mpsc::UnboundedReceiver<Message>,
        mpsc::UnboundedReceiver<Message>,
    ) {
        let mut queues = Vec::new();
        for (phone, chat) in [(5, five), (6, six)] {
            let (tx, rx) = mpsc::unbounded_channel();
            hub.add_chat_outbox(phone, tx);
            hub.peer.show_chat_to_phone(phone, Some(chat));
            hub.show_chat(phone, Some(chat.into()));
            queues.push(rx);
        }
        let six = queues.pop().unwrap();
        (queues.pop().unwrap(), six)
    }

    fn chat_events(rx: &mut mpsc::UnboundedReceiver<Message>) -> Vec<serde_json::Value> {
        let mut out = Vec::new();
        while let Ok(Message::Text(t)) = rx.try_recv() {
            let msg: serde_json::Value = serde_json::from_str(t.as_str()).unwrap();
            assert_eq!(msg["t"], "chat");
            out.push(msg["event"].clone());
        }
        out
    }

    /// A Mac chat line as the link carries it: the line, a JSON string.
    fn mac_line(line: serde_json::Value) -> String {
        serde_json::Value::from(line.to_string()).to_string()
    }

    /// A Mac chat's events reach pc1's page and the phones showing that chat
    /// alone; a Mac chat server's end, the phones on a Mac chat, never those
    /// on one of pc1's, whose own end skips the phones on the Mac's.
    #[test]
    fn a_mac_chat_s_lines_reach_only_the_phones_showing_it() {
        let (hub, _link) = linked_hub();
        hub.peer.set_phone_chats(1, true);
        let (mut five, mut six) = chat_phones(&hub, MAC_CHAT, "pc1-chat");
        let live = serde_json::json!({"type": "sdk", "chatId": MAC_CHAT});
        assert!(hub
            .relay_peer_event(1, "chat-event", &mac_line(live.clone()))
            .is_some());
        assert_eq!(chat_events(&mut five), [live]);
        assert!(chat_events(&mut six).is_empty(), "phone 6 shows pc1's chat");
        // pc1's page's own replay (`peer`): the page alone.
        let page = serde_json::json!({"type": "attached", "chatId": MAC_CHAT, "to": "peer"});
        assert!(hub
            .relay_peer_event(1, "chat-event", &mac_line(page))
            .is_some());
        assert!(chat_events(&mut five).is_empty());
        // A Mac chat server's end: the phone on the Mac's chat.
        let exit = serde_json::json!({"type": "server_exit", "accountId": null});
        assert!(hub
            .relay_peer_event(1, "chat-event", &mac_line(exit.clone()))
            .is_some());
        assert_eq!(chat_events(&mut five), [exit.clone()]);
        assert!(chat_events(&mut six).is_empty());
        // pc1's own: the phone on pc1's chat.
        hub.chat_server_exit(&exit.to_string());
        assert!(chat_events(&mut five).is_empty());
        assert_eq!(chat_events(&mut six), [exit]);
        // Phone 5 leaves the chat: nothing more.
        hub.peer.show_chat_to_phone(5, None);
        hub.show_chat(5, None);
        let live = serde_json::json!({"type": "sdk", "chatId": MAC_CHAT});
        hub.relay_peer_event(1, "chat-event", &mac_line(live));
        assert!(chat_events(&mut five).is_empty());
    }

    /// The phone's `chatOpen` of a Mac chat asks the Mac for a replay to
    /// that phone (`restart` starts nothing), answered `{}` once queued
    /// there; the replay (`peer:phone:5`) reaches phone 5 alone, addressed
    /// as pc1's own, never pc1's page nor phone 6 on the same chat.
    #[tokio::test]
    async fn opening_a_mac_chat_replays_it_to_that_phone_only() {
        let (hub, mut link) = linked_hub();
        hub.peer.set_phone_chats(1, true);
        let (mut five, mut six) = chat_phones(&hub, MAC_CHAT, MAC_CHAT);
        let mac = |p: &str| hub.peer.routes_phone_pane(p);
        let mac_tab = |t: &str| hub.peer.routes_phone_tab(t);
        let open = serde_json::json!({"kind": "chatOpen", "chatId": MAC_CHAT, "restart": true});
        let call = phone_action_on_mac(Role::Phone, 5, &open, mac, mac_tab)
            .unwrap()
            .unwrap();
        let start = serde_json::json!({
            "command": {"type": "start", "chatId": MAC_CHAT},
            "phone": 5,
        });
        assert_eq!(
            call,
            peer_link::Call::Invoke {
                cmd: "chat_command".into(),
                args: start.clone(),
            }
        );
        let pc1_chat = serde_json::json!({"kind": "chatOpen", "chatId": "pc1", "restart": false});
        assert_eq!(
            phone_action_on_mac(Role::Phone, 5, &pc1_chat, mac, mac_tab),
            None,
            "pc1's page opens its own"
        );
        let (out, mut phone) = mpsc::channel(8);
        act_on_mac(hub.clone(), 7, call, out);
        let sent = next_json(&mut link).await;
        assert_eq!(
            (sent["t"].as_str(), sent["cmd"].as_str()),
            (Some("peerInvoke"), Some("chat_command"))
        );
        assert_eq!(sent["args"], start);
        hub.peer.receive_reply(
            1,
            sent["id"].as_u64().unwrap(),
            Ok(serde_json::json!({"accountId": null})),
        );
        assert_eq!(
            next_json(&mut phone).await,
            serde_json::json!({"t": "reply", "id": 7, "result": {}})
        );
        let replay = serde_json::json!({
            "type": "attached", "chatId": MAC_CHAT, "to": "peer:phone:5",
        });
        assert_eq!(
            hub.relay_peer_event(1, "chat-event", &mac_line(replay)),
            None,
            "never pc1's page"
        );
        assert_eq!(
            chat_events(&mut five),
            [serde_json::json!({"type": "attached", "chatId": MAC_CHAT, "to": "phone:5"})]
        );
        assert!(chat_events(&mut six).is_empty(), "phone 6 did not ask");
        // Phone 5 on another chat now: its late replay reaches no one.
        hub.peer.show_chat_to_phone(5, Some("pc1-chat"));
        hub.show_chat(5, Some("pc1-chat".into()));
        let late = serde_json::json!({"type": "older", "chatId": MAC_CHAT, "to": "peer:phone:5"});
        assert_eq!(hub.relay_peer_event(1, "chat-event", &mac_line(late)), None);
        assert!(chat_events(&mut five).is_empty());
        assert!(chat_events(&mut six).is_empty());
    }

    /// The phone sends a Mac chat what `phoneChatCommand` lets through on
    /// pc1, its own fields, the chat's id and its number, never an address;
    /// the rest is refused, never relayed nor run by pc1's page.
    #[test]
    fn a_phone_chat_command_outside_the_list_is_refused_on_a_mac_chat() {
        let (hub, _link) = linked_hub();
        let mac = |p: &str| hub.peer.routes_phone_pane(p);
        let mac_tab = |t: &str| hub.peer.routes_phone_tab(t);
        let on_mac = |command: serde_json::Value| {
            let action = serde_json::json!({
                "kind": "chatCommand", "chatId": MAC_CHAT, "command": command,
            });
            phone_action_on_mac(Role::Phone, 5, &action, mac, mac_tab)
        };
        for kind in [
            "start",
            "close",
            "relaunch",
            "visual_report",
            "visual_open",
            "phone_replay",
            "refresh_branch",
            "sleep",
            "restore_code",
            "format_disk",
        ] {
            let command = serde_json::json!({"type": kind, "chatId": MAC_CHAT});
            assert_eq!(on_mac(command), Some(Err(CHAT_REFUSED)), "{kind}");
        }
        assert_eq!(
            on_mac(serde_json::json!({"chatId": MAC_CHAT})),
            Some(Err(CHAT_REFUSED))
        );
        let send = serde_json::json!({
            "type": "send", "chatId": "elsewhere", "text": "hi", "to": "phone:9",
        });
        assert_eq!(
            on_mac(send),
            Some(Ok(peer_link::Call::Invoke {
                cmd: "chat_command".into(),
                args: serde_json::json!({
                    "command": {"type": "send", "chatId": MAC_CHAT, "text": "hi"},
                    "phone": 5,
                }),
            }))
        );
        for kind in ["older", "context_detail", "mcp_status", "cancel_queued"] {
            let command = serde_json::json!({"type": kind});
            assert!(matches!(on_mac(command), Some(Ok(_))), "{kind}");
        }
        // On pc1's chat: pc1's page, as before. From the Mac's page: its own.
        let pc1 = serde_json::json!({
            "kind": "chatCommand", "chatId": "pc1", "command": {"type": "close"},
        });
        assert_eq!(
            phone_action_on_mac(Role::Phone, 5, &pc1, mac, mac_tab),
            None
        );
        let client = serde_json::json!({
            "kind": "chatCommand", "chatId": MAC_CHAT, "command": {"type": "close"},
        });
        assert_eq!(
            phone_action_on_mac(Role::Client, 5, &client, mac, mac_tab),
            None
        );
    }

    /// An older Mac (no `phoneChats`) ignores `phone` and would address a
    /// phone's replay to pc1's page: pc1 refuses the phone's chat commands,
    /// replays nothing on its return, and a line it addresses to pc1
    /// (`peer`) reaches the page alone, never a phone.
    #[tokio::test]
    async fn an_older_mac_never_gets_a_phone_s_chat_command() {
        let (hub, mut link) = linked_hub();
        let (mut five, _six) = chat_phones(&hub, MAC_CHAT, MAC_CHAT);
        let mac = |p: &str| hub.peer.routes_phone_pane(p);
        let mac_tab = |t: &str| hub.peer.routes_phone_tab(t);
        let (out, mut phone) = mpsc::channel(8);
        for (id, action) in [
            serde_json::json!({"kind": "chatOpen", "chatId": MAC_CHAT, "restart": false}),
            serde_json::json!({
                "kind": "chatCommand", "chatId": MAC_CHAT, "command": {"type": "older"},
            }),
        ]
        .into_iter()
        .enumerate()
        {
            let call = phone_action_on_mac(Role::Phone, 5, &action, mac, mac_tab)
                .unwrap()
                .unwrap();
            act_on_mac(hub.clone(), id as u64, call, out.clone());
            let reply = next_json(&mut phone).await;
            assert_eq!(
                reply["result"]["error"],
                "Mettez à jour Arkadia sur le Mac pour suivre ses chats sur l'iPhone."
            );
        }
        assert!(link.try_recv().is_err(), "nothing sent to the Mac");
        // Its answer to pc1's page: the page alone.
        let page = serde_json::json!({"type": "attached", "chatId": MAC_CHAT, "to": "peer"});
        assert!(hub
            .relay_peer_event(1, "chat-event", &mac_line(page))
            .is_some());
        assert!(chat_events(&mut five).is_empty());
        // Its chat's own events and a server's end: the page alone too.
        for line in [
            serde_json::json!({"type": "sdk", "chatId": MAC_CHAT}),
            serde_json::json!({"type": "server_exit", "accountId": null}),
        ] {
            assert!(hub
                .relay_peer_event(1, "chat-event", &mac_line(line.clone()))
                .is_some());
            assert!(chat_events(&mut five).is_empty(), "{line}");
        }
        // It comes back, still old: no replay asked for the phones.
        hub.peer.close(1);
        let (out, mut link) = mpsc::channel(64);
        hub.peer.open(2, out);
        hub.peer.set_phone_chats(2, false);
        let state = serde_json::from_str(MAC_SNAPSHOT).unwrap();
        hub.peer.receive_state(2, &state, None).unwrap();
        while let Ok(Message::Text(t)) = link.try_recv() {
            assert!(!t.as_str().contains("chat_command"), "{}", t.as_str());
        }
    }

    /// The phone's chat action between the link's open and the Mac's first
    /// `peerState`: answered once that state lets it go and the Mac ran it,
    /// never « Mettez à jour » for a recent Mac; a drop meanwhile, in French.
    #[tokio::test]
    async fn a_phone_s_chat_action_waits_for_the_mac_s_first_state() {
        let hub = Arc::new(RemoteHub {
            peer: peer_link::PeerLink::new(peer_link::Side::Pc1),
            ..RemoteHub::default()
        });
        let (out, mut link) = mpsc::channel(64);
        hub.peer.open(1, out);
        let state: serde_json::Value = serde_json::from_str(MAC_SNAPSHOT).unwrap();
        hub.peer.receive_state(1, &state, None).unwrap();
        // The link comes back: the registry is known, its state not yet.
        hub.peer.close(1);
        let (out, mut link2) = mpsc::channel(64);
        hub.peer.open(2, out);
        while link.try_recv().is_ok() {}
        while link2.try_recv().is_ok() {}
        let action = serde_json::json!({
            "kind": "chatCommand", "chatId": MAC_CHAT, "command": {"type": "send", "text": "hi"},
        });
        let mac = |p: &str| hub.peer.routes_phone_pane(p);
        let mac_tab = |t: &str| hub.peer.routes_phone_tab(t);
        let call = || {
            phone_action_on_mac(Role::Phone, 5, &action, mac, mac_tab)
                .unwrap()
                .unwrap()
        };
        let (out, mut phone) = mpsc::channel(8);
        act_on_mac(hub.clone(), 7, call(), out.clone());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(phone.try_recv().is_err(), "held, not refused");
        assert!(link2.try_recv().is_err(), "nothing sent yet");
        hub.peer.set_phone_chats(2, true);
        hub.peer.receive_state(2, &state, None).unwrap();
        let sent = next_json(&mut link2).await;
        assert_eq!(sent["args"]["command"]["text"], "hi");
        hub.peer
            .receive_reply(2, sent["id"].as_u64().unwrap(), Ok(serde_json::json!({})));
        assert_eq!(
            next_json(&mut phone).await,
            serde_json::json!({"t": "reply", "id": 7, "result": {}})
        );
        // Held again on the next return, and the link drops.
        hub.peer.close(2);
        let (out3, _link3) = mpsc::channel(64);
        hub.peer.open(3, out3);
        act_on_mac(hub.clone(), 8, call(), out);
        tokio::time::sleep(Duration::from_millis(50)).await;
        hub.peer.close(3);
        let reply = next_json(&mut phone).await;
        assert_eq!(
            reply["result"]["error"],
            "Le Mac ne répond pas : ce message n'est pas parti, réessayez."
        );
    }

    #[test]
    fn only_a_client_device_may_send_a_file() {
        assert!(may_upload(Some(Role::Client)));
        assert!(!may_upload(Some(Role::Phone)));
        assert!(!may_upload(None));
    }

    #[test]
    fn a_static_path_never_leaves_the_frontend() {
        for path in [
            "mobile.html",
            "assets/index-1.js",
            "mobile/icon.png",
            "assets/a..b.js",
        ] {
            assert!(inside_frontend(path), "{path}");
        }
        for path in [
            "assets/../../src-tauri/Cargo.toml",
            "..",
            "mobile/..",
            "assets\\..\\index.html",
            "assets/%2e%2e/index.html",
            "assets/%2E%2E/index.html",
            "assets%2f..%2findex.html",
            "assets/..%5Cindex.html",
            "assets/%252e%252e/index.html",
        ] {
            assert!(!inside_frontend(path), "{path}");
        }
    }
}
