//! Client devices (`clientDevices` in `remote.json`): an Arkadia client, the
//! Mac, that reuses the desktop components and sends their Tauri calls over
//! the socket. The main window stays the brain; a client only displays and
//! acts on what the brain already has.
//!
//! A relayed command runs as a real Tauri command, through the app's own
//! handler (`artifact_view::guard` included), as if a hidden webview labelled
//! `CLIENT_LABEL` had called it. That webview loads nothing: it only gives the
//! commands their caller, so per-webview state (`set_shown_panes`) stays apart
//! from `main`. Only `COMMANDS` run and only `EVENTS` are heard; both lists
//! fail closed.

use std::collections::HashMap;
use std::path::{Component, Path};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message};
use base64::Engine as _;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::Value;
use tauri::ipc::{CallbackFn, InvokeBody, InvokeError, InvokeResponse, InvokeResponseBody};
use tauri::webview::InvokeRequest;
use tauri::{
    AppHandle, EventId, Listener, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tokio::sync::{mpsc, Notify};

use super::ChatHead;
use crate::pane_viewers::PaneViewers;

/// Label of the hidden webview the relayed commands run as.
pub const CLIENT_LABEL: &str = "client";

/// Label of the hidden webview the Mac's own Arkadia runs its commands as
/// (its peer link, `peer_link`): its own panes shown, apart from the thin
/// client's, so both sessions live side by side.
pub const PEER_LABEL: &str = "peer";

/// Which hidden webview a client session runs as, and which turn it takes:
/// the thin client page (`client.html`) and the Mac's peer link each hold
/// one session at a time, and never cut each other's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Seat {
    Client,
    Peer,
}

impl Seat {
    pub fn label(self) -> &'static str {
        match self {
            Seat::Client => CLIENT_LABEL,
            Seat::Peer => PEER_LABEL,
        }
    }

    fn slot(self) -> &'static Mutex<Option<Holder>> {
        match self {
            Seat::Client => &CLIENT_SEAT,
            Seat::Peer => &PEER_SEAT,
        }
    }
}

/// What that webview shows: nothing that could call a command.
const BLANK: &str = "about:blank";

/// Commands a client may run: pc1's own state, read or acted on in panes the
/// brain already opened. Never one that opens or closes a pane (the brain
/// does it, through `action`), touches a window or the OS of pc1 (artifact,
/// Chrome, popups, PiP, dictation, `open_path`, `run_detached`), writes a
/// durable file (the reminders folder's own, by a valid id, aside), a
/// plugin's, or a `remote_*` one, nor one whose setting is
/// all of pc1's (`set_scrollback_cap`: every live pane; the session index's
/// `warm_session_index`, which writes it to disk, and
/// `release_session_index`, which frees it under the brain's feet: the
/// search loads it on its own, and its idle watchdog frees it). Two
/// exceptions, as the desktop's « Comptes » menu does them:
/// `credits_refresh` reads the Console in a hidden webview, a minute apart
/// at most whoever asks (`credits::MIN_GAP_MS`), and `local_model_stop`
/// stops only the local model's server Arkadia started. An account's login,
/// add, removal and the Console's sign-in (`credits_console_login`) stay
/// the desktop's: they open windows or run `claude` on pc1. One more, the
/// Mac's own word: `chrome_mac_report` writes the registry of the Mac's
/// Chrome browsers and the accounts' pairing with them (`chrome_pairing`),
/// from lowercase UUIDs only, and refuses any caller but this webview and
/// the peer link's (`PEER_LABEL`).
///
/// A relayed `send_input` is a key at the PC (`FOLLOW.desktop_input`): the
/// pane goes back to the PC and the iPhone stays quiet while the Mac is
/// used. Intended.
pub const COMMANDS: &[&str] = &[
    // Terminals the brain opened.
    "send_input",
    "resize_terminal",
    "scroll_terminal",
    "search_terminal",
    "get_text_range",
    "send_mouse_event",
    "request_render",
    "list_live_panes",
    "get_font_data",
    "resolve_path_in_pane",
    "path_exists",
    "set_shown_panes",
    "messages_only_get",
    "messages_only_set",
    // Chats (`check_chat_command`) and conversations.
    "chat_command",
    "read_conversation",
    "read_last_code_block",
    "read_image_bytes",
    "photo_thumbnail",
    "pane_session_id",
    "pane_resume_cwd",
    "session_paused_on_limit",
    // Past sessions.
    "list_claude_sessions",
    "search_claude_sessions",
    "session_passage",
    // A transcript of the projects folder only (`check_invoke`).
    "session_preview",
    // Reminders: reads, a claim that opens nothing (`check_invoke`), and the
    // edits that only rewrite a file of the reminders folder, by an id Rust
    // checks (`valid_id`). Launching stays the brain's (`reminderLaunch`):
    // `reminder_unclaim` and `reminder_note_pane` are part of a launch.
    "reminders_list",
    "reminders_history",
    "reminder_find_session",
    "reminder_claim",
    "reminder_set_at",
    "reminder_set_repeat",
    "reminder_requeue",
    // Accounts, credits, the local model's card, files. Choosing an account
    // or renaming it goes through the brain's `action` (`setAccount`,
    // `updateAccount`).
    "accounts_state",
    "credits_state",
    "credits_refresh",
    "local_model_state",
    "local_model_stop",
    "list_recent_files",
    // The Chrome of Claude's profiles on the Mac, signed in to which account.
    "chrome_mac_report",
];

/// Events a client may hear.
pub const EVENTS: &[&str] = &[
    FRAME_EVENT,
    "terminal-closed",
    "terminal-cwd",
    "terminal-bell",
    CHAT_EVENT,
    "agent-state-changed",
    "claude-quota-hit",
    "reminders-changed",
    "recent-files-changed",
    "local-model-state",
    "pane-background",
    "artifact-open-request",
    // Claude's finish or question while Alexis is in front of the Mac.
    super::mac::NOTIFICATION_EVENT,
    // An account Alexis needs on the Mac's Chrome, without a profile there.
    crate::chrome_pairing::MAC_SETUP_EVENT,
];

/// Events only the unified Mac app's peer link may hear (`Seat::Peer`),
/// never the thin client page: who sets a profile of Claude's Chrome up on
/// the Mac (one app, `chrome_pairing::setup_event`), and the browser pc1
/// wants each account on, for the Mac's own accounts.
pub const PEER_EVENTS: &[&str] = &[
    crate::chrome_pairing::LINK_SETUP_EVENT,
    crate::chrome_pairing::LINK_PAIRING_EVENT,
];

/// Whether a session of `seat` may hear `name`.
pub fn seat_may_hear(seat: Seat, name: &str) -> bool {
    event_allowed(name) || (seat == Seat::Peer && PEER_EVENTS.contains(&name))
}

