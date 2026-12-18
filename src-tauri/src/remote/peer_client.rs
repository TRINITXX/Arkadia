//! The Mac's side of the link with pc1 (lot 7, protocol in
//! `docs/protocole-pc1-mac.md`, pc1's side in `peer_link`).
//!
//! The Mac's Arkadia opens ONE socket to pc1, `wss://<pc1>/ws?peer=1`, only
//! once Touch ID unlocked it, and only when `peer-link.json` says where pc1
//! is. Over it:
//! - the Mac's page reaches pc1's panes as a client device does (`invoke`,
//!   `action`, `listen`), through the same `peer_*` commands pc1's page uses
//!   (`PeerLink` with `Side::Mac`); pc1's `state` and `event` reach the page
//!   as `peer-state` and `peer-event`;
//! - pc1 reaches the Mac's panes (`peerInvoke`, `peerAction`, `peerListen`),
//!   which the Mac checks itself with pc1's own lists (`peer_link::COMMANDS`,
//!   `ACTIONS`; `EVENTS`) against its own snapshot, then runs through the
//!   client relay on its hidden `peer` webview (`client::Relay`, `run_as`):
//!   frames only for the panes pc1 shows (`PaneViewers`);
//! - the Mac publishes its snapshot (`peerState`) at every open and change;
//! - the Mac says whether Alexis is in front of it (`presence`,
//!   `mac_presence`) and hears pc1's notifications (`mac-notification`),
//!   shown as its own popups (`popup::show_remote_signal`): in front of the
//!   Mac, pc1 stays silent (`remote::mac`);
//! - the other way, pc1 says whether Alexis is at it (`pc1Presence`) and
//!   hears the Mac's notifications (`peerNotify`) while the Mac is away,
//!   answered `notified` (`remote::pc1`).
//!
//! The link reconnects on its own, 1 s then doubling up to 30 s. Replaced by
//! another launch of the Mac's app (`{"t":"replaced"}`, close 4001), it waits
//! `REPLACED_WAIT` first: two apps would otherwise cut each other forever.
//!
//! The socket loop is written against `Host`, so pc1 tests it with a fake
//! app and a local server; the app's own `Host` runs on macOS.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::Message;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::{
    self, client::IntoClientRequest, http::HeaderValue, Message as WsMessage,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::client::{
    self, Cut, Relay, Seat, MIRROR_CLIPBOARD_EVENT, MIRROR_FRAME_EVENT, MIRROR_GONE_EVENT,
    MIRROR_READY_EVENT, MIRROR_STATE_EVENT,
};
use super::mac::NOTIFICATION_EVENT;
use super::mac_presence;
use super::pc1;
use super::peer_link::{self, snapshot_ids, Answer, Side};
use super::touch::Seen;
use super::RemoteHub;
use crate::popup::log_line;

/// Where pc1 is, in the app's data folder (`~/Library/Application
/// Support/Arkadia` on the Mac): `{"pc1": "<pc1's Tailscale DNS name>"}`.
/// No file, no link. A debug build reads its own, so a `tauri dev` on the
/// Mac never takes the daily app's link by accident (REVIEW.md « Deux
/// Arkadia à la fois »).
pub const CONFIG_FILE: &str = if cfg!(debug_assertions) {
    "peer-link.dev.json"
} else {
    "peer-link.json"
};

/// First wait after a failed or short session; doubled up to `MAX_WAIT`.
const FIRST_WAIT: Duration = Duration::from_secs(1);
const MAX_WAIT: Duration = Duration::from_secs(30);
/// A session that lasted this long was a good one: the next wait starts over.
const STEADY: Duration = Duration::from_secs(60);
/// Replaced by another launch of the Mac's app: this one waits this long.
pub const REPLACED_WAIT: Duration = Duration::from_secs(5 * 60);
/// pc1 pings every 25 s: twice that and more without a word, it is gone
/// (a network that dropped without a FIN).
const SILENCE: Duration = Duration::from_secs(60);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// pc1 refuses a bigger snapshot (`peer_link`): not sent.
const MAX_SNAPSHOT: usize = 4 << 20;
/// How often a locked Mac looks again for Touch ID's unlock.
const GATE_POLL: Duration = Duration::from_millis(500);
/// Close code of a replaced client session (`client::Cut::replace`).
const REPLACED_CODE: u16 = 4001;
/// `t` of the Mac's answers to pc1's calls.
const PEER_REPLY: &str = "peerReply";
/// The Mac's popup took a pc1 notification (`mac::taken`).
const PEER_NOTIFIED: &str = "peerNotified";
const LOCKED: &str = "the Mac is locked";
/// What the Mac hears from pc1 as soon as the link opens, after pc1's own
/// `peer_link::EVENTS` (`PeerLink::open`): pc1's notifications (pc1 counts
/// the Mac present only once it hears them), and its Chrome mirror's events
/// (`client::PEER_EVENTS`, pc1's peer seat alone hears them).
pub(super) const OPENING_LISTENS: &[&str] = &[
    NOTIFICATION_EVENT,
    MIRROR_FRAME_EVENT,
    MIRROR_STATE_EVENT,
    MIRROR_READY_EVENT,
    MIRROR_GONE_EVENT,
    MIRROR_CLIPBOARD_EVENT,
];

/// Where pc1 is.
#[derive(Debug, PartialEq)]
pub struct Config {
    host: String,
}

impl Config {
    pub fn parse(text: &str) -> Result<Self, String> {
        #[derive(Deserialize)]
        struct Raw {
            pc1: String,
        }
        let raw: Raw = serde_json::from_str(text).map_err(|e| e.to_string())?;
        let host = raw.pc1.trim().to_ascii_lowercase();
        if !valid_host(&host) {
            return Err(format!("not a host name: {host:?}"));
        }
        Ok(Self { host })
    }

    pub fn url(&self, page: &str) -> String {
        format!("wss://{}/ws?peer=1&page={page}", self.host)
    }

    pub fn origin(&self) -> String {
        format!("https://{}", self.host)
    }
}

