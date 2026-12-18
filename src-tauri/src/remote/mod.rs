//! Phone companion: a small HTTP + WebSocket server that lets an allowed
//! device (see `access`) drive this running Arkadia.
//!
//! The desktop window stays the brain. It publishes a display-ready snapshot
//! of its projects, tabs and badges (`remote_publish_state`); the phone reads
//! that, watches one pane's frames and types into it through the same PTY
//! commands the desktop uses. Actions that change the desktop's own state
//! (new tab, toolbar button, account…) are relayed to the window as a
//! `remote-action` event; it answers with `remote_reply`.

pub(crate) mod access;
pub(crate) mod client;
pub(crate) mod mac;
pub(crate) mod mac_presence;
pub(crate) mod pc1;
pub(crate) mod pc1_presence;
pub(crate) mod peer;
pub(crate) mod peer_client;
pub(crate) mod peer_link;
pub(crate) mod phone;
pub(crate) mod presence;
mod server;
pub(crate) mod touch;
pub(crate) mod upload;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::extract::ws::Message;
use parking_lot::Mutex;
use tauri::{AppHandle, State};
use tokio::sync::{mpsc, watch};

use crate::terminal::RenderPayload;

/// Loopback port the server binds; `tailscale serve` proxies HTTPS to it. A
/// debug build uses its own so `tauri dev` can run beside the daily instance.
pub const PORT: u16 = if cfg!(debug_assertions) { 47601 } else { 47600 };

type Latest = watch::Sender<Option<Arc<str>>>;

/// A connected phone's chat: the one it shows, and the queue of its events.
/// Unbounded: a chat's events build its state, none may be dropped, and the
/// chat servers' reader must never wait on a slow phone.
struct PhoneChat {
    chat: Option<String>,
    out: mpsc::UnboundedSender<Message>,
}

/// What `chat_line` reads of a chat server's line: the rest is the phone's.
#[derive(serde::Deserialize)]
struct ChatHead {
    #[serde(rename = "chatId")]
    chat_id: Option<String>,
    to: Option<String>,
}

/// Prefix of `to` on a line for one phone (`chat-server/server.ts` `emit`).
const PHONE_PREFIX: &str = "phone:";