const FRAME_EVENT: &str = "terminal-render";
const CHAT_EVENT: &str = "chat-event";

/// Floor between two frames of one pane sent to a client, as for the phone.
const FRAME_GAP: Duration = Duration::from_millis(33);

/// `to` of what one client socket alone gets (`RemoteHub::chat_line`), as
/// `phone:<client>` is a phone's.
pub const CLIENT_PREFIX: &str = "client:";

pub fn client_target(client: u64) -> String {
    format!("{CLIENT_PREFIX}{client}")
}

/// Chat commands a client may send, by `type`, on the model of the phone's
/// (`phoneChatCommand`): what the desktop chat pane sends to show and drive a
/// chat the brain runs. The rest is refused, unknown types included: `start`
/// is rewritten (`chat_command`), `close`, `relaunch` (/resume, /rewind),
/// `restore_code`, `mcp_action`, `reload_plugins` and the /resume and
/// /rewind lists go through the brain's `action` as for the phone,
/// `visual_open` (a file and an explorer on pc1), `visual_report` (the
/// brain's page checks visuals), `phone_replay`, `sleep`, `sleep_after` (the
/// whole server's), `artifact_reply` and `history` (sent by no chat pane).
/// `wake` stays: the pane sends it for a key typed in a chat asleep.
///
/// The user acting in the chat, as from the phone.
pub(super) const CHAT_DOING: &[&str] = &[
    "send",
    "interrupt",
    "answer",
    "set_mode",
    "set_model",
    "set_effort",
    "background",
    "stop_task",
    "cancel_queued",
    "wake",
    "bash",
    "bash_stop",
    "elicit_answer",
];

/// Reads whose answer only this client needs: addressed to it (`to`), never
/// replayed on pc1's column nor the phones.
pub(super) const CHAT_READS: &[&str] = &[
    "older",
    "task_output",
    "agent_history",
    "visual_html",
    "context_detail",
];

/// Asks whose answer is everyone's (the MCP servers' state, the branch).
const CHAT_SHARED: &[&str] = &["mcp_status", "refresh_branch"];

/// Whether a client may run `cmd` with `args`, and the args it runs with.
/// `snapshot` is the brain's latest one (`remote_publish_state`), `client`
/// the socket's id in the hub.
pub fn check_invoke(
    cmd: &str,
    args: &Value,
    snapshot: Option<&str>,
    client: u64,
) -> Result<Value, String> {
    if !COMMANDS.contains(&cmd) {
        return Err(format!("{cmd} is not open to a client"));
    }
    match cmd {
        "chat_command" => chat_command(&args["command"], snapshot, client_target(client)),
        // A launch opens a chat (`launchReminder`): the brain's job. Missing
        // `outcome` is a launch too (`Outcome::default`).
        "reminder_claim" => match args["outcome"].as_str() {
            Some("dismissed" | "stopped") => Ok(args.clone()),
            _ => Err("only the desktop window launches a reminder".into()),
        },
        // `session_preview` opens any local file it is given: a client only
        // reads the transcripts the sessions list gave it.
        "session_preview" => {
            let path = args["path"].as_str().unwrap_or_default();
            match crate::sessions::projects_root() {
                Some(root) if is_session_transcript(&root, path) => Ok(args.clone()),
                _ => Err("session_preview: not a session transcript".into()),
            }
        }
        _ => Ok(args.clone()),
    }
}

/// Whether `path` is exactly `<root>/<folder>/<name>.jsonl`, as the sessions
/// list gives it (`sessions::transcript_paths`): no `.` nor `..` anywhere
/// (read raw: `Path::components` drops a `.`), no `:` past the root (a
/// Windows stream of another file), nothing deeper (sub-agents' transcripts).
fn is_session_transcript(root: &Path, path: &str) -> bool {
    if path
        .split(['/', '\\'])
        .any(|part| part == "." || part == "..")
    {
        return false;
    }
    let Ok(rest) = Path::new(path).strip_prefix(root) else {
        return false;
    };
    let parts: Vec<Component> = rest.components().collect();
    let [Component::Normal(folder), Component::Normal(name)] = parts.as_slice() else {
        return false;
    };
    let (Some(folder), Some(name)) = (folder.to_str(), name.to_str()) else {
        return false;
    };
    !folder.contains(':')
        && !name.contains(':')
        && name.len() > ".jsonl".len()
        && name.ends_with(".jsonl")
}

/// A client's chat command as it runs: only for a chat pane of the brain's
/// snapshot, on the account the snapshot gives it (never the client's: a
/// stale one would make another account's server run a second Claude for
/// the pane), and never addressed by the client itself (`to`).
///
/// `start` (the chat pane sends it on mount) never goes as is: it would
/// replay the chat to pc1's column and the phones, or start a chat the brain
/// closed. It becomes a replay to this client alone (`phone_replay`, which
/// never starts a chat server, `chat.rs` `starts_server`). A chat not running
/// on pc1 is left so: its server gone, the invoke fails with `SERVER_GONE`;
/// a server without that chat answers `closed`. Either way the page shows
/// it ended, and a « Reprendre » goes through the brain (`chatOpen` with
/// `restart`, the phone's action).
fn chat_command(command: &Value, snapshot: Option<&str>, to: String) -> Result<Value, String> {
    let kind = command["type"]
        .as_str()
        .ok_or("chat command without a type")?;
    if !chat_kind_allowed(kind) {
        return Err(format!(
            "chat command {kind}: only the desktop window sends it"
        ));
    }
    if command.get("to").is_some() {
        return Err("a client's chat command names no recipient".into());
    }
    let chat_id = command["chatId"]
        .as_str()
        .ok_or("chat command without a chat")?;
    let pane = snapshot
        .and_then(|s| chat_pane(s, chat_id))
        .ok_or("not a chat pane of the desktop window")?;
    let mut command = command.clone();
    if kind == "start" {
        command = serde_json::json!({ "type": "phone_replay", "chatId": chat_id, "to": to });
    } else if CHAT_READS.contains(&kind) {
        command["to"] = Value::from(to);
        // A subagent's conversation is read in the chat's folder, which only
        // the desktop knows, as for the phone.
        if kind == "agent_history" {
            let cwd = pane.cwd.ok_or("chat pane without a folder")?;
            command["cwd"] = Value::from(cwd);
        }
    }
    Ok(serde_json::json!({ "accountId": pane.account, "command": command }))
}