/// A DNS name alone: no scheme, port, path, user, nor an IP address (a
/// numeric last label).
fn valid_host(host: &str) -> bool {
    (1..=253).contains(&host.len())
        && host.contains('.')
        && !host
            .rsplit('.')
            .next()
            .is_some_and(|tld| tld.bytes().all(|b| b.is_ascii_digit()))
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

fn config_path() -> Option<PathBuf> {
    Some(dirs::data_dir()?.join("Arkadia").join(CONFIG_FILE))
}

/// How a session ended, for the wait before the next one.
#[derive(Debug, PartialEq)]
pub enum End {
    /// No socket: pc1 away, refused, or the handshake failed.
    Failed,
    /// pc1 closed the socket, or the network dropped it.
    Closed,
    /// Another launch of the Mac's app took the link.
    Replaced,
}

/// The wait before the next connection.
#[derive(Debug)]
pub struct Backoff {
    next: Duration,
}

impl Default for Backoff {
    fn default() -> Self {
        Self { next: FIRST_WAIT }
    }
}

impl Backoff {
    pub fn after(&mut self, end: &End, lasted: Duration) -> Duration {
        match end {
            End::Replaced => {
                self.next = FIRST_WAIT;
                REPLACED_WAIT
            }
            End::Closed if lasted >= STEADY => {
                self.next = FIRST_WAIT * 2;
                FIRST_WAIT
            }
            End::Closed | End::Failed => {
                let wait = self.next;
                self.next = (self.next * 2).min(MAX_WAIT);
                wait
            }
        }
    }
}

/// What the link needs of the app. The app's own (`AppHost`) runs pc1's
/// calls through the client relay; tests use a fake.
pub(super) trait Host: Send + Sync + 'static {
    /// A session's hold on the Mac's `peer` webview (its relay).
    type Seat: Send;
    /// Touch ID unlocked the app (`mac_auth`).
    fn unlocked(&self) -> bool;
    fn hub(&self) -> &RemoteHub;
    /// Sends an event to the Mac's own window.
    fn emit(&self, event: &str, payload: String);
    fn seat(
        &self,
        events: mpsc::UnboundedSender<Message>,
        frames: mpsc::Sender<Message>,
        cut: Cut,
        page: &str,
    ) -> Self::Seat;
    fn session_of(seat: &Self::Seat) -> u64;
    fn listen(&self, seat: &mut Self::Seat, event: &str) -> Result<(), String>;
    fn unlisten(&self, seat: &mut Self::Seat, event: &str);
    /// Runs a checked command as the `peer` webview; its `peerReply` goes to
    /// `out`. Blocking.
    fn run(&self, session: u64, id: u64, cmd: String, args: Value, out: mpsc::Sender<Message>);
    /// Asks the Mac's window for a checked action, as a phone's: its answer
    /// comes back through `remote_reply` to `client`.
    fn act(&self, client: u64, id: u64, action: Value) -> Result<(), String>;
    /// Whether Alexis is in front of the Mac and since when the Mac is
    /// idle, kept fresh (`mac_presence`).
    fn presence(&self) -> watch::Receiver<Seen>;
    /// A pc1 session finished or asks: the Mac's popup shows it. The id
    /// pc1 waits for the word on (`peerNotified`), when the popup took it.
    fn notify(&self, payload: &str) -> Option<u64>;
}

/// The Mac's panes and tabs pc1 may reach: those of the Mac's own snapshot,
/// less any id pc1's snapshot has too (it stays pc1's).
fn mac_registry(hub: &RemoteHub) -> (HashSet<String>, HashSet<String>) {
    let parse = |s: Option<Arc<str>>| s.and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let Some(own) = parse(hub.snapshot()) else {
        return Default::default();
    };
    let (mut panes, mut tabs) = snapshot_ids(&own);
    if let Some(pc1) = parse(hub.peer.snapshot()) {
        let (pc1_panes, pc1_tabs) = snapshot_ids(&pc1);
        panes.retain(|p| !pc1_panes.contains(p));
        tabs.retain(|t| !pc1_tabs.contains(t));
    }
    (panes, tabs)
}

/// Whether pc1 may run `cmd` on the Mac, and the args it runs with: Touch
/// ID first, then pc1's own list on a Mac pane, a chat command rewritten on
/// the Mac's account and addressed to the link.
pub(super) fn check_invoke(
    unlocked: bool,
    hub: &RemoteHub,
    cmd: &str,
    args: Value,
) -> Result<Value, String> {
    if !unlocked {
        return Err(LOCKED.into());
    }
    let args = if args.is_null() {
        Value::Object(Default::default())
    } else {
        args
    };
    let (panes, _) = mac_registry(hub);
    let (args, _) = peer_link::check_invoke(cmd, args, &panes)?;
    if cmd == "chat_command" {
        let phone = args["phone"].as_u64();
        return client::peer_chat_command(&args["command"], hub.snapshot().as_deref(), phone);
    }
    Ok(args)
}

/// Whether pc1 may ask the Mac's window for `action`, and the action as it
/// goes: Touch ID first, then pc1's own list on the Mac's tabs and panes
/// (`mac_registry`), a project or an account of the Mac's own snapshot.
/// Rebuilt by `peer_link::check_action`: a slash action's `origin` is
/// written here (`peer`), never as pc1 sent it.
pub(super) fn check_action(
    unlocked: bool,
    hub: &RemoteHub,
    action: &Value,
) -> Result<Value, String> {
    if !unlocked {
        return Err(LOCKED.into());
    }
    let (panes, tabs) = mac_registry(hub);
    let ids = hub
        .snapshot()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .map(|own| peer_link::ActionIds::new(&own, &panes, tabs))
        .unwrap_or_default();
    peer_link::check_action(action, &ids)
}

/// What pc1 sends the Mac.
#[derive(Deserialize)]
#[serde(tag = "t")]
enum FromPc1 {
    #[serde(rename = "state")]
    State { state: Value },
    #[serde(rename = "reply")]
    Reply {
        id: u64,
        #[serde(default)]
        result: Option<Value>,
        #[serde(default)]
        error: Option<String>,
    },
    #[serde(rename = "error")]
    Error { message: String },
    #[serde(rename = "replaced")]
    Replaced,
    #[serde(rename = "peerListen")]
    PeerListen { event: String },
    #[serde(rename = "peerUnlisten")]
    PeerUnlisten { event: String },
    #[serde(rename = "peerInvoke")]
    PeerInvoke {
        id: u64,
        cmd: String,
        #[serde(default)]
        args: Value,
    },
    #[serde(rename = "peerAction")]
    PeerAction { id: u64, action: Value },
    /// Whether Alexis is at pc1 (`pc1_presence`), for the Mac's own
    /// notifications (`remote::pc1`). `idle`: whole seconds since pc1's
    /// last input, absent from an older pc1 (`touch::who_rings`).
    #[serde(rename = "pc1Presence")]
    Pc1Presence {
        present: bool,
        #[serde(default)]
        idle: Option<u64>,
    },
    /// pc1's popup took the Mac's notification `id` (`pc1::NOTIFIED`).
    #[serde(rename = "notified")]
    Notified { id: u64 },
    /// The phone's own (`wake`) and anything newer: ignored.
    #[serde(other)]
    Other,
}

fn text(s: String) -> Message {
    Message::Text(s.into())
}