fn chat_message(line: &str) -> Message {
    Message::Text(format!(r#"{{"t":"chat","event":{line}}}"#).into())
}

/// Latest-value channels between the app and the connected phones (the
/// desktop snapshot, the frames of each watched pane), each phone's outbox
/// for the window's replies, and the chat each phone shows.
pub struct RemoteHub {
    state: Latest,
    /// What the phones see: `state`, with the Mac's tabs while its link is
    /// open (pc1 only, `refresh_phone_state`). No Mac: the very same value.
    phone_state: Latest,
    /// One `refresh_phone_state` at a time, so the last one reads the latest
    /// of both snapshots.
    phone_merge: Mutex<()>,
    frames: Mutex<HashMap<String, Latest>>,
    clients: Mutex<HashMap<u64, mpsc::Sender<Message>>>,
    chats: Mutex<HashMap<u64, PhoneChat>>,
    next_client: AtomicU64,
    /// The Mac's own Arkadia, linked as a peer (`peer_link`); on the Mac,
    /// pc1.
    pub(crate) peer: peer_link::PeerLink,
    /// The Mac only: the link to pc1's queue for the chat lines addressed
    /// to it (`peer_link::PEER_TARGET`), while it is open (`peer_client`).
    peer_chat: Mutex<Option<mpsc::UnboundedSender<Message>>>,
}

impl Default for RemoteHub {
    fn default() -> Self {
        Self {
            state: watch::channel(None).0,
            phone_state: watch::channel(None).0,
            phone_merge: Mutex::default(),
            frames: Mutex::default(),
            clients: Mutex::default(),
            chats: Mutex::default(),
            next_client: AtomicU64::new(1),
            peer: peer_link::PeerLink::default(),
            peer_chat: Mutex::default(),
        }
    }
}

impl RemoteHub {
    /// Hands a pane's fresh frame to the phones watching it. Costs one map
    /// lookup when nobody watches; serializes only when someone does.
    pub fn publish_frame(&self, payload: &RenderPayload) {
        let frames = self.frames.lock();
        let Some(tx) = frames.get(&payload.session_id) else {
            return;
        };
        if tx.receiver_count() == 0 {
            return;
        }
        if let Ok(json) = serde_json::to_string(payload) {
            tx.send_replace(Some(json.into()));
        }
    }

    /// A Mac event (pc1): a frame to the phones that show its pane, and the
    /// `peer-event` payload for pc1's page when the page shows it
    /// (`PeerLink::relay_event`). The payload is the Mac's `RenderPayload`
    /// JSON, checked there; its pane is the Mac's, never one of pc1's.
    pub(crate) fn relay_peer_event(
        &self,
        session: u64,
        name: &str,
        payload: &str,
    ) -> Option<String> {
        let relayed = self.peer.relay_event(session, name, payload);
        if let Some(pane) = relayed.phone_frame {
            let frames = self.frames.lock();
            if let Some(tx) = frames.get(&pane).filter(|tx| tx.receiver_count() > 0) {
                tx.send_replace(Some(payload.into()));
            }
        }
        if let Some(line) = relayed.phone_chat {
            self.relay_mac_chat_line(line);
        }
        relayed.page
    }

    /// A Mac chat's line to the phones it is for, each only while it shows
    /// that chat (or, for a chat server's end, a Mac chat).
    fn relay_mac_chat_line(&self, line: peer_link::PhoneLine) {
        use peer_link::PhoneLine;
        let chats = self.chats.lock();
        match line {
            PhoneLine::Shown { chat, line } => {
                for phone in chats.values() {
                    if phone.chat.as_deref() == Some(chat.as_str()) {
                        let _ = phone.out.send(chat_message(&line));
                    }
                }
            }
            PhoneLine::One { client, chat, line } => {
                let phone = chats.get(&client);
                if let Some(phone) = phone.filter(|p| p.chat.as_deref() == Some(chat.as_str())) {
                    let _ = phone.out.send(chat_message(&line));
                }
            }
            PhoneLine::ServerExit { line } => {
                for phone in chats.values() {
                    if phone.chat.as_deref().is_some_and(|c| self.peer.owns(c)) {
                        let _ = phone.out.send(chat_message(&line));
                    }
                }
            }
        }
    }

    /// Whether a connected phone shows `pane` right now.
    pub fn is_watching(&self, pane: &str) -> bool {
        self.frames
            .lock()
            .get(pane)
            .is_some_and(|tx| tx.receiver_count() > 0)
    }

    fn watch_frames(&self, pane: &str) -> watch::Receiver<Option<Arc<str>>> {
        let mut frames = self.frames.lock();
        frames.retain(|_, tx| tx.receiver_count() > 0);
        frames
            .entry(pane.to_string())
            .or_insert_with(|| watch::channel(None).0)
            .subscribe()
    }

    /// The desktop's latest snapshot, if it published one.
    fn snapshot(&self) -> Option<Arc<str>> {
        self.state.borrow().clone()
    }

    fn watch_state(&self) -> watch::Receiver<Option<Arc<str>>> {
        self.state.subscribe()
    }

    /// The snapshot a phone session follows (`phone_state`).
    fn watch_phone_state(&self) -> watch::Receiver<Option<Arc<str>>> {
        self.phone_state.subscribe()
    }

    /// Builds the phones' snapshot again: after pc1's page published, and
    /// when the Mac's link opens, sends its snapshot or closes. pc1's own,
    /// unchanged, while no Mac tab is to be seen (`PeerLink::phone_projects`).
    pub(crate) fn refresh_phone_state(&self) {
        let _one = self.phone_merge.lock();
        let own = self.state.borrow().clone();
        let next = match (own, self.peer.phone_projects()) {
            (Some(own), Some(mac)) => Some(
                peer_link::merge_for_phone(&own, &mac)
                    .map(Arc::from)
                    .unwrap_or(own),
            ),
            (own, _) => own,
        };
        self.phone_state.send_if_modified(|cur| {
            if *cur == next {
                return false;
            }
            *cur = next;
            true
        });
    }

    /// Registers a connected phone's outbox; returns its id.
    fn add_client(&self, out: mpsc::Sender<Message>) -> u64 {
        let id = self.next_client.fetch_add(1, Ordering::Relaxed);
        self.clients.lock().insert(id, out);
        id
    }

    fn remove_client(&self, id: u64) {
        self.clients.lock().remove(&id);
        self.chats.lock().remove(&id);
    }

    /// A connected phone's queue for chat events (`chat_line`).
    fn add_chat_outbox(&self, client: u64, out: mpsc::UnboundedSender<Message>) {
        self.chats
            .lock()
            .insert(client, PhoneChat { chat: None, out });
    }

    /// The chat a phone shows now (`None`: none); returns the one it left.
    fn show_chat(&self, client: u64, chat: Option<String>) -> Option<String> {
        let mut chats = self.chats.lock();
        let phone = chats.get_mut(&client)?;
        std::mem::replace(&mut phone.chat, chat)
    }

    /// A line of a chat server, for the phones: an event of a chat a phone
    /// shows goes to it too, and one addressed to a phone (`to`: its replay,
    /// its own reads) to that phone alone. One addressed to a client device
    /// (`client:<n>`, `client::chat_command`) goes to that socket alone, as
    /// its relay sends a `chat-event`. Returns whether the page gets the line
    /// as well: never an addressed one, so no relay hears it either. Read
    /// only when a phone shows a chat or the line names one.
    ///
    /// On the Mac, a line addressed to pc1's link (`to: "peer"`, pc1's replay
    /// and reads, `client::peer_chat_command`, or `peer:phone:<n>`, one of
    /// pc1's phones') goes to the link alone, and nowhere while it is closed.
    pub fn chat_line(&self, line: &str) -> bool {
        // `"to":"peer` also starts `"to":"peer:phone:<n>"`.
        let addressed = line.contains(r#""to":"phone:"#)
            || line.contains(r#""to":"client:"#)
            || line.contains(r#""to":"peer"#);
        if !addressed && !self.chats.lock().values().any(|p| p.chat.is_some()) {
            return true;
        }
        let Ok(head) = serde_json::from_str::<ChatHead>(line) else {
            return true;
        };
        let chats = self.chats.lock();
        if let Some(to) = head.to {
            if to == peer_link::PEER_TARGET || to.starts_with(peer_link::PEER_PHONE_PREFIX) {
                if let Some(link) = self.peer_chat.lock().as_ref() {
                    let _ = link.send(client::chat_event_message(line));
                }
                return false;
            }
            let socket = |prefix: &str| {
                to.strip_prefix(prefix)
                    .and_then(|id| id.parse::<u64>().ok())
                    .and_then(|id| chats.get(&id))
            };
            if let Some(phone) = socket(PHONE_PREFIX) {
                let _ = phone.out.send(chat_message(line));
            } else if let Some(client) = socket(client::CLIENT_PREFIX) {
                let _ = client.out.send(client::chat_event_message(line));
            }
            return false;
        }
        if let Some(chat) = head.chat_id {
            for phone in chats.values() {
                if phone.chat.as_deref() == Some(chat.as_str()) {
                    let _ = phone.out.send(chat_message(line));
                }
            }
        }
        true
    }

    /// A chat server stopped (`server_exit`): every phone showing a chat
    /// hears it, and opens its chat again once the page resumed it. Not one
    /// showing a Mac chat: the Mac's servers say their own end.
    pub fn chat_server_exit(&self, line: &str) {
        for phone in self.chats.lock().values() {
            if phone
                .chat
                .as_deref()
                .is_some_and(|c| !self.peer.routes_phone_pane(c))
            {
                let _ = phone.out.send(chat_message(line));
            }
        }
    }

    /// Tells every connected phone about a desktop event (the modern view
    /// re-reads its conversation on `agent-state-changed`, as on the desktop).
    pub fn broadcast_event(&self, name: &str, payload: &impl serde::Serialize) {
        let msg = serde_json::json!({ "t": "event", "name": name, "payload": payload });
        let text = msg.to_string();
        for out in self.clients.lock().values() {
            let _ = out.try_send(Message::Text(text.clone().into()));
        }
    }
}

/// The desktop relaunched a pane under a new id (another account): a tab the
/// phone drives keeps its notifications.
#[tauri::command]
pub fn remote_pane_replaced(old_id: String, new_id: String) {
    phone::FOLLOW.replace(&old_id, &new_id);
}

/// Alexis wrote in a chat on the PC (a message, an answer, a stop): a chat the
/// phone drove goes back to the PC, as a terminal does on a key (`send_input`).
#[tauri::command]
pub fn remote_desktop_chat_input(pane: String) {
    phone::FOLLOW.desktop_input(&pane, std::time::Instant::now());
}

/// The desktop window's snapshot (JSON built by `buildRemoteSnapshot`).
/// Sync, so snapshots land in the page's order; the phones' one is merged off
/// the main thread (`publish_state`).
#[tauri::command]
pub fn remote_publish_state(snapshot: String, hub: State<'_, Arc<RemoteHub>>) {
    publish_state(hub.inner(), snapshot);
}

/// Keeps pc1's snapshot, then builds the phones' again on a blocking thread:
/// with the Mac linked it parses both snapshots and may wait on `phone_merge`,
/// held by a session. Each run reads the latest of both, so the last one
/// leaves the phones the latest merge, whatever their order.
fn publish_state(hub: &Arc<RemoteHub>, snapshot: String) {
    let changed = hub.state.send_if_modified(|cur| {
        if cur.as_deref() == Some(snapshot.as_str()) {
            return false;
        }
        *cur = Some(snapshot.into());
        true
    });
    if changed {
        refresh_phone_state_later(hub);
    }
}

/// `refresh_phone_state` on a blocking thread: it parses both snapshots and
/// may wait on `phone_merge`, never on a socket's loop nor the main thread.
fn refresh_phone_state_later(hub: &Arc<RemoteHub>) {
    let hub = hub.clone();
    tauri::async_runtime::spawn_blocking(move || hub.refresh_phone_state());
}

/// The window's answer to a relayed action (`remote-action`), for the phone
/// that sent it. A phone gone meanwhile is simply not answered.
#[tauri::command]
pub fn remote_reply(
    client: u64,
    id: u64,
    result: serde_json::Value,
    hub: State<'_, Arc<RemoteHub>>,
) {
    let out = hub.clients.lock().get(&client).cloned();
    if let Some(out) = out {
        let msg = serde_json::json!({ "t": "reply", "id": id, "result": result });
        let _ = out.try_send(Message::Text(msg.to_string().into()));
    }
}

/// Keeps a listening socket out of the programs we start. Windows hands every
/// inheritable handle to a child started the usual way (and mio's sockets
/// are inheritable): a long-lived child, such as the gate, would then hold our
/// port after we exit, accepting connections nobody answers.
pub(crate) fn keep_to_self(listener: &tokio::net::TcpListener) {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawSocket;
        use windows::Win32::Foundation::{
            SetHandleInformation, HANDLE, HANDLE_FLAGS, HANDLE_FLAG_INHERIT,
        };
        let handle = HANDLE(listener.as_raw_socket() as *mut core::ffi::c_void);
        // SAFETY: the socket handle is valid for the listener's lifetime.
        let _ = unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0)) };
    }
    #[cfg(not(windows))]
    let _ = listener;
}

/// Starts the allowlist refresh and the server. Call once from `setup`.
pub fn spawn(app: AppHandle, hub: Arc<RemoteHub>) {
    // The Mac's link to pc1, when its config says where pc1 is.
    #[cfg(target_os = "macos")]
    peer_client::spawn(app.clone(), hub.clone());
    let access = Arc::new(access::Access::default());
    access.spawn_refresh();
    tauri::async_runtime::spawn(server::serve(app, hub, access));
}

#[cfg(test)]
mod tests {
    #[cfg(windows)]
    use super::keep_to_self;
    use super::{publish_state, RemoteHub};
    use axum::extract::ws::Message;
    use std::sync::Arc;
    use tokio::sync::mpsc;

    fn texts(rx: &mut mpsc::UnboundedReceiver<Message>) -> Vec<String> {
        let mut out = Vec::new();
        while let Ok(Message::Text(t)) = rx.try_recv() {
            out.push(t.to_string());
        }
        out
    }

    /// A chat's events reach the phone that shows it; a phone's own replay
    /// reaches that phone alone, never the page nor another phone.
    #[test]
    fn chat_lines_go_to_the_phone_that_shows_the_chat() {
        let hub = RemoteHub::default();
        let (a_tx, mut a) = mpsc::unbounded_channel();
        let (b_tx, mut b) = mpsc::unbounded_channel();
        hub.add_chat_outbox(1, a_tx);
        hub.add_chat_outbox(2, b_tx);
        let live = r#"{"type":"sdk","chatId":"c1","message":{"type":"assistant"}}"#;
        // No phone shows a chat: the page alone, nothing read.
        assert!(hub.chat_line(live));
        assert!(texts(&mut a).is_empty());

        hub.show_chat(1, Some("c1".into()));
        hub.show_chat(2, Some("c2".into()));
        assert!(hub.chat_line(live), "the page still gets it");
        assert_eq!(texts(&mut a), [format!(r#"{{"t":"chat","event":{live}}}"#)]);
        assert!(texts(&mut b).is_empty(), "phone 2 shows another chat");

        let replay = r#"{"type":"attached","chatId":"c1","to":"phone:2"}"#;
        assert!(!hub.chat_line(replay), "never the page");
        assert!(texts(&mut a).is_empty(), "phone 1 shows c1 but didn't ask");
        assert_eq!(texts(&mut b).len(), 1);

        // A `to` nested in a tool's input is no address.
        let nested = r#"{"type":"sdk","chatId":"c1","message":{"input":{"to":"phone:2"}}}"#;
        assert!(hub.chat_line(nested));
        assert_eq!(texts(&mut a).len(), 1);
        assert!(texts(&mut b).is_empty());

        // Left the chat: nothing more.
        assert_eq!(hub.show_chat(1, None).as_deref(), Some("c1"));
        assert!(hub.chat_line(live));
        assert!(texts(&mut a).is_empty());
    }

    /// A client's replay (`client:<n>`) reaches that socket alone, as the
    /// `chat-event` its relay sends, never the page (so no other relay) nor
    /// a phone, even with no phone showing a chat.
    #[test]
    fn a_client_s_replay_goes_to_that_client_alone() {
        let hub = RemoteHub::default();
        let (a_tx, mut a) = mpsc::unbounded_channel();
        let (b_tx, mut b) = mpsc::unbounded_channel();
        hub.add_chat_outbox(1, a_tx);
        hub.add_chat_outbox(2, b_tx);
        let replay = r#"{"type":"attached","chatId":"c1","to":"client:2"}"#;
        assert!(!hub.chat_line(replay), "never the page");
        assert!(texts(&mut a).is_empty());
        let got = texts(&mut b);
        assert_eq!(got.len(), 1);
        let msg: serde_json::Value = serde_json::from_str(&got[0]).unwrap();
        assert_eq!(msg["t"], "event");
        assert_eq!(msg["name"], "chat-event");
        assert_eq!(msg["payload"], replay);
        // Its socket gone: nobody, still not the page.
        hub.remove_client(2);
        assert!(!hub.chat_line(replay));
        assert!(texts(&mut a).is_empty());
    }

    /// On the Mac, pc1's replay and reads (`to: "peer"`) go to the link
    /// alone, never the page, and nowhere while it is closed.
    #[test]
    fn a_line_for_pc1_goes_to_the_mac_s_link_alone() {
        let hub = RemoteHub::default();
        let (phone_tx, mut phone) = mpsc::unbounded_channel();
        hub.add_chat_outbox(1, phone_tx);
        hub.show_chat(1, Some("c1".into()));
        let replay = r#"{"type":"attached","chatId":"c1","to":"peer"}"#;
        assert!(!hub.chat_line(replay), "never the page, link closed");
        let (link_tx, mut link) = mpsc::unbounded_channel();
        *hub.peer_chat.lock() = Some(link_tx);
        assert!(!hub.chat_line(replay), "never the page");
        let got = texts(&mut link);
        assert_eq!(got.len(), 1);
        let msg: serde_json::Value = serde_json::from_str(&got[0]).unwrap();
        assert_eq!(
            (msg["t"].as_str(), msg["name"].as_str()),
            (Some("event"), Some("chat-event"))
        );
        assert_eq!(msg["payload"], replay);
        assert!(
            texts(&mut phone).is_empty(),
            "the phone showing c1 didn't ask"
        );
    }

    /// No Mac: the phone sees pc1's very snapshot. The Mac linked: its tabs
    /// too, gone with the link; pc1's own snapshot never carries them.
    #[test]
    fn the_phone_sees_the_mac_s_tabs_only_while_the_link_is_up() {
        use super::peer_link::{PeerLink, Side};
        let hub = RemoteHub {
            peer: PeerLink::new(Side::Pc1),
            ..RemoteHub::default()
        };
        let publish = |s: &str| {
            hub.state.send_replace(Some(s.into()));
            hub.refresh_phone_state();
        };
        let same = |hub: &RemoteHub| {
            let (own, phone) = (hub.state.borrow().clone(), hub.phone_state.borrow().clone());
            own.zip(phone).is_some_and(|(a, b)| Arc::ptr_eq(&a, &b))
        };
        let own = r#"{"active":[{"id":"proj-1","tabs":[]}],"groups":[]}"#;
        publish(own);
        assert!(same(&hub), "pc1 unchanged without a Mac");
        let (out, _link) = tokio::sync::mpsc::channel(64);
        hub.peer.open(1, out);
        hub.refresh_phone_state();
        assert!(same(&hub), "nothing before the Mac's snapshot");
        let mac = serde_json::json!({"active": [{"id": "proj-1", "tabs": [
            {"id": "tab-mac-1", "panes": [{"id": "mac-pane", "chatPane": {}}]},
        ]}]});
        hub.peer.receive_state(1, &mac, Some(own)).unwrap();
        hub.refresh_phone_state();
        let phone = hub.phone_state.borrow().clone().unwrap();
        let phone: serde_json::Value = serde_json::from_str(&phone).unwrap();
        assert_eq!(phone["active"][0]["tabs"][0]["host"], "mac");
        assert!(phone["active"][0]["tabs"][0]["panes"][0]
            .get("chatPane")
            .is_none());
        assert!(!hub.snapshot().unwrap().contains("tab-mac-1"), "pc1's own");
        // pc1 publishes again: the Mac's tabs stay with it.
        publish(r#"{"active":[{"id":"proj-1","tabs":[{"id":"tab-1"}]}],"groups":[]}"#);
        assert!(hub
            .phone_state
            .borrow()
            .as_deref()
            .unwrap()
            .contains("tab-mac-1"));
        hub.peer.close(1);
        hub.refresh_phone_state();
        assert!(same(&hub), "gone with the link");
    }

    /// The command keeps pc1's snapshot at once and leaves the phones' merge
    /// to another thread: held `phone_merge` (a session merging) never holds
    /// it, and the merge lands once released.
    #[test]
    fn publishing_never_waits_for_the_phones_merge() {
        use super::peer_link::{PeerLink, Side};
        let hub = Arc::new(RemoteHub {
            peer: PeerLink::new(Side::Pc1),
            ..RemoteHub::default()
        });
        let (out, _link) = tokio::sync::mpsc::channel(64);
        hub.peer.open(1, out);
        let mac = serde_json::json!({"active": [{"id": "proj-1", "tabs": [
            {"id": "tab-mac-1", "panes": [{"id": "mac-pane"}]},
        ]}]});
        hub.peer.receive_state(1, &mac, None).unwrap();
        let own = r#"{"active":[{"id":"proj-1","tabs":[]}],"groups":[]}"#;
        let held = hub.phone_merge.lock();
        publish_state(&hub, own.into());
        assert_eq!(hub.snapshot().as_deref(), Some(own), "kept at once");
        assert!(hub.phone_state.borrow().is_none(), "merged later");
        drop(held);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !hub
            .phone_state
            .borrow()
            .as_deref()
            .is_some_and(|s| s.contains("tab-mac-1"))
        {
            assert!(
                std::time::Instant::now() < deadline,
                "the merge never landed"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    /// The 11/10 bug: the gate, started by Arkadia, kept Arkadia's port after
    /// it closed, so the next Arkadia could not serve the phone.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_program_we_start_does_not_keep_our_port() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        keep_to_self(&listener);
        let mut child = std::process::Command::new("ping")
            .args(["-n", "6", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        drop(listener);
        let rebound = tokio::net::TcpListener::bind(addr).await;
        let _ = child.kill();
        assert!(rebound.is_ok(), "the child still holds {addr}");
    }
}