/// pc1's chat command on a chat of the Mac (`peer_client`), already checked
/// by `peer_link::check_invoke`: rewritten as a client's is, on the account
/// the Mac's own snapshot gives the chat, its replay and reads addressed to
/// the link (`peer_link::PEER_TARGET`, `RemoteHub::chat_line`), or to pc1's
/// phone `phone` (`peer:phone:<n>`), which pc1 forwards to it alone.
pub(super) fn peer_chat_command(
    command: &Value,
    snapshot: Option<&str>,
    phone: Option<u64>,
) -> Result<Value, String> {
    chat_command(command, snapshot, super::peer_link::peer_target(phone))
}

/// Whether a chat pane may send a chat command of `kind` from another
/// machine (a client device here, pc1 to the Mac's chats: `peer_link`).
pub(super) fn chat_kind_allowed(kind: &str) -> bool {
    kind == "start"
        || [CHAT_DOING, CHAT_READS, CHAT_SHARED]
            .iter()
            .any(|list| list.contains(&kind))
}

/// What the relay reads of a chat pane in the snapshot.
#[derive(Debug, PartialEq)]
struct SnapshotChat {
    /// `chatAccount`: `None` for the main account.
    account: Option<String>,
    cwd: Option<String>,
}

/// The snapshot's (`RemoteSnapshot`) chat pane `chat_id`, in the active
/// projects or the grouped ones. One without `chatAccount` is refused: its
/// account would be a guess.
fn chat_pane(snapshot: &str, chat_id: &str) -> Option<SnapshotChat> {
    let s = serde_json::from_str::<Value>(snapshot).ok()?;
    let list = |v: &Value| v.as_array().cloned().unwrap_or_default();
    let grouped = list(&s["groups"])
        .into_iter()
        .flat_map(|g| list(&g["projects"]));
    let pane = list(&s["active"])
        .into_iter()
        .chain(grouped)
        .flat_map(|p| list(&p["tabs"]))
        .flat_map(|t| list(&t["panes"]))
        .find(|pane| {
            pane["id"].as_str() == Some(chat_id) && pane["chat"].as_bool() == Some(true)
        })?;
    let account = match pane.get("chatAccount")? {
        Value::Null => None,
        Value::String(a) => Some(a.clone()),
        _ => return None,
    };
    Some(SnapshotChat {
        account,
        cwd: pane["cwd"].as_str().map(str::to_owned),
    })
}

pub fn event_allowed(name: &str) -> bool {
    EVENTS.contains(&name)
}

/// Whether a `chat-event` payload (the chat server's line, as a JSON string)
/// goes to a client. A line addressed to someone (`to`: a phone's replay, its
/// own reads, or a `client:<n>` line for another socket) never does; an
/// unreadable one neither. A safety belt: `RemoteHub::chat_line` keeps every
/// addressed line off the page, so no `chat-event` carries one today.
pub fn forward_chat_event(payload: &str) -> bool {
    let Ok(line) = serde_json::from_str::<String>(payload) else {
        return false;
    };
    if !line.contains(r#""to":"#) {
        return true;
    }
    serde_json::from_str::<ChatHead>(&line).is_ok_and(|head| head.to.is_none())
}

#[derive(Deserialize)]
struct FrameHead {
    session_id: String,
}

/// The pane of a `terminal-render` payload. `RenderPayload` writes
/// `session_id` first: a frame (~100 KB) is not read whole for it.
pub(super) fn frame_pane(payload: &str) -> Option<String> {
    if let Some(rest) = payload.strip_prefix(r#"{"session_id":""#) {
        if let Some(id) = rest.split('"').next().filter(|id| !id.contains('\\')) {
            return Some(id.to_string());
        }
    }
    serde_json::from_str::<FrameHead>(payload)
        .ok()
        .map(|h| h.session_id)
}

/// The latest frame of each pane a client shows, sent at most once per
/// `FRAME_GAP` per pane. A frame that arrives meanwhile replaces the waiting
/// one: on a slow link the client skips pictures, never falls behind.
#[derive(Default)]
pub struct FrameCoalescer {
    panes: HashMap<String, Slot>,
}

#[derive(Default)]
struct Slot {
    pending: Option<Arc<str>>,
    sent_at: Option<Instant>,
}

impl FrameCoalescer {
    pub fn push(&mut self, pane: String, frame: Arc<str>) {
        self.panes.entry(pane).or_default().pending = Some(frame);
    }

    /// The frames due at `now` of the panes still `shown`, and when the next
    /// waiting one falls due.
    pub fn take_due(
        &mut self,
        now: Instant,
        shown: impl Fn(&str) -> bool,
    ) -> (Vec<Arc<str>>, Option<Instant>) {
        self.panes.retain(|pane, _| shown(pane));
        let mut due = Vec::new();
        let mut next: Option<Instant> = None;
        for slot in self.panes.values_mut() {
            let Some(frame) = slot.pending.take() else {
                continue;
            };
            let ready_at = slot.sent_at.map_or(now, |t| t + FRAME_GAP);
            if ready_at <= now {
                due.push(frame);
                slot.sent_at = Some(now);
            } else {
                slot.pending = Some(frame);
                next = Some(next.map_or(ready_at, |n| n.min(ready_at)));
            }
        }
        (due, next)
    }
}

fn event_message(name: &str, payload: &str) -> Message {
    // `payload` is JSON already (Tauri serialized it once for every listener).
    Message::Text(
        format!(
            r#"{{"t":"event","name":{},"payload":{payload}}}"#,
            Value::from(name)
        )
        .into(),
    )
}

/// A chat server's line for one client socket alone (`client:<n>`), as its
/// relay sends a `chat-event` (`Relay::listen`).
pub(super) fn chat_event_message(line: &str) -> Message {
    event_message(CHAT_EVENT, &Value::from(line).to_string())
}

/// `t` of the answer to a client's `invoke`.
pub(super) const REPLY: &str = "reply";