/// The relay's `event` (`client::event_message`, `{"t":"event","name":…}`)
/// as pc1 reads a Mac event: `{"t":"peerEvent","name":…,"payload":…}`, keys
/// in that order (`peer_link::split_event`).
fn peer_event_text(raw: &str) -> Option<String> {
    let rest = raw.strip_prefix(r#"{"t":"event","#)?;
    Some(format!(r#"{{"t":"peerEvent",{rest}"#))
}

/// The window's answer to pc1's action (`remote_reply`, `{"t":"reply",…}`)
/// as a `peerReply`. Anything else the hub sends a phone is not pc1's.
fn action_reply(msg: &Message) -> Option<Message> {
    let Message::Text(raw) = msg else {
        return None;
    };
    let mut reply: Value = serde_json::from_str(raw.as_str()).ok()?;
    if reply["t"] != client::REPLY {
        return None;
    }
    reply["t"] = Value::from(PEER_REPLY);
    Some(text(reply.to_string()))
}

/// An axum message (the relay's, the link's outbox) as it leaves on the
/// socket; `relayed`: an event of the relay, sent as a `peerEvent`.
fn outgoing(msg: Message, relayed: bool) -> Option<WsMessage> {
    match msg {
        Message::Text(raw) if relayed => peer_event_text(raw.as_str()).map(WsMessage::text),
        Message::Text(raw) => Some(WsMessage::text(raw.as_str().to_owned())),
        Message::Close(_) => Some(WsMessage::Close(None)),
        _ => None,
    }
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn connect(url: &str, origin: &str) -> Result<Socket, String> {
    let mut request = url.into_client_request().map_err(|e| e.to_string())?;
    let origin = HeaderValue::from_str(origin).map_err(|e| e.to_string())?;
    request.headers_mut().insert("Origin", origin);
    let connecting = tokio_tungstenite::connect_async(request);
    match tokio::time::timeout(HANDSHAKE_TIMEOUT, connecting).await {
        Err(_) => Err("pc1 did not answer in time".into()),
        Ok(Err(tungstenite::Error::Http(response))) => {
            Err(format!("pc1 refused the link (HTTP {})", response.status()))
        }
        Ok(Err(e)) => Err(e.to_string()),
        Ok(Ok((socket, _))) => Ok(socket),
    }
}

/// Waits for Touch ID's unlock: nothing reaches pc1, nor pc1 the Mac's
/// panes, before.
async fn wait_unlocked(unlocked: impl Fn() -> bool) {
    while !unlocked() {
        tokio::time::sleep(GATE_POLL).await;
    }
}

/// Connects, serves, waits, forever.
pub(super) async fn run_link<H: Host>(host: Arc<H>, url: String, origin: String, page: String) {
    let mut backoff = Backoff::default();
    let mut last_error: Option<String> = None;
    loop {
        wait_unlocked(|| host.unlocked()).await;
        let started = Instant::now();
        let end = match connect(&url, &origin).await {
            Ok(socket) => {
                last_error = None;
                log_line("[peer] linked to pc1");
                let end = session(&host, socket, &page).await;
                log_line(&format!("[peer] link to pc1 ended ({end:?})"));
                end
            }
            Err(e) => {
                // Once per kind of failure: pc1 off for a night is one line.
                if last_error.as_deref() != Some(e.as_str()) {
                    log_line(&format!("[peer] cannot reach pc1: {e}"));
                    last_error = Some(e);
                }
                End::Failed
            }
        };
        tokio::time::sleep(backoff.after(&end, started.elapsed())).await;
    }
}

static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

/// One socket's life: pc1's messages served, the Mac's snapshot sent, until
/// it closes.
pub(super) async fn session<H: Host>(host: &Arc<H>, socket: Socket, page: &str) -> End {
    let link = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
    let (mut sink, mut stream) = socket.split();
    // As pc1's server: the link's own messages (calls, answers, snapshot)
    // first, then the chat events (every one counts), then the frames,
    // which wait in their own small queue.
    let (out, mut out_rx) = mpsc::channel::<Message>(64);
    let (events, mut events_rx) = mpsc::unbounded_channel::<Message>();
    let (frames, mut frames_rx) = mpsc::channel::<Message>(2);
    let writer = tokio::spawn(async move {
        loop {
            let (msg, relayed) = tokio::select! {
                biased;
                Some(msg) = out_rx.recv() => (msg, false),
                Some(event) = events_rx.recv() => (event, true),
                Some(frame) = frames_rx.recv() => (frame, true),
                else => break,
            };
            let Some(msg) = outgoing(msg, relayed) else {
                continue;
            };
            let closing = matches!(msg, WsMessage::Close(_));
            if sink.send(msg).await.is_err() || closing {
                break;
            }
        }
    });
    let cut = Cut::new(writer.abort_handle(), out.clone());
    let mut seat = host.seat(events.clone(), frames, cut.clone(), page);
    let session = H::session_of(&seat);
    let hub = host.hub();
    // The window answers pc1's actions as a phone's (`remote_reply`).
    let (acts, mut acts_rx) = mpsc::channel::<Message>(64);
    let actor = hub.add_client(acts);
    *hub.peer_chat.lock() = Some(events);
    // Presence first, before the listens, then on each change and every
    // `HEARTBEAT`: pc1 forgets a report after `mac::PRESENCE_TTL`.
    let mut presence = host.presence();
    let opening = mac_presence::message(*presence.borrow_and_update());
    if out.try_send(text(opening)).is_err() {
        log_line("[peer] the link is full before its first messages left");
    }
    hub.peer.open(link, out.clone());
    // Where the Mac's own notifications reach pc1, once it says Alexis is
    // there.
    pc1::open(link, out.clone());
    for event in OPENING_LISTENS {
        let listen = serde_json::json!({ "t": "listen", "event": event });
        if out.try_send(text(listen.to_string())).is_err() {
            log_line("[peer] the link is full before its first messages left");
            break;
        }
    }
    let mut own = hub.watch_state();
    own.mark_changed();
    // The first presence left above: the heartbeat's first tick is one
    // `HEARTBEAT` away.
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + mac_presence::HEARTBEAT,
        mac_presence::HEARTBEAT,
    );
    let mut end = End::Closed;
    // pc1 gone without a FIN: its own task, as pc1's `watch_pongs`, since
    // the loop may wait on a full outbox. Cut, the writer goes and the
    // loop's sends fail.
    let last_heard = Arc::new(parking_lot::Mutex::new(Instant::now()));
    let watchdog = tokio::spawn(watch_silence(last_heard.clone(), cut.clone()));

    loop {
        tokio::select! {
            incoming = stream.next() => {
                let msg = match incoming {
                    Some(Ok(msg)) => msg,
                    Some(Err(_)) | None => break,
                };
                *last_heard.lock() = Instant::now();
                let raw = match msg {
                    WsMessage::Text(raw) => raw,
                    WsMessage::Close(frame) => {
                        if frame.is_some_and(|f| u16::from(f.code) == REPLACED_CODE) {
                            end = End::Replaced;
                        }
                        break;
                    }
                    _ => continue,
                };
                if let Some((name, payload)) =
                    peer_link::split_tagged(raw.as_str(), Side::Mac.event_tag())
                {
                    if name == NOTIFICATION_EVENT {
                        // One that lands while the Mac is away (lid shut,
                        // locked, window closed, before Touch ID, untouched
                        // for `touch::IDLE`: its report still on the way)
                        // chimes as a local session's would, its popup held
                        // until the unlock (`popup::show_if_queued`), but
                        // gets no word: pc1 and the iPhone ring
                        // (`mac::tell`).
                        let shown = host.notify(payload);
                        if let Some(id) = shown.filter(|_| presence.borrow().counts()) {
                            let taken = serde_json::json!({ "t": PEER_NOTIFIED, "id": id });
                            if out.send(text(taken.to_string())).await.is_err() {
                                break;
                            }
                        }
                        continue;
                    }
                    if let Some(event) = hub.peer.receive_event(link, name, payload) {
                        host.emit(peer_link::EVENT, event);
                    }
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<FromPc1>(raw.as_str()) else {
                    continue;
                };
                match msg {
                    FromPc1::State { state } => {
                        let own = hub.snapshot();
                        match hub.peer.receive_state(link, &state, own.as_deref()) {
                            Ok(Some(payload)) => host.emit(peer_link::STATE_EVENT, payload),
                            Ok(None) => {}
                            Err(e) => log_line(&format!("[peer] pc1's snapshot refused: {e}")),
                        }
                    }
                    FromPc1::Reply { id, result, error } => {
                        let answer: Answer = match error {
                            Some(e) => Err(e),
                            None => Ok(result.unwrap_or_default()),
                        };
                        hub.peer.receive_reply(link, id, answer);
                    }
                    FromPc1::Error { message } => log_line(&format!("[peer] pc1: {message}")),
                    FromPc1::Replaced => end = End::Replaced,
                    FromPc1::PeerListen { event } => {
                        let heard = if !host.unlocked() {
                            Err(LOCKED.to_string())
                        } else if !peer_link::EVENTS.contains(&event.as_str()) {
                            Err(format!("{event} is not open to pc1"))
                        } else {
                            host.listen(&mut seat, &event)
                        };
                        if let Err(e) = heard {
                            log_line(&format!("[peer] pc1's listen refused: {e}"));
                        }
                    }
                    FromPc1::PeerUnlisten { event } => host.unlisten(&mut seat, &event),
                    FromPc1::PeerInvoke { id, cmd, args } => {
                        match check_invoke(host.unlocked(), hub, &cmd, args) {
                            Ok(args) => {
                                // In order, as on pc1: a keystroke runs before
                                // the next message is read.
                                let (host, out) = (host.clone(), out.clone());
                                let _ = tokio::task::spawn_blocking(move || {
                                    host.run(session, id, cmd, args, out)
                                })
                                .await;
                            }
                            Err(e) => {
                                let refused = client::refusal_text(PEER_REPLY, id, e);
                                if out.send(text(refused)).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    FromPc1::PeerAction { id, action } => {
                        let acted = check_action(host.unlocked(), hub, &action)
                            .and_then(|action| host.act(actor, id, action));
                        if let Err(e) = acted {
                            let refused = client::refusal_text(PEER_REPLY, id, e);
                            if out.send(text(refused)).await.is_err() {
                                break;
                            }
                        }
                    }
                    FromPc1::Pc1Presence { present, idle } => {
                        pc1::report(link, Seen::from_message(present, idle));
                    }
                    FromPc1::Notified { id } => pc1::taken(id),
                    FromPc1::Other => {}
                }
            }
            changed = own.changed() => {
                if changed.is_err() {
                    break;
                }
                let snapshot = own.borrow_and_update().clone();
                match snapshot {
                    Some(s) if s.len() > MAX_SNAPSHOT => {
                        log_line("[peer] the Mac's snapshot is too big for pc1, not sent");
                    }
                    Some(s) => {
                        // `phoneChats`: this Mac addresses a phone's chat
                        // lines to it (`peer:phone:<n>`), pc1 may relay them.
                        let msg = format!(r#"{{"t":"peerState","state":{s},"phoneChats":true}}"#);
                        if out.send(text(msg)).await.is_err() {
                            break;
                        }
                    }
                    None => {}
                }
            }
            changed = presence.changed() => {
                if changed.is_err() {
                    break;
                }
                let present = *presence.borrow_and_update();
                if out.send(text(mac_presence::message(present))).await.is_err() {
                    break;
                }
            }
            _ = heartbeat.tick() => {
                let present = *presence.borrow();
                if out.send(text(mac_presence::message(present))).await.is_err() {
                    break;
                }
            }
            Some(reply) = acts_rx.recv() => {
                if let Some(reply) = action_reply(&reply) {
                    if out.send(reply).await.is_err() {
                        break;
                    }
                }
            }
            _ = cut.wait() => break,
        }
    }
    if let Some(payload) = hub.peer.close(link) {
        host.emit(peer_link::STATE_EVENT, payload);
    }
    *hub.peer_chat.lock() = None;
    pc1::close(link);
    hub.remove_client(actor);
    // Every relayed listener goes with the socket.
    drop(seat);
    watchdog.abort();
    writer.abort();
    end
}

/// Cuts the session once pc1 said nothing for `SILENCE` (it pings every
/// 25 s).
async fn watch_silence(last_heard: Arc<parking_lot::Mutex<Instant>>, cut: Cut) {
    let mut every = tokio::time::interval(SILENCE / 6);
    loop {
        every.tick().await;
        if last_heard.lock().elapsed() > SILENCE {
            log_line("[peer] pc1 silent too long, closing the link");
            cut.cut();
            return;
        }
    }
}

/// The Mac's app as the link's host.
struct AppHost {
    app: AppHandle,
    hub: Arc<RemoteHub>,
}

impl Host for AppHost {
    type Seat = Relay;

    fn unlocked(&self) -> bool {
        #[cfg(target_os = "macos")]
        return crate::mac_auth::is_unlocked();
        #[cfg(not(target_os = "macos"))]
        true
    }

    fn hub(&self) -> &RemoteHub {
        &self.hub
    }

    fn emit(&self, event: &str, payload: String) {
        let _ = self.app.emit_str_to("main", event, payload);
    }

    fn seat(
        &self,
        events: mpsc::UnboundedSender<Message>,
        frames: mpsc::Sender<Message>,
        cut: Cut,
        page: &str,
    ) -> Relay {
        Relay::new(
            self.app.clone(),
            Seat::Peer,
            events,
            frames,
            cut,
            Some(page.to_owned()),
        )
    }

    fn session_of(seat: &Relay) -> u64 {
        seat.session()
    }

    fn listen(&self, seat: &mut Relay, event: &str) -> Result<(), String> {
        seat.listen(event)
    }

    fn unlisten(&self, seat: &mut Relay, event: &str) {
        seat.unlisten(event);
    }

    fn run(&self, session: u64, id: u64, cmd: String, args: Value, out: mpsc::Sender<Message>) {
        client::run_as(
            &self.app,
            Seat::Peer,
            session,
            PEER_REPLY,
            id,
            cmd,
            args,
            out,
        );
    }

    fn act(&self, client: u64, id: u64, action: Value) -> Result<(), String> {
        let relayed = serde_json::json!({ "client": client, "id": id, "action": action });
        self.app
            .emit_to("main", "remote-action", relayed)
            .map_err(|e| format!("the Mac's window is unreachable: {e}"))
    }

    fn presence(&self) -> watch::Receiver<Seen> {
        mac_presence::watch(&self.app)
    }

    fn notify(&self, payload: &str) -> Option<u64> {
        crate::popup::show_remote_signal(&self.app, payload)
    }
}

/// Starts the link to pc1 when `peer-link.json` exists. From `remote::spawn`,
/// on the Mac only.
pub fn spawn(app: AppHandle, hub: Arc<RemoteHub>) {
    tauri::async_runtime::spawn(async move {
        let Some(path) = config_path() else {
            return;
        };
        let config = match std::fs::read_to_string(&path) {
            Ok(raw) => Config::parse(&raw),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(e) => Err(e.to_string()),
        };
        let config = match config {
            Ok(config) => config,
            Err(e) => {
                log_line(&format!(
                    "[peer] {} unreadable, no link: {e}",
                    path.display()
                ));
                return;
            }
        };
        // A new id per launch: pc1 tells this launch's sockets apart from
        // another app's (`replaced`).
        let page = uuid::Uuid::new_v4().to_string();
        let url = config.url(&page);
        let origin = config.origin();
        run_link(Arc::new(AppHost { app, hub }), url, origin, page).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;
    use serde_json::json;
    use std::sync::atomic::AtomicBool;
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
    use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame};

    const MAC_PANE: &str = "8f0c7a52-0000-4000-8000-00000000000a";
    const MAC_CHAT: &str = "8f0c7a52-0000-4000-8000-00000000000b";
    const PC1_PANE: &str = "1d2e3f40-0000-4000-8000-000000000001";

    fn mac_snapshot() -> String {
        json!({"active": [{"id": "proj-1", "tabs": [{"id": "mac-tab-1", "panes": [
            {"id": MAC_PANE, "chat": false},
            {"id": MAC_CHAT, "chat": true, "chatAccount": "1e37cada"},
        ]}]}], "groups": []})
        .to_string()
    }

    fn pc1_snapshot() -> Value {
        json!({"active": [{"id": "proj-1", "tabs": [{"id": "tab-1-a", "panes": [
            {"id": PC1_PANE, "chat": false},
        ]}]}], "groups": []})
    }

    /// The Mac with Alexis in front of it, as an older Mac says it (no
    /// idle): the opening messages keep their shape.
    const HERE: Seen = Seen {
        present: true,
        idle: None,
    };

    struct Fake {
        hub: RemoteHub,
        locked: AtomicBool,
        emitted: Mutex<Vec<(String, Value)>>,
        ran: Mutex<Vec<(String, Value)>>,
        listening: Mutex<Vec<String>>,
        events: Mutex<Option<mpsc::UnboundedSender<Message>>>,
        present: watch::Sender<Seen>,
        notified: Mutex<Vec<String>>,
    }

    /// A Mac's hub (its `PeerLink` faces pc1, whatever system runs the test).
    fn mac_hub() -> RemoteHub {
        RemoteHub {
            peer: peer_link::PeerLink::new(Side::Mac),
            ..RemoteHub::default()
        }
    }

    fn fake() -> Arc<Fake> {
        Arc::new(Fake {
            hub: mac_hub(),
            locked: AtomicBool::new(false),
            emitted: Mutex::default(),
            ran: Mutex::default(),
            listening: Mutex::default(),
            events: Mutex::default(),
            present: watch::channel(HERE).0,
            notified: Mutex::default(),
        })
    }

    impl Host for Fake {
        type Seat = ();
        fn unlocked(&self) -> bool {
            !self.locked.load(Ordering::SeqCst)
        }
        fn hub(&self) -> &RemoteHub {
            &self.hub
        }
        fn emit(&self, event: &str, payload: String) {
            let payload = serde_json::from_str(&payload).unwrap();
            self.emitted.lock().push((event.to_owned(), payload));
        }
        fn seat(
            &self,
            events: mpsc::UnboundedSender<Message>,
            _frames: mpsc::Sender<Message>,
            _cut: Cut,
            _page: &str,
        ) {
            *self.events.lock() = Some(events);
        }
        fn session_of(_: &()) -> u64 {
            1
        }
        fn listen(&self, _: &mut (), event: &str) -> Result<(), String> {
            self.listening.lock().push(event.to_owned());
            Ok(())
        }
        fn unlisten(&self, _: &mut (), _: &str) {}
        fn run(&self, _: u64, id: u64, cmd: String, args: Value, out: mpsc::Sender<Message>) {
            self.ran.lock().push((cmd, args));
            let reply = json!({"t": PEER_REPLY, "id": id, "result": "ran"}).to_string();
            out.blocking_send(text(reply)).unwrap();
        }
        fn act(&self, client: u64, id: u64, _action: Value) -> Result<(), String> {
            // The page answers as `remote_reply` does.
            let out = self.hub.clients.lock().get(&client).cloned().unwrap();
            let reply = json!({"t": "reply", "id": id, "result": {"ok": true}});
            out.try_send(text(reply.to_string())).unwrap();
            Ok(())
        }
        fn presence(&self) -> watch::Receiver<Seen> {
            self.present.subscribe()
        }
        fn notify(&self, payload: &str) -> Option<u64> {
            self.notified.lock().push(payload.to_owned());
            serde_json::from_str::<Value>(payload).ok()?["id"].as_u64()
        }
    }

    type Server = WebSocketStream<TcpStream>;

    /// pc1's server, played by the test: accepts one socket, keeps its
    /// request's path and Origin.
    async fn accept(listener: &TcpListener) -> (Server, String, String) {
        let (tcp, _) = listener.accept().await.unwrap();
        let seen = Arc::new(Mutex::new((String::new(), String::new())));
        let keep = seen.clone();
        let ws = tokio_tungstenite::accept_hdr_async(tcp, move |req: &Request, res: Response| {
            let origin = req
                .headers()
                .get("Origin")
                .map(|v| v.to_str().unwrap().to_owned());
            *keep.lock() = (req.uri().to_string(), origin.unwrap_or_default());
            Ok(res)
        })
        .await
        .unwrap();
        let (path, origin) = seen.lock().clone();
        (ws, path, origin)
    }

    async fn next_json(ws: &mut Server) -> Value {
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("the Mac said nothing")
                .unwrap()
                .unwrap();
            if let WsMessage::Text(t) = msg {
                return serde_json::from_str(t.as_str()).unwrap();
            }
        }
    }

    async fn send(ws: &mut Server, v: Value) {
        ws.send(WsMessage::text(v.to_string())).await.unwrap();
    }

    async fn until(mut cond: impl FnMut() -> bool) {
        for _ in 0..200 {
            if cond() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("condition never met");
    }

    #[test]
    fn the_config_names_pc1_alone() {
        let config = Config::parse(r#"{"pc1": " PC1.tailc880c9.ts.net "}"#).unwrap();
        assert_eq!(
            config.url("abc-1"),
            "wss://pc1.tailc880c9.ts.net/ws?peer=1&page=abc-1"
        );
        assert_eq!(config.origin(), "https://pc1.tailc880c9.ts.net");
        for bad in [
            r#"{"pc1": "https://pc1.ts.net"}"#,
            r#"{"pc1": "pc1.ts.net:443"}"#,
            r#"{"pc1": "pc1.ts.net/ws"}"#,
            r#"{"pc1": "evil@pc1.ts.net"}"#,
            r#"{"pc1": "pc1"}"#,
            r#"{"pc1": "-a.ts.net"}"#,
            r#"{"pc1": "100.64.0.1"}"#,
            r#"{"pc1": ""}"#,
            r#"{"host": "pc1.ts.net"}"#,
            "not json",
        ] {
            assert!(Config::parse(bad).is_err(), "{bad}");
        }
    }

    /// Every event of pc1's Chrome mirror is heard from the link's opening.
    #[test]
    fn the_mac_listens_to_every_mirror_event_at_once() {
        for event in client::PEER_EVENTS {
            assert!(OPENING_LISTENS.contains(event), "{event}");
        }
    }

    #[test]
    fn the_link_backs_off_and_waits_long_once_replaced() {
        let mut b = Backoff::default();
        let short = Duration::from_secs(2);
        let waits: Vec<u64> = (0..7)
            .map(|_| b.after(&End::Failed, short).as_secs())
            .collect();
        assert_eq!(waits, [1, 2, 4, 8, 16, 30, 30]);
        // A good session starts over.
        assert_eq!(b.after(&End::Closed, STEADY), FIRST_WAIT);
        assert_eq!(b.after(&End::Failed, short).as_secs(), 2);
        // Replaced by another launch: a long wait, whatever came before.
        assert_eq!(b.after(&End::Replaced, short), REPLACED_WAIT);
        assert_eq!(b.after(&End::Failed, short), FIRST_WAIT);
    }

    #[test]
    fn a_relayed_event_leaves_as_pc1_reads_a_peer_event() {
        let event = r#"{"t":"event","name":"terminal-render","payload":{"session_id":"a"}}"#;
        let out = outgoing(text(event.into()), true).unwrap();
        let WsMessage::Text(out) = out else {
            panic!("not text")
        };
        assert_eq!(
            peer_link::split_event(out.as_str()),
            Some(("terminal-render", r#"{"session_id":"a"}"#))
        );
        // The link's own messages go as they are; anything else of the
        // relay's is not pc1's.
        let call = r#"{"t":"invoke","id":1}"#;
        assert_eq!(
            outgoing(text(call.into()), false),
            Some(WsMessage::text(call))
        );
        assert_eq!(outgoing(text(call.into()), true), None);
    }

    /// The Mac checks pc1's calls itself: Touch ID, the lists, its own panes.
    #[test]
    fn the_mac_runs_only_pc1_s_listed_calls_on_its_own_panes() {
        let hub = mac_hub();
        hub.state.send_replace(Some(mac_snapshot().into()));
        let send = json!({"sessionId": MAC_PANE, "bytes": [97]});
        assert_eq!(
            check_invoke(true, &hub, "send_input", send.clone()),
            Ok(send.clone())
        );
        assert_eq!(
            check_invoke(false, &hub, "send_input", send),
            Err(LOCKED.into())
        );
        for (cmd, args) in [
            ("spawn_terminal", json!({"sessionId": MAC_PANE})),
            ("read_conversation", json!({"sessionId": MAC_PANE})),
            ("mac_term_input", json!({"paneId": MAC_PANE})),
            ("send_input", json!({"sessionId": PC1_PANE})),
            ("send_input", json!({})),
        ] {
            assert!(
                check_invoke(true, &hub, cmd, args.clone()).is_err(),
                "{cmd} {args}"
            );
        }
        let start = json!({"accountId": "x", "command": {"type": "start", "chatId": MAC_CHAT}});
        assert_eq!(
            check_invoke(true, &hub, "chat_command", start),
            Ok(json!({"accountId": "1e37cada", "command": {
                "type": "phone_replay", "chatId": MAC_CHAT, "to": "peer",
            }}))
        );
        // For pc1's phone 4: its replay addressed to it, by pc1.
        let start = json!({"command": {"type": "start", "chatId": MAC_CHAT}, "phone": 4});
        assert_eq!(
            check_invoke(true, &hub, "chat_command", start).unwrap()["command"]["to"],
            "peer:phone:4"
        );
        let forged = json!({"command": {"type": "start", "chatId": MAC_CHAT}, "phone": "4"});
        assert!(check_invoke(true, &hub, "chat_command", forged).is_err());
        // A chat's image for pc1's view: on a Mac pane, its fields alone,
        // never while the Mac is locked.
        let read = json!({"paneId": MAC_CHAT, "path": "/Users/me/a.png", "offset": 0});
        assert_eq!(
            check_invoke(true, &hub, "peer_media_read", read.clone()),
            Ok(read.clone())
        );
        assert_eq!(
            check_invoke(false, &hub, "peer_media_read", read),
            Err(LOCKED.into())
        );
        for args in [
            json!({"paneId": PC1_PANE, "path": "/Users/me/a.png", "offset": 0}),
            json!({"paneId": MAC_CHAT, "path": "/Users/me/a.png", "offset": -1}),
            json!({"paneId": MAC_CHAT, "path": "", "offset": 0}),
            json!({"paneId": MAC_CHAT, "path": "/a.png", "offset": 0, "phone": 1}),
        ] {
            assert!(
                check_invoke(true, &hub, "peer_media_read", args.clone()).is_err(),
                "{args}"
            );
        }
        // Whether a path a chat shows is a Mac file or folder: the same.
        let ask = json!({"paneId": MAC_CHAT, "path": "/Users/me/main.ts"});
        assert_eq!(
            check_invoke(true, &hub, "peer_path_exists", ask.clone()),
            Ok(ask.clone())
        );
        assert_eq!(
            check_invoke(false, &hub, "peer_path_exists", ask),
            Err(LOCKED.into())
        );
        for args in [
            json!({"paneId": PC1_PANE, "path": "/Users/me/main.ts"}),
            json!({"paneId": MAC_CHAT, "path": ""}),
            json!({"paneId": MAC_CHAT, "path": "/a.ts", "offset": 0}),
            json!({"paneId": MAC_CHAT, "path": "/a.ts", "phone": 1}),
            json!({"paneId": MAC_CHAT}),
        ] {
            assert!(
                check_invoke(true, &hub, "peer_path_exists", args.clone()).is_err(),
                "{args}"
            );
        }
        // A file pc1 sends for a Mac pane: the same, its fields alone.
        let part =
            json!({"paneId": MAC_CHAT, "name": "a.png", "offset": 0, "data": "YQ==", "last": true});
        assert_eq!(
            check_invoke(true, &hub, "peer_upload", part.clone()),
            Ok(part.clone())
        );
        assert_eq!(
            check_invoke(false, &hub, "peer_upload", part),
            Err(LOCKED.into())
        );
        for args in [
            json!({"paneId": PC1_PANE, "name": "a.png", "offset": 0, "data": "", "last": true}),
            json!({"paneId": MAC_CHAT, "name": "../a.png", "offset": 0, "data": "", "last": true}),
            json!({"paneId": MAC_CHAT, "name": "a.png", "offset": 0, "data": "", "last": true, "phone": 1}),
            json!({"paneId": MAC_CHAT, "uploadId": "x", "offset": 1, "data": "", "last": true}),
        ] {
            assert!(
                check_invoke(true, &hub, "peer_upload", args.clone()).is_err(),
                "{args}"
            );
        }
        // The path under the mouse in a Mac terminal, and its `[Image #n]`
        // file, found on the Mac for pc1: the same, its fields alone.
        let resolve = json!({"paneId": MAC_PANE, "line": "~/a.png", "cwd": null, "click": 2});
        let pasted = json!({"paneId": MAC_PANE, "n": 1});
        for (cmd, args) in [
            ("resolve_path_in_pane", &resolve),
            ("pasted_image_path", &pasted),
        ] {
            assert_eq!(
                check_invoke(true, &hub, cmd, args.clone()),
                Ok(args.clone())
            );
            assert_eq!(
                check_invoke(false, &hub, cmd, args.clone()),
                Err(LOCKED.into())
            );
        }
        for (cmd, args) in [
            (
                "resolve_path_in_pane",
                json!({"paneId": PC1_PANE, "line": "~/a.png", "cwd": null, "click": 2}),
            ),
            (
                "resolve_path_in_pane",
                json!({"paneId": MAC_PANE, "line": "~/a.png", "cwd": null, "click": 2, "phone": 1}),
            ),
            (
                "resolve_path_in_pane",
                json!({"paneId": MAC_PANE, "line": 7, "cwd": null, "click": 2}),
            ),
            ("pasted_image_path", json!({"paneId": PC1_PANE, "n": 1})),
            ("pasted_image_path", json!({"paneId": MAC_PANE, "n": 1.5})),
        ] {
            assert!(
                check_invoke(true, &hub, cmd, args.clone()).is_err(),
                "{cmd} {args}"
            );
        }
        let close = json!({"kind": "closeTab", "tabId": "mac-tab-1"});
        assert!(check_action(true, &hub, &close).is_ok());
        assert_eq!(check_action(false, &hub, &close), Err(LOCKED.into()));
        let open = json!({"kind": "newTab", "projectId": "proj-1", "chat": false});
        assert_eq!(check_action(true, &hub, &open), Ok(open.clone()));
        assert_eq!(check_action(false, &hub, &open), Err(LOCKED.into()));
        for action in [
            json!({"kind": "closeTab", "tabId": "tab-1-a"}),
            json!({"kind": "newTab", "projectId": "proj-pc1-only"}),
            json!({"kind": "runButton", "projectId": "proj-1", "paneId": null}),
        ] {
            assert!(check_action(true, &hub, &action).is_err(), "{action}");
        }
        // A pane pc1's snapshot names too stays pc1's.
        let (out, _rx) = mpsc::channel(64);
        hub.peer.open(1, out);
        let shared = json!({"active": [{"id": "p", "tabs": [{"id": "mac-tab-1", "panes": [
            {"id": MAC_PANE},
        ]}]}]});
        hub.peer.receive_state(1, &shared, None).unwrap();
        let send = json!({"sessionId": MAC_PANE, "bytes": [97]});
        assert!(check_invoke(true, &hub, "send_input", send).is_err());
        assert!(check_action(true, &hub, &close).is_err());
    }

    /// pc1 acts on a Mac tab as on its own: the Mac rebuilds each action on
    /// its own ids behind Touch ID, a slash action marked `peer` by the Mac;
    /// the peer link's own chat commands run, never for pc1's phone.
    #[test]
    fn the_mac_rebuilds_pc1_s_actions_on_its_own_ids() {
        let hub = mac_hub();
        let mut own: Value = serde_json::from_str(&mac_snapshot()).unwrap();
        own["accounts"] = json!({"accounts": [{"id": "mac-a1"}]});
        hub.state.send_replace(Some(own.to_string().into()));
        let split = json!({"kind": "splitPane", "tabId": "mac-tab-1", "paneId": MAC_PANE,
            "direction": "horizontal", "extra": true});
        assert_eq!(
            check_action(true, &hub, &split),
            Ok(
                json!({"kind": "splitPane", "tabId": "mac-tab-1", "paneId": MAC_PANE,
                "direction": "horizontal"})
            )
        );
        assert_eq!(check_action(false, &hub, &split), Err(LOCKED.into()));
        let account = json!({"kind": "tabAccount", "tabId": "mac-tab-1", "accountId": "mac-a1"});
        assert_eq!(check_action(true, &hub, &account), Ok(account.clone()));
        let resume = json!({"kind": "chatResume", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
            "sessionId": "0b1c2d3e-0000-4000-8000-000000000001", "origin": "phone"});
        assert_eq!(check_action(true, &hub, &resume).unwrap()["origin"], "peer");
        for action in [
            json!({"kind": "tabAccount", "tabId": "mac-tab-1", "accountId": "pc1-a1"}),
            json!({"kind": "closePane", "tabId": "mac-tab-1", "paneId": PC1_PANE}),
            json!({"kind": "setRatio", "tabId": "tab-1-a", "path": [], "ratio": 0.5}),
            json!({"kind": "chatToggle", "paneId": "nope"}),
        ] {
            assert!(check_action(true, &hub, &action).is_err(), "{action}");
        }
        let sleep = json!({"command": {"type": "sleep", "chatId": MAC_CHAT, "to": null}});
        assert!(
            check_invoke(true, &hub, "chat_command", sleep).is_err(),
            "no `to`"
        );
        let sleep = json!({"command": {"type": "sleep", "chatId": MAC_CHAT}});
        assert_eq!(
            check_invoke(true, &hub, "chat_command", sleep),
            Ok(json!({"accountId": "1e37cada", "command": {"type": "sleep", "chatId": MAC_CHAT}}))
        );
        let for_phone = json!({"command": {"type": "sleep", "chatId": MAC_CHAT}, "phone": 4});
        assert!(check_invoke(true, &hub, "chat_command", for_phone).is_err());
        let relaunch = json!({"command": {"type": "relaunch", "chatId": MAC_CHAT}});
        assert!(check_invoke(true, &hub, "chat_command", relaunch).is_err());
    }

    /// The whole link against a local stand-in for pc1's server: nothing
    /// before Touch ID, then the client protocol one way and the peer
    /// messages the other.
    #[tokio::test]
    async fn the_link_waits_for_touch_id_then_serves_pc1() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let fake = fake();
        fake.locked.store(true, Ordering::SeqCst);
        fake.hub.state.send_replace(Some(mac_snapshot().into()));
        let url = format!("ws://{addr}/ws?peer=1&page=launch-1");
        let link = tokio::spawn(run_link(
            fake.clone(),
            url,
            "https://pc1.example.ts.net".into(),
            "launch-1".into(),
        ));

        // Locked: no socket at all.
        let early = tokio::time::timeout(Duration::from_millis(800), listener.accept()).await;
        assert!(early.is_err(), "the link opened before Touch ID");
        fake.locked.store(false, Ordering::SeqCst);
        let (mut pc1, path, origin) = accept(&listener).await;
        assert_eq!(path, "/ws?peer=1&page=launch-1");
        assert_eq!(origin, "https://pc1.example.ts.net");

        // First: the events the Mac hears from pc1, pc1's notifications,
        // its own snapshot and whether Alexis is in front of it.
        let mut expected: Vec<&str> = peer_link::EVENTS.to_vec();
        expected.extend(OPENING_LISTENS);
        // Presence before any listen.
        let first = next_json(&mut pc1).await;
        assert_eq!(first["t"], "presence", "presence leaves first");
        let mut listens = Vec::new();
        let mut state = None;
        let mut present = first["present"].as_bool();
        while listens.len() < expected.len() || state.is_none() || present.is_none() {
            let msg = next_json(&mut pc1).await;
            match msg["t"].as_str() {
                Some("listen") => listens.push(msg["event"].as_str().unwrap().to_owned()),
                Some("peerState") => state = Some(msg["state"].clone()),
                Some("presence") => present = msg["present"].as_bool(),
                other => panic!("unexpected {other:?}"),
            }
        }
        assert_eq!(listens, expected);
        assert_eq!(state.unwrap()["active"][0]["tabs"][0]["id"], "mac-tab-1");
        assert_eq!(present, Some(true));
        // Alexis leaves the Mac: pc1 hears it at once.
        fake.present.send_replace(Seen::default());
        assert_eq!(
            next_json(&mut pc1).await,
            json!({"t": "presence", "present": false})
        );
        // Away, the Mac still takes pc1's notification but gives no word:
        // pc1 and the iPhone ring.
        let away = format!(
            r#"{{"t":"event","name":"mac-notification","payload":{{"id":6,"paneId":"{PC1_PANE}","kind":"done"}}}}"#
        );
        pc1.send(WsMessage::text(away)).await.unwrap();
        until(|| fake.notified.lock().len() == 1).await;
        // Back at the Mac: the next one reaches the Mac's popup, never its
        // page, and the Mac says it took it (no word on 6 came before).
        fake.present.send_replace(HERE);
        assert_eq!(
            next_json(&mut pc1).await,
            json!({"t": "presence", "present": true})
        );
        let note = format!(
            r#"{{"t":"event","name":"mac-notification","payload":{{"id":7,"paneId":"{PC1_PANE}","kind":"done"}}}}"#
        );
        pc1.send(WsMessage::text(note)).await.unwrap();
        assert_eq!(
            next_json(&mut pc1).await,
            json!({"t": "peerNotified", "id": 7})
        );
        assert_eq!(
            fake.notified.lock()[1],
            format!(r#"{{"id":7,"paneId":"{PC1_PANE}","kind":"done"}}"#)
        );

        // pc1's snapshot and events reach the Mac's page.
        send(&mut pc1, json!({"t": "state", "state": pc1_snapshot()})).await;
        let closed = format!(r#"{{"t":"event","name":"terminal-closed","payload":"{PC1_PANE}"}}"#);
        pc1.send(WsMessage::text(closed)).await.unwrap();
        until(|| fake.emitted.lock().len() >= 2).await;
        {
            let emitted = fake.emitted.lock();
            assert_eq!(emitted[0].0, peer_link::STATE_EVENT);
            assert_eq!(emitted[0].1["connected"], true);
            assert_eq!(emitted[0].1["state"], pc1_snapshot());
            assert_eq!(emitted[1].0, peer_link::EVENT);
            assert_eq!(
                emitted[1].1,
                json!({"name": "terminal-closed", "payload": PC1_PANE})
            );
        }

        // The Mac's page calls pc1's pane: a client's `invoke`, answered by
        // pc1's `reply`.
        let call = peer_link::Call::Invoke {
            cmd: "send_input".into(),
            args: json!({"sessionId": PC1_PANE, "bytes": [97]}),
        };
        let id = fake.hub.peer.call(call, Instant::now()).unwrap();
        let sent = next_json(&mut pc1).await;
        assert_eq!(
            (sent["t"].as_str(), sent["id"].as_u64()),
            (Some("invoke"), Some(id))
        );
        send(&mut pc1, json!({"t": "reply", "id": id, "result": null})).await;
        assert_eq!(fake.hub.peer.answer(id).await, Ok(Value::Null));

        // pc1 calls the Mac: listed ones run, the rest is refused unrun.
        send(
            &mut pc1,
            json!({"t": "peerListen", "event": "terminal-render"}),
        )
        .await;
        send(
            &mut pc1,
            json!({"t": "peerListen", "event": "mac-notification"}),
        )
        .await;
        send(
            &mut pc1,
            json!({"t": "peerInvoke", "id": 1, "cmd": "send_input",
            "args": {"sessionId": MAC_PANE, "bytes": [97]}}),
        )
        .await;
        assert_eq!(
            next_json(&mut pc1).await,
            json!({"t": PEER_REPLY, "id": 1, "result": "ran"})
        );
        send(
            &mut pc1,
            json!({"t": "peerInvoke", "id": 2, "cmd": "spawn_terminal",
            "args": {"sessionId": MAC_PANE}}),
        )
        .await;
        let refused = next_json(&mut pc1).await;
        assert_eq!(
            (refused["id"].as_u64(), refused["t"].as_str()),
            (Some(2), Some(PEER_REPLY))
        );
        assert!(refused["error"].is_string());
        send(
            &mut pc1,
            json!({"t": "peerInvoke", "id": 3, "cmd": "send_input",
            "args": {"sessionId": PC1_PANE, "bytes": [97]}}),
        )
        .await;
        assert!(next_json(&mut pc1).await["error"].is_string());
        send(
            &mut pc1,
            json!({"t": "peerAction", "id": 4,
            "action": {"kind": "closeTab", "tabId": "mac-tab-1"}}),
        )
        .await;
        assert_eq!(
            next_json(&mut pc1).await,
            json!({"t": PEER_REPLY, "id": 4, "result": {"ok": true}})
        );
        assert_eq!(fake.ran.lock().len(), 1, "only the listed call ran");
        assert_eq!(*fake.listening.lock(), ["terminal-render"]);

        // The relay's events leave as `peerEvent`, a chat line for pc1 too.
        let relay = fake.events.lock().clone().unwrap();
        relay
            .send(text(
                r#"{"t":"event","name":"terminal-bell","payload":"x"}"#.into(),
            ))
            .unwrap();
        assert_eq!(
            next_json(&mut pc1).await,
            json!({"t": "peerEvent", "name": "terminal-bell", "payload": "x"})
        );
        let replay = format!(r#"{{"type":"attached","chatId":"{MAC_CHAT}","to":"peer"}}"#);
        assert!(!fake.hub.chat_line(&replay));
        let got = next_json(&mut pc1).await;
        assert_eq!(
            (got["t"].as_str(), got["name"].as_str()),
            (Some("peerEvent"), Some("chat-event"))
        );

        // A new snapshot of the Mac goes at once.
        fake.hub
            .state
            .send_replace(Some(r#"{"active":[],"groups":[]}"#.into()));
        assert_eq!(next_json(&mut pc1).await["t"], "peerState");

        // pc1 pings: the Mac answers.
        pc1.send(WsMessage::Ping(vec![1, 2].into())).await.unwrap();
        let pong = loop {
            match tokio::time::timeout(Duration::from_secs(5), pc1.next())
                .await
                .unwrap()
            {
                Some(Ok(WsMessage::Pong(p))) => break p,
                Some(Ok(_)) => continue,
                other => panic!("{other:?}"),
            }
        };
        assert_eq!(pong.as_ref(), [1, 2]);

        // pc1 closes: the page hears the link is down, the calls fail.
        pc1.close(None).await.unwrap();
        until(|| {
            fake.emitted
                .lock()
                .iter()
                .any(|(e, p)| e == peer_link::STATE_EVENT && p["connected"] == false)
        })
        .await;
        assert!(fake.hub.peer_chat.lock().is_none());
        // And comes back on its own.
        let (_again, _, _) = tokio::time::timeout(Duration::from_secs(5), accept(&listener))
            .await
            .expect("no reconnection");
        link.abort();
    }

    #[tokio::test]
    async fn a_replaced_link_says_so() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let fake = fake();
        let server = tokio::spawn(async move {
            let (mut pc1, _, _) = accept(&listener).await;
            send(&mut pc1, json!({"t": "replaced"})).await;
            let close = CloseFrame {
                code: CloseCode::from(REPLACED_CODE),
                reason: "replaced".into(),
            };
            let _ = pc1.close(Some(close)).await;
            // Kept open until the Mac answers the close.
            while let Some(Ok(_)) = pc1.next().await {}
        });
        let socket = connect(&format!("ws://{addr}/ws"), "https://x.ts.net")
            .await
            .unwrap();
        let end = tokio::time::timeout(Duration::from_secs(5), session(&fake, socket, "p"))
            .await
            .unwrap();
        assert_eq!(end, End::Replaced);
        server.abort();
    }
}
