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
use tokio::sync::mpsc;

use super::access::{self, decide, wake_relay, Access, RequestInfo, Role};
use super::client::{self, Cut, Relay, Seat};
use super::mac;
use super::peer::is_tailscale_daemon;
use super::peer_link;
use super::phone::{save_push_token, FOLLOW};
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
        let now = std::time::SystemTime::now();
        upload::prune(&dir, now);
        upload::create(&dir, &name, now)
    })
    .await;
    let (file, path) = match created {
        Ok(Ok(created)) => created,
        Ok(Err(e)) => {
            log_line(&format!("[remote] client file not saved: {e}"));
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    // Never half a file: a chat would read it as the whole.
    let partial = upload::Partial::new(path);
    let mut file = tokio::fs::File::from_std(file);
    let written = upload::write_body(&mut file, body.into_data_stream(), upload::MAX_UPLOAD).await;
    drop(file);
    let (status, why) = match written {
        Ok(_) => {
            let path = partial.keep();
            log_line(&format!("[remote] client file saved: {}", path.display()));
            return Json(serde_json::json!({ "path": path.to_string_lossy() })).into_response();
        }
        Err(upload::WriteError::TooBig) => (StatusCode::PAYLOAD_TOO_LARGE, "too big".to_string()),
        Err(upload::WriteError::Body) => (StatusCode::BAD_REQUEST, "body cut".to_string()),
        Err(upload::WriteError::Disk(e)) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    drop(partial);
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
    /// shell, on every change and every 60 s (`mac`).
    Presence {
        present: bool,
    },
    /// Peer links only: the Mac's own snapshot (`RemoteSnapshot`).
    #[serde(rename = "peerState")]
    PeerState {
        state: serde_json::Value,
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

/// Whether a device of `role` may run `action` on the desktop: the Mac
/// page's own actions (its artifact panel) need a client device, the rest is
/// the phone's protocol.
fn may_act(role: Role, action: &serde_json::Value) -> bool {
    let client_only = matches!(
        action.get("kind").and_then(|v| v.as_str()),
        Some("artifactClose" | "artifactClosePanel")
    );
    role == Role::Client || !client_only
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
    }
    let mut state_rx = ctx.hub.watch_state();
    state_rx.mark_changed();
    let mut frames: Option<tokio::task::JoinHandle<()>> = None;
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
                match msg {
                    ClientMsg::Watch { pane } => {
                        FOLLOW.set_watching(client, pane.clone());
                        if let Some(task) = frames.take() {
                            task.abort();
                        }
                        if let Some(pane) = pane {
                            frames = Some(stream_frames(&ctx, &pane, frames_out.clone()));
                        }
                    }
                    ClientMsg::Chat { pane } => {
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
                        if !may_act(role, &action) {
                            let refused = serde_json::json!({
                                "t": "reply",
                                "id": id,
                                "result": { "error": CLIENT_ONLY },
                            });
                            let _ = out.send(text(refused.to_string())).await;
                            continue;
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
                    ClientMsg::Presence { present } => {
                        // A replaced session's page no longer speaks for the Mac.
                        // The thin client page and the peer link each keep
                        // their own report (`mac`).
                        if relay.as_ref().is_some_and(Relay::is_current) {
                            mac::report(client, peer, present);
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
                    ClientMsg::PeerState { state } => {
                        let own = ctx.hub.snapshot();
                        match ctx.hub.peer.receive_state(client, &state, own.as_deref()) {
                            Ok(Some(payload)) => {
                                let _ = ctx.app.emit_str_to("main", peer_link::STATE_EVENT, payload);
                            }
                            Ok(None) => {}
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
            let _ = ctx.app.emit_str_to("main", peer_link::STATE_EVENT, payload);
        }
    }
    // Every relayed listener goes with the socket.
    drop(relay);
    if role == Role::Client {
        mac::left(client);
    }
    FOLLOW.set_watching(client, None);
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

/// A Mac event for pc1's page, when it passes `PeerLink::receive_event`.
fn peer_event(ctx: &Ctx, client: u64, name: &str, payload: &str) {
    if let Some(event) = ctx.hub.peer.receive_event(client, name, payload) {
        let _ = ctx.app.emit_str_to("main", peer_link::EVENT, event);
    }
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
    let mut rx = ctx.hub.watch_frames(pane);
    let app = ctx.app.clone();
    let id = pane.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<SessionMap>().wake(&id);
        let _ = terminal::request_render(id, app.state::<SessionMap>(), app.clone());
    });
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
        | ClientMsg::PeerNotified { .. } => Ok(()),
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
            assert!(!may_act(Role::Phone, &action), "{action}");
            assert!(may_act(Role::Client, &action), "{action}");
        }
        let shared = serde_json::json!({ "kind": "closeTab", "tabId": "t" });
        assert!(may_act(Role::Phone, &shared));
        assert!(may_act(Role::Client, &shared));
        assert!(may_act(Role::Phone, &serde_json::json!({})));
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