/// The `reply` (or `tag`) to a relayed command. A raw body
/// (`tauri::ipc::Response`: an image, a font) travels as base64, marked
/// `"encoding":"base64"`.
fn reply_text(tag: &str, id: u64, response: InvokeResponse) -> String {
    match response {
        InvokeResponse::Ok(InvokeResponseBody::Json(json)) => {
            format!(r#"{{"t":"{tag}","id":{id},"result":{json}}}"#)
        }
        InvokeResponse::Ok(InvokeResponseBody::Raw(bytes)) => serde_json::json!({
            "t": tag,
            "id": id,
            "result": base64::engine::general_purpose::STANDARD.encode(bytes),
            "encoding": "base64",
        })
        .to_string(),
        InvokeResponse::Err(InvokeError(e)) => {
            let message = e.as_str().map_or_else(|| e.to_string(), str::to_owned);
            serde_json::json!({ "t": tag, "id": id, "error": message }).to_string()
        }
    }
}

/// An error answer to a relayed command, as `reply_text` writes it.
pub(super) fn refusal_text(tag: &str, id: u64, error: String) -> String {
    reply_text(
        tag,
        id,
        InvokeResponse::Err(InvokeError(Value::String(error))),
    )
}

/// The client webview, created on first use. Hidden, out of the taskbar,
/// never shown. Never while the main window is gone: it would keep a closing
/// Arkadia alive (`close_with_main`). Off the main thread only (WebView2
/// deadlocks otherwise).
fn client_window(app: &AppHandle, seat: Seat) -> Result<WebviewWindow, String> {
    static BUILDING: Mutex<()> = Mutex::new(());
    let _one = BUILDING.lock();
    if let Some(window) = app.get_webview_window(seat.label()) {
        return Ok(window);
    }
    if app.get_webview_window("main").is_none() {
        return Err("the desktop window is closed".into());
    }
    let blank: Url = BLANK.parse().map_err(|e| format!("{e}"))?;
    let window = WebviewWindowBuilder::new(app, seat.label(), WebviewUrl::External(blank))
        .title("Arkadia client")
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .decorations(false)
        .inner_size(1.0, 1.0)
        .build()
        .map_err(|e| e.to_string())?;
    // `main` closed while it was built: its `close_with_main` found no client
    // window to take along, and this one would keep Arkadia alive.
    if app.get_webview_window("main").is_none() {
        let _ = window.destroy();
        return Err("the desktop window is closed".into());
    }
    Ok(window)
}

/// `main` closed for good: the client webviews go too, as the popups do.
pub fn close_with_main(app: &AppHandle) {
    for label in [CLIENT_LABEL, PEER_LABEL] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.destroy();
        }
    }
}

/// Runs a client's `invoke` as the client webview and sends its `reply`.
/// Blocking (a thread or `spawn_blocking`): a sync command runs before this
/// returns, so keystrokes keep their order; an async one only starts.
pub(super) fn invoke(
    app: &AppHandle,
    seat: Seat,
    snapshot: Option<Arc<str>>,
    client: u64,
    session: u64,
    id: u64,
    cmd: String,
    args: Value,
    out: mpsc::Sender<Message>,
) {
    let args = if args.is_null() {
        Value::Object(Default::default())
    } else {
        args
    };
    match check_invoke(&cmd, &args, snapshot.as_deref(), client) {
        Ok(args) => run_as(app, seat, session, REPLY, id, cmd, args, out),
        Err(e) => {
            let _ = out.blocking_send(Message::Text(refusal_text(REPLY, id, e).into()));
        }
    }
}

/// Runs a command already checked as `seat`'s webview and sends its answer,
/// tagged `tag` (`reply` for a client, `peerReply` for pc1 on the Mac).
/// Blocking, as `invoke`.
#[allow(clippy::too_many_arguments)]
pub(super) fn run_as(
    app: &AppHandle,
    seat: Seat,
    session: u64,
    tag: &'static str,
    id: u64,
    cmd: String,
    args: Value,
    out: mpsc::Sender<Message>,
) {
    let refuse = |e: String| {
        let _ = out.blocking_send(Message::Text(refusal_text(tag, id, e).into()));
    };
    let window = match client_window(app, seat) {
        Ok(window) => window,
        Err(e) => return refuse(e),
    };
    let Ok(url) = BLANK.parse::<Url>() else {
        return refuse("bad url".into());
    };
    let request = InvokeRequest {
        cmd,
        callback: CallbackFn(0),
        error: CallbackFn(1),
        // App commands carry no ACL here (no app manifest) and the client
        // label has no capability: plugin commands, never listed, would be
        // refused anyway.
        url,
        body: InvokeBody::Json(args),
        headers: Default::default(),
        invoke_key: app.invoke_key().to_string(),
    };
    // Checked again here, not only when the message left the queue: building
    // the webview may have taken long enough for a newer session to start,
    // and this call (a `set_shown_panes`) would overwrite its panes.
    if !is_current_session(seat, session) {
        return refuse("replaced by a newer client session".into());
    }
    let responder = out.clone();
    window.on_message(
        request,
        Box::new(move |_webview, _cmd, response, _callback, _error| {
            let text = reply_text(tag, id, response);
            tauri::async_runtime::spawn(async move {
                let _ = responder.send(Message::Text(text.into())).await;
            });
        }),
    );
}

/// The frames waiting for one client, and the wake of its sender.
#[derive(Default)]
struct Frames {
    pending: Mutex<FrameCoalescer>,
    wake: Notify,
}

/// Close code of a replaced client session (4000-4999: the app's own).
const REPLACED_CODE: u16 = 4001;

/// Ends a client session from outside its loop: a newer client session, or a
/// peer that stopped answering pings. The writer goes first: a loop stuck on
/// a full outbox (a peer gone without a FIN) gets its send refused, then
/// hears the cut.
#[derive(Clone)]
pub(super) struct Cut {
    notify: Arc<Notify>,
    writer: tokio::task::AbortHandle,
    /// The session's priority outbox, for `replace`'s last words.
    out: mpsc::Sender<Message>,
    replaced: Arc<AtomicBool>,
}

impl Cut {
    pub fn new(writer: tokio::task::AbortHandle, out: mpsc::Sender<Message>) -> Self {
        Self {
            notify: Arc::new(Notify::new()),
            writer,
            out,
            replaced: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn cut(&self) {
        self.writer.abort();
        // Kept as a permit when the loop is not waiting yet.
        self.notify.notify_one();
    }

    /// A newer client session took this one's place: its page hears it
    /// (`replaced`, then a close the writer stops after) and waits to be used
    /// again before reconnecting, or two pages would cut each other forever.
    /// The writer lives on to send them; with the outbox full (a peer that
    /// stopped reading) nothing would reach the page anyway: a plain cut.
    pub fn replace(&self) {
        let close = Message::Close(Some(CloseFrame {
            code: REPLACED_CODE,
            reason: "replaced".into(),
        }));
        let queued = self
            .out
            .try_send(Message::Text(r#"{"t":"replaced"}"#.into()))
            .and_then(|()| self.out.try_send(close))
            .is_ok();
        if !queued {
            return self.cut();
        }
        self.replaced.store(true, Ordering::Relaxed);
        self.notify.notify_one();
    }

    /// Whether `replace` ended the session: its writer gets a moment to send
    /// the last words before going.
    pub fn replaced(&self) -> bool {
        self.replaced.load(Ordering::Relaxed)
    }

    pub async fn wait(&self) {
        self.notify.notified().await;
    }
}

/// The client session in use on a seat: its turn, the page that opened it,
/// its cut.
type Holder = (u64, Option<String>, Cut);

/// The session in use on each seat. One at a time per seat: they all run as
/// the seat's webview, so a second one's `set_shown_panes` would wipe the
/// first's panes. A new socket cuts the previous one of its seat only: the
/// last one wins (the Mac's page reloaded, or a socket left half-open by a
/// network change), and the thin client and the peer link never cut each
/// other.
static CLIENT_SEAT: Mutex<Option<Holder>> = Mutex::new(None);
static PEER_SEAT: Mutex<Option<Holder>> = Mutex::new(None);

fn is_current_session(seat: Seat, session: u64) -> bool {
    seat.slot()
        .lock()
        .as_ref()
        .is_some_and(|(s, _, _)| *s == session)
}

/// Makes `session` the one in use on `seat`, `under_lock` run first (the
/// seat's panes forgotten), and returns the session it replaces.
fn claim(
    seat: Seat,
    session: u64,
    page: Option<String>,
    cut: Cut,
    under_lock: impl FnOnce(),
) -> Option<Holder> {
    let mut current = seat.slot().lock();
    under_lock();
    current.replace((session, page, cut))
}

/// `session` leaves `seat`; `under_lock` runs if it still held it (a newer
/// session's panes are left alone). Whether it held it.
fn release(seat: Seat, session: u64, under_lock: impl FnOnce()) -> bool {
    let mut current = seat.slot().lock();
    if current.as_ref().is_some_and(|(s, _, _)| *s == session) {
        *current = None;
        under_lock();
        return true;
    }
    false
}
static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

/// Whether a session opened by `previous` must be told it was replaced by one
/// from `next`: not when both come from the same page load.
fn replaced_by_other_page(previous: Option<&str>, next: Option<&str>) -> bool {
    !matches!((previous, next), (Some(a), Some(b)) if a == b)
}

/// The page id a client socket sends (`/ws?page=`), kept only when it looks
/// like one: a few letters, digits and dashes.
pub(super) fn page_id(raw: Option<String>) -> Option<String> {
    raw.filter(|id| {
        (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

/// One client session's subscriptions. Dropped with the socket: every
/// listener goes with it.
pub(super) struct Relay {
    app: AppHandle,
    seat: Seat,
    /// Its turn on its seat.
    session: u64,
    /// Unbounded: an event the client missed (a chat's) cannot be rebuilt.
    events: mpsc::UnboundedSender<Message>,
    /// The session's small frame queue, whose back-pressure paces frames.
    frames_out: mpsc::Sender<Message>,
    listening: HashMap<String, EventId>,
    frames: Option<tokio::task::JoinHandle<()>>,
}

impl Relay {
    /// The client session in use from now on: the previous one is replaced
    /// (`Cut::replace`), and the client webview starts with no pane shown.
    pub fn new(
        app: AppHandle,
        seat: Seat,
        events: mpsc::UnboundedSender<Message>,
        frames_out: mpsc::Sender<Message>,
        cut: Cut,
        page: Option<String>,
    ) -> Self {
        let session = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
        let previous = claim(seat, session, page.clone(), cut, || {
            crate::terminal::forget_window_panes(&app, seat.label())
        });
        if let Some((_, previous_page, previous)) = previous {
            crate::popup::log_line("[remote] a newer client session replaces the previous one");
            if replaced_by_other_page(previous_page.as_deref(), page.as_deref()) {
                previous.replace();
            } else {
                // The same page's own abandoned socket (a handshake that
                // outlived its timeout): told "replaced", the page's live
                // socket would hold for nothing.
                previous.cut();
            }
        }
        Self {
            app,
            seat,
            session,
            events,
            frames_out,
            listening: HashMap::new(),
            frames: None,
        }
    }

    /// Whether no newer client session replaced this one.
    pub fn is_current(&self) -> bool {
        is_current_session(self.seat, self.session)
    }

    pub fn session(&self) -> u64 {
        self.session
    }

    pub fn listen(&mut self, event: &str) -> Result<(), String> {
        if !seat_may_hear(self.seat, event) {
            return Err(format!("{event} is not open to a client"));
        }
        if self.listening.contains_key(event) {
            return Ok(());
        }
        let id = if event == FRAME_EVENT {
            self.listen_frames()
        } else {
            let out = self.events.clone();
            let name = event.to_string();
            self.app.listen_any(event, move |e| {
                let payload = e.payload();
                if name == CHAT_EVENT && !forward_chat_event(payload) {
                    return;
                }
                let _ = out.send(event_message(&name, payload));
            })
        };
        self.listening.insert(event.to_string(), id);
        Ok(())
    }

    /// Frames of the panes the client webview shows only, coalesced per pane.
    /// The listener runs on the render thread: it only files the frame.
    fn listen_frames(&mut self) -> EventId {
        let label = self.seat.label();
        let frames = Arc::new(Frames::default());
        let app = self.app.clone();
        let filed = frames.clone();
        let id = self.app.listen_any(FRAME_EVENT, move |e| {
            let payload = e.payload();
            let Some(pane) = frame_pane(payload) else {
                return;
            };
            if !app.state::<PaneViewers>().shows(label, &pane) {
                return;
            }
            filed.pending.lock().push(pane, payload.into());
            filed.wake.notify_one();
        });
        let app = self.app.clone();
        let out = self.frames_out.clone();
        self.frames = Some(tokio::spawn(send_frames(app, label, frames, out)));
        id
    }

    pub fn unlisten(&mut self, event: &str) {
        if let Some(id) = self.listening.remove(event) {
            self.app.unlisten(id);
        }
        if event == FRAME_EVENT {
            if let Some(task) = self.frames.take() {
                task.abort();
            }
        }
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        for (_, id) in self.listening.drain() {
            self.app.unlisten(id);
        }
        if let Some(task) = self.frames.take() {
            task.abort();
        }
        // Replaced meanwhile: the panes shown are the newer session's.
        let (app, label) = (&self.app, self.seat.label());
        release(self.seat, self.session, || {
            crate::terminal::forget_window_panes(app, label)
        });
    }
}

/// Sends the due frames, waiting on the queue when the link is slow: the
/// frames that arrive meanwhile only replace the waiting ones.
async fn send_frames(
    app: AppHandle,
    label: &'static str,
    frames: Arc<Frames>,
    out: mpsc::Sender<Message>,
) {
    loop {
        let (due, next) = {
            let viewers = app.state::<PaneViewers>();
            frames
                .pending
                .lock()
                .take_due(Instant::now(), |pane| viewers.shows(label, pane))
        };
        for frame in due {
            if out.send(event_message(FRAME_EVENT, &frame)).await.is_err() {
                return;
            }
        }
        match next {
            Some(at) => {
                tokio::select! {
                    _ = frames.wake.notified() => {}
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(at)) => {}
                }
            }
            None => frames.wake.notified().await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SNAPSHOT: &str = r#"{
        "active": [{"id": "p1", "tabs": [{"panes": [
            {"id": "chat-1", "chat": true, "chatAccount": "1e37cada", "cwd": "C:/a"},
            {"id": "term-1", "chat": false}
        ]}]}],
        "groups": [{"name": null, "projects": [{"id": "p2", "tabs": [{"panes": [
            {"id": "chat-2", "chat": true, "chatAccount": null, "cwd": "C:/b"},
            {"id": "chat-3", "chat": true, "cwd": "C:/c"}
        ]}]}]}]
    }"#;

    #[test]
    fn runs_only_the_listed_commands() {
        let args = json!({"sessionId": "a"});
        assert_eq!(check_invoke("send_input", &args, None, 1), Ok(args));
        assert!(check_invoke("read_image_bytes", &json!({}), None, 1).is_ok());
        // The « Comptes » menu of the Mac page: its credits and local model.
        for cmd in ["credits_refresh", "local_model_state", "local_model_stop"] {
            assert!(check_invoke(cmd, &json!({}), None, 1).is_ok(), "{cmd}");
        }
        // The Mac's Chrome profiles (`chrome_pairing`): its own word.
        assert!(check_invoke("chrome_mac_report", &json!({"profiles": []}), None, 1).is_ok());
        for refused in [
            "spawn_terminal",
            "close_terminal",
            "open_path",
            "run_detached",
            "artifact_view_show",
            "durable_file_write",
            "remote_reply",
            "plugin:shell|open",
            "reminder_unclaim",
            // The « Comptes » menu's own: windows, `claude`, the registry.
            "credits_console_login",
            "account_add",
            "account_report_usage",
            "account_remove",
            "account_set_current",
            "account_update",
            // All of pc1's: every live pane, the brain's session index.
            "set_scrollback_cap",
            "warm_session_index",
            "release_session_index",
        ] {
            assert!(
                check_invoke(refused, &json!({}), None, 1).is_err(),
                "{refused}"
            );
        }
    }

    /// Every listed command exists in the app's handler: a renamed one would
    /// otherwise fail on the client only.
    #[test]
    fn every_listed_command_is_registered() {
        let lib = include_str!("../lib.rs");
        let handler = &lib[lib.find("generate_handler![").unwrap()..];
        let handler = &handler[..handler.find("])").unwrap()];
        for cmd in COMMANDS {
            let listed = handler
                .split(|c: char| c == ',' || c.is_whitespace())
                .any(|item| item.rsplit("::").next() == Some(cmd));
            assert!(listed, "{cmd} is not registered");
        }
    }

    fn chat(command: Value, snapshot: Option<&str>) -> Result<Value, String> {
        check_invoke(
            "chat_command",
            &json!({ "accountId": "stale", "command": command }),
            snapshot,
            7,
        )
    }

    #[test]
    fn a_client_sends_only_the_chat_pane_s_own_commands() {
        let snap = Some(SNAPSHOT);
        for kind in [
            "send",
            "interrupt",
            "answer",
            "set_mode",
            "set_model",
            "set_effort",
            "background",
            "stop_task",
            "cancel_queued",
            "wake",
            "bash",
            "bash_stop",
            "elicit_answer",
            "mcp_status",
            "refresh_branch",
        ] {
            let command = json!({"type": kind, "chatId": "chat-1", "text": "x"});
            assert_eq!(
                chat(command.clone(), snap),
                Ok(json!({"accountId": "1e37cada", "command": command})),
                "{kind}"
            );
        }
        for refused in [
            "close",
            "relaunch",
            "restore_code",
            "mcp_action",
            "reload_plugins",
            "sessions",
            "rewind_points",
            "session_prompt",
            "visual_open",
            "visual_report",
            "phone_replay",
            "sleep",
            "sleep_after",
            "artifact_reply",
            "history",
            // Unknown: refused too.
            "format_disk",
        ] {
            let command = json!({"type": refused, "chatId": "chat-1", "to": "phone:1"});
            assert!(chat(command, snap).is_err(), "{refused}");
            let command = json!({"type": refused, "chatId": "chat-1"});
            assert!(chat(command, snap).is_err(), "{refused}");
        }
        assert!(chat(json!({"chatId": "chat-1"}), snap).is_err());
        // Never for another client, nor a phone: the relay addresses.
        let aimed = json!({"type": "older", "chatId": "chat-1", "to": "client:2"});
        assert!(chat(aimed, snap).is_err());
        let aimed = json!({"type": "send", "chatId": "chat-1", "to": "phone:2"});
        assert!(chat(aimed, snap).is_err());
        // A pane the brain doesn't have as a chat, or no snapshot yet.
        for chat_id in ["chat-9", "term-1"] {
            let command = json!({"type": "send", "chatId": chat_id});
            assert!(chat(command, snap).is_err(), "{chat_id}");
        }
        assert!(chat(json!({"type": "send", "chatId": "chat-1"}), None).is_err());
        // A chat pane without its account: never guessed.
        assert!(chat(json!({"type": "send", "chatId": "chat-3"}), snap).is_err());
    }

    #[test]
    fn a_client_s_reads_answer_it_alone() {
        let snap = Some(SNAPSHOT);
        let older = json!({"type": "older", "chatId": "chat-2", "before": "u", "limit": 200});
        assert_eq!(
            chat(older, snap),
            Ok(json!({"accountId": null, "command": {
                "type": "older", "chatId": "chat-2", "before": "u", "limit": 200,
                "to": "client:7",
            }}))
        );
        // A subagent's conversation: in the chat's folder, not the client's.
        let agent = json!({"type": "agent_history", "chatId": "chat-1", "cwd": "C:/Windows"});
        let run = chat(agent, snap).unwrap();
        assert_eq!(run["command"]["cwd"], "C:/a");
        assert_eq!(run["command"]["to"], "client:7");
    }

    /// pc1's chat commands on the Mac's chats: the Mac's account, replays
    /// and reads addressed to the link alone.
    #[test]
    fn pc1_s_chat_commands_on_the_mac_answer_the_link() {
        let snap = Some(SNAPSHOT);
        assert_eq!(
            peer_chat_command(&json!({"type": "start", "chatId": "chat-1"}), snap, None),
            Ok(json!({"accountId": "1e37cada", "command": {
                "type": "phone_replay", "chatId": "chat-1", "to": "peer",
            }}))
        );
        let older = peer_chat_command(&json!({"type": "older", "chatId": "chat-2"}), snap, None);
        assert_eq!(older.unwrap()["command"]["to"], "peer");
        let send = json!({"type": "send", "chatId": "chat-2", "text": "x"});
        assert_eq!(
            peer_chat_command(&send, snap, None),
            Ok(json!({"accountId": null, "command": send}))
        );
        assert!(
            peer_chat_command(&json!({"type": "send", "chatId": "term-1"}), snap, None).is_err()
        );
        // For pc1's phone 3: its replay and reads to it alone, by pc1.
        let start = json!({"type": "start", "chatId": "chat-1"});
        let replay = peer_chat_command(&start, snap, Some(3)).unwrap();
        assert_eq!(replay["command"]["to"], "peer:phone:3");
        let older = json!({"type": "older", "chatId": "chat-2"});
        let older = peer_chat_command(&older, snap, Some(3)).unwrap();
        assert_eq!(older["command"]["to"], "peer:phone:3");
        assert_eq!(
            peer_chat_command(&send, snap, Some(3)),
            Ok(json!({"accountId": null, "command": send}))
        );
    }

    /// `start` replays the chat to this client alone, on the snapshot's
    /// account: never pc1's column nor the phones, never a second Claude.
    #[test]
    fn a_client_s_start_is_a_replay_addressed_to_it() {
        let snap = Some(SNAPSHOT);
        let start = |chat_id: &str| {
            chat(
                json!({"type": "start", "chatId": chat_id, "cwd": "C:/x", "resume": "s"}),
                snap,
            )
        };
        assert_eq!(
            start("chat-1"),
            Ok(json!({"accountId": "1e37cada", "command": {
                "type": "phone_replay", "chatId": "chat-1", "to": "client:7",
            }}))
        );
        assert_eq!(
            start("chat-2"),
            Ok(json!({"accountId": null, "command": {
                "type": "phone_replay", "chatId": "chat-2", "to": "client:7",
            }}))
        );
        assert!(start("chat-9").is_err());
        assert!(start("term-1").is_err());
        let start = json!({"type": "start", "chatId": "chat-1"});
        assert!(chat(start, None).is_err());
    }

    #[test]
    fn a_reminder_claim_never_launches() {
        let claim = |args: Value| check_invoke("reminder_claim", &args, None, 1).is_ok();
        assert!(claim(json!({"id": "r", "outcome": "dismissed"})));
        assert!(claim(json!({"id": "r", "outcome": "stopped"})));
        assert!(!claim(json!({"id": "r", "outcome": "launched"})));
        assert!(!claim(json!({"id": "r"})));
    }

    #[test]
    fn a_reminder_is_edited_but_never_launched_piecewise() {
        for cmd in ["reminder_set_at", "reminder_set_repeat", "reminder_requeue"] {
            assert!(
                check_invoke(cmd, &json!({"id": "r"}), None, 1).is_ok(),
                "{cmd}"
            );
        }
        for cmd in ["reminder_unclaim", "reminder_note_pane"] {
            assert!(
                check_invoke(cmd, &json!({"doneId": "r"}), None, 1).is_err(),
                "{cmd}"
            );
        }
    }

    #[test]
    fn a_preview_reads_only_a_session_transcript() {
        let (root, s) = if cfg!(windows) {
            ("C:\\Users\\u\\.claude\\projects", "\\")
        } else {
            ("/Users/u/.claude/projects", "/")
        };
        let ok = |rest: &str| is_session_transcript(Path::new(root), &rest.replace('|', s));
        assert!(ok(&format!("{root}|C--a|0f1e.jsonl")));
        if cfg!(windows) {
            assert!(ok("C:/Users/u/.claude/projects/C--a/0f1e.jsonl"));
            assert!(!ok("\\\\server\\share\\C--a\\0f1e.jsonl"));
            assert!(ok("c:\\Users\\u\\.claude\\projects\\C--a\\0f1e.jsonl"));
            assert!(!ok(
                "\\\\?\\C:\\Users\\u\\.claude\\projects\\C--a\\0f1e.jsonl"
            ));
            assert!(!ok("C:Users\\u\\.claude\\projects\\C--a\\0f1e.jsonl"));
        }
        for refused in [
            String::new(),
            "C--a|0f1e.jsonl".into(),
            format!("{root}|..|..|.ssh|id_ed25519"),
            format!("{root}|0f1e.jsonl"),
            format!("{root}|C--a|0f1e.txt"),
            format!("{root}|C--a|.jsonl"),
            format!("{root}|C--a|0f1e|subagents|a.jsonl"),
            format!("{root}|C--a|..|..|x.jsonl"),
            format!("{root}|..|projects|C--a|0f1e.jsonl"),
            format!("{root}|.|C--a|0f1e.jsonl"),
            format!("{root}|C--a|.|0f1e.jsonl"),
            format!("{root}|C--a|x:0f1e.jsonl"),
            format!("{root}|C--a|0f1e.jsonl:x"),
        ] {
            assert!(!ok(&refused), "{refused}");
        }
        // Through the whitelist, on the real projects folder.
        let preview =
            |path: &str| check_invoke("session_preview", &json!({ "path": path }), None, 1);
        let real = crate::sessions::projects_root()
            .unwrap()
            .join("C--a")
            .join("0f1e.jsonl");
        assert!(preview(&real.to_string_lossy()).is_ok());
        assert!(preview(&format!("{root}{s}..{s}x")).is_err());
        assert!(check_invoke("session_preview", &json!({}), None, 1).is_err());
    }

    #[test]
    fn hears_only_the_listed_events() {
        assert!(event_allowed("terminal-render"));
        assert!(event_allowed("chat-event"));
        assert!(event_allowed("mac-notification"));
        assert!(event_allowed("chrome-mac-setup"));
        // The peer link's own: never the thin client's.
        for name in PEER_EVENTS {
            assert!(!event_allowed(name), "{name}");
            assert!(!seat_may_hear(Seat::Client, name), "{name}");
            assert!(seat_may_hear(Seat::Peer, name), "{name}");
        }
        assert!(seat_may_hear(Seat::Peer, "chrome-mac-setup"));
        assert!(!seat_may_hear(Seat::Peer, "chrome-mac-setup-other"));
        assert!(!event_allowed("remote-action"));
        assert!(!event_allowed("popup-state"));
    }

    #[test]
    fn a_chat_line_for_a_phone_is_not_forwarded() {
        let payload = |line: &str| serde_json::to_string(line).unwrap();
        assert!(forward_chat_event(&payload(
            r#"{"type":"sdk","chatId":"c1"}"#
        )));
        assert!(!forward_chat_event(&payload(
            r#"{"type":"attached","chatId":"c1","to":"phone:2"}"#
        )));
        assert!(!forward_chat_event(&payload(
            r#"{"type":"attached","chatId":"c1","to":"client:3"}"#
        )));
        // A `to` nested in a tool's input is no address.
        assert!(forward_chat_event(&payload(
            r#"{"chatId":"c1","message":{"input":{"to":"phone:2"}}}"#
        )));
        assert!(!forward_chat_event("not json"));
    }

    #[test]
    fn frames_are_filtered_by_pane_and_coalesced() {
        let frame = |s: &str| -> Arc<str> { s.into() };
        assert_eq!(
            frame_pane(r#"{"session_id":"a","cols":80}"#).as_deref(),
            Some("a")
        );
        assert_eq!(
            frame_pane(r#"{"cols":80,"session_id":"b"}"#).as_deref(),
            Some("b")
        );

        let mut c = FrameCoalescer::default();
        let shown = |pane: &str| pane == "a";
        let t0 = Instant::now();
        c.push("a".into(), frame("a1"));
        c.push("a".into(), frame("a2"));
        c.push("hidden".into(), frame("h1"));
        let (due, next) = c.take_due(t0, shown);
        assert_eq!(
            due,
            vec![frame("a2")],
            "latest frame only, shown panes only"
        );
        assert_eq!(next, None);

        // Within the gap: held, then sent once it has passed.
        c.push("a".into(), frame("a3"));
        let (due, next) = c.take_due(t0 + Duration::from_millis(10), shown);
        assert!(due.is_empty());
        assert_eq!(next, Some(t0 + FRAME_GAP));
        let (due, _) = c.take_due(t0 + FRAME_GAP, shown);
        assert_eq!(due, vec![frame("a3")]);

        // A pane no longer shown drops its waiting frame.
        c.push("a".into(), frame("a4"));
        let (due, next) = c.take_due(t0 + FRAME_GAP * 3, |_| false);
        assert!(due.is_empty() && next.is_none());
    }

    #[test]
    fn a_raw_response_travels_as_base64() {
        let raw = reply_text(
            REPLY,
            7,
            InvokeResponse::Ok(InvokeResponseBody::Raw(vec![0, 255, 1])),
        );
        let v: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            v,
            json!({"t": "reply", "id": 7, "result": "AP8B", "encoding": "base64"})
        );
        let ok = reply_text(
            REPLY,
            8,
            InvokeResponse::Ok(InvokeResponseBody::Json(r#"{"a":1}"#.into())),
        );
        assert_eq!(
            serde_json::from_str::<Value>(&ok).unwrap(),
            json!({"t": "reply", "id": 8, "result": {"a": 1}})
        );
        let err = reply_text(REPLY, 9, InvokeResponse::Err(InvokeError(json!("nope"))));
        assert_eq!(
            serde_json::from_str::<Value>(&err).unwrap(),
            json!({"t": "reply", "id": 9, "error": "nope"})
        );
        // pc1's calls on the Mac are answered as `peerReply`.
        assert_eq!(
            serde_json::from_str::<Value>(&refusal_text("peerReply", 3, "no".into())).unwrap(),
            json!({"t": "peerReply", "id": 3, "error": "no"})
        );
    }

    /// A writer that never ends on its own, as the session's.
    fn idle_writer() -> tokio::task::JoinHandle<()> {
        tokio::spawn(std::future::pending())
    }

    #[tokio::test]
    async fn a_replaced_session_tells_its_page_before_closing() {
        let (out, mut rx) = mpsc::channel(4);
        let writer = idle_writer();
        let cut = Cut::new(writer.abort_handle(), out);
        cut.replace();
        assert!(cut.replaced());
        let Some(Message::Text(said)) = rx.try_recv().ok() else {
            panic!("no replaced message");
        };
        assert_eq!(said.as_str(), r#"{"t":"replaced"}"#);
        let Some(Message::Close(Some(frame))) = rx.try_recv().ok() else {
            panic!("no close frame");
        };
        assert_eq!(frame.code, REPLACED_CODE);
        // The writer lives on to send them, and the loop hears the end.
        cut.wait().await;
        assert!(!writer.is_finished());
        writer.abort();
    }

    #[tokio::test]
    async fn a_replaced_session_with_a_full_outbox_is_cut() {
        let (out, _rx) = mpsc::channel(1);
        out.try_send(Message::Ping(Vec::new().into())).unwrap();
        let writer = idle_writer();
        let cut = Cut::new(writer.abort_handle(), out);
        cut.replace();
        assert!(!cut.replaced());
        cut.wait().await;
        assert!(writer.await.unwrap_err().is_cancelled());
    }

    /// The Mac's peer link and the thin client page each hold their own
    /// seat: a new peer session replaces the previous peer one only.
    #[tokio::test]
    async fn the_peer_link_and_the_thin_client_never_cut_each_other() {
        let (out, _rx) = mpsc::channel(4);
        let writer = idle_writer();
        let cut = || Cut::new(writer.abort_handle(), out.clone());
        // Turns no Relay takes (they count up from 1).
        let (client, peer, peer2) = (u64::MAX - 3, u64::MAX - 2, u64::MAX - 1);
        let mut forgotten = Vec::new();
        claim(Seat::Client, client, None, cut(), || {
            forgotten.push("client")
        });
        let replaced = claim(Seat::Peer, peer, Some("mac".into()), cut(), || {
            forgotten.push("peer")
        });
        assert!(
            replaced.is_none(),
            "the thin client's session is not the peer's"
        );
        assert!(is_current_session(Seat::Client, client));
        assert!(is_current_session(Seat::Peer, peer));
        assert!(!is_current_session(Seat::Peer, client));

        let replaced = claim(Seat::Peer, peer2, Some("mac".into()), cut(), || {});
        assert_eq!(replaced.map(|(s, _, _)| s), Some(peer));
        assert!(
            is_current_session(Seat::Client, client),
            "still the thin client's"
        );

        // The replaced peer session leaving forgets nothing of the newer one.
        assert!(!release(Seat::Peer, peer, || forgotten.push("stale")));
        assert!(release(Seat::Peer, peer2, || forgotten.push("peer2")));
        assert!(release(Seat::Client, client, || forgotten.push("client2")));
        assert_eq!(forgotten, ["client", "peer", "peer2", "client2"]);
        assert_ne!(Seat::Client.label(), Seat::Peer.label());
        writer.abort();
    }

    #[test]
    fn only_another_page_is_told_it_was_replaced() {
        assert!(replaced_by_other_page(Some("a"), Some("b")));
        assert!(replaced_by_other_page(None, Some("a")));
        assert!(replaced_by_other_page(None, None));
        assert!(!replaced_by_other_page(Some("a"), Some("a")));
    }

    #[test]
    fn a_page_id_is_kept_only_when_it_looks_like_one() {
        assert_eq!(page_id(Some("3f2a-9c".into())).as_deref(), Some("3f2a-9c"));
        assert_eq!(page_id(None), None);
        assert_eq!(page_id(Some(String::new())), None);
        assert_eq!(page_id(Some("a b".into())), None);
        assert_eq!(page_id(Some("x".repeat(65))), None);
    }
}
