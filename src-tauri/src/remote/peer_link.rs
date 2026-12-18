//! pc1's side of the link with the Mac's own Arkadia (lot 7, protocol in
//! `docs/protocole-pc1-mac.md`).
//!
//! The Mac opens one socket to `/ws?peer=1` as a client device. Mac to pc1,
//! it does what the thin client does (`client`, on its own seat). pc1 to Mac,
//! over the same socket: the Mac publishes its snapshot (`peerState`), pc1's
//! page calls a few listed commands and actions on the Mac's panes
//! (`peerInvoke`, `peerAction`, answered by `peerReply`), and hears the
//! Mac's events (`peerEvent`), frames only for the Mac panes it shows.
//!
//! Every new message needs a peer session: a client device's socket opened
//! as one. Nothing here is open to a phone, nor to the thin client page: pc1
//! relays a phone's messages on a Mac pane itself (`send_for_phone`), and the
//! frames of the Mac panes a phone shows (`show_to_phone`, `relay_event`).
//!
//! The same `PeerLink` runs on the Mac (`Side::Mac`), facing pc1 through the
//! socket the Mac opens (`peer_client`): there the page's calls go out as a
//! client's `invoke` and `action`, pc1's `state` and `event` come back as
//! `peer-state` and `peer-event`. The page API is the same on both machines.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::Message;
use parking_lot::Mutex;
use serde::de::IgnoredAny;
use serde_json::Value;
use tauri::State;
use tokio::sync::{mpsc, oneshot};

use super::client::{chat_kind_allowed, frame_pane, only_keys, CHAT_DOING, CHAT_READS};
use super::{client, RemoteHub};
use crate::popup::log_line;

/// The Mac's snapshot and link state, for pc1's page: `{ connected, state }`.
pub const STATE_EVENT: &str = "peer-state";
/// An event of the Mac, for pc1's page: `{ name, payload }`.
pub const EVENT: &str = "peer-event";

/// How long a call waits for the Mac's answer. A keystroke answers in
/// milliseconds; a link that holds a call this long is as good as gone.
pub const CALL_TIMEOUT: Duration = Duration::from_secs(10);
/// Calls waiting for an answer at most: a stuck link fails new ones fast.
const MAX_CALLS: usize = 256;
/// A Mac snapshot bigger than this is refused (pc1's own weighs tens of KB).
const MAX_SNAPSHOT: usize = 4 << 20;
/// Mac panes the Mac sends frames of at once: the union of pc1's page's and
/// the phones' (`shown_union`), the page's first.
const MAX_SHOWN: usize = 64;
/// Answers kept for the page at most until it takes them (`peer_result`,
/// which the page calls for every call) or their deadline sweeps them.
const MAX_WAITING: usize = 4 * MAX_CALLS;

/// `to` of a Mac chat line for pc1 alone (its replay, its own reads), as
/// the Mac's link addresses it.
pub const PEER_TARGET: &str = "peer";
/// Prefix of `to` on a Mac chat line for one of pc1's phones alone
/// (`peer:phone:<n>`, `<n>` its socket on pc1): its replay, its own reads.
pub const PEER_PHONE_PREFIX: &str = "peer:phone:";

/// `to` of the Mac's lines for pc1 (`None`) or for pc1's phone `phone`.
pub fn peer_target(phone: Option<u64>) -> String {
    match phone {
        Some(n) => format!("{PEER_PHONE_PREFIX}{n}"),
        None => PEER_TARGET.to_owned(),
    }
}

/// The phone of a line addressed `peer:phone:<n>`.
fn phone_of(to: &str) -> Option<u64> {
    to.strip_prefix(PEER_PHONE_PREFIX)?.parse().ok()
}

/// What pc1 reads of a Mac chat line.
#[derive(serde::Deserialize)]
struct LineHead {
    #[serde(rename = "chatId")]
    chat_id: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    to: Option<String>,
}

const FRAME_EVENT: &str = "terminal-render";
const CHAT_EVENT: &str = "chat-event";

/// Commands pc1 may run on the Mac, on a Mac pane only. The Mac checks
/// again with this same list (the same code runs there).
pub const COMMANDS: &[&str] = &[
    "send_input",
    "resize_terminal",
    "scroll_terminal",
    "send_mouse_event",
    "request_render",
    "set_shown_panes",
    "chat_command",
    // Copy a selection and search a terminal: read-only, by `sessionId`.
    "get_text_range",
    "search_terminal",
    // The terminal's input rail: « messages only » and the last code block,
    // named by `paneId` (`call_pane`).
    "messages_only_get",
    "messages_only_set",
    "read_last_code_block",
    // An image or video of a pane's chat, for the view of the other
    // machine (`check_media_read`, both ways: the Mac reads pc1's too).
    MEDIA_READ,
    // Whether a path a pane's chat shows is a file or a folder there
    // (`check_path_exists`, both ways too).
    PATH_EXISTS,
    // A file of the other machine, written where the pane runs for its
    // path to go in the pane (`check_upload`, both ways too).
    UPLOAD,
    // The path under the mouse in a terminal, and the file of its
    // `[Image #n]` tag, found where the pane runs (`check_resolve_path`,
    // `check_pasted_image`, both ways too).
    RESOLVE_PATH,
    PASTED_IMAGE,
];

/// One part of an image or a video of the machine that holds a pane
/// (`media::peer_media_read`): read by the other machine's Arkadia alone,
/// never a phone (`PHONE_COMMANDS`) nor the thin client (`client::check_invoke`).
pub const MEDIA_READ: &str = "peer_media_read";

/// Whether a path a pane's chat shows names a file or a folder on the
/// machine that holds the pane (`media::peer_path_exists`): its file label
/// is drawn on the other machine only then. The other machine's Arkadia
/// alone, as `MEDIA_READ`.
pub const PATH_EXISTS: &str = "peer_path_exists";

/// The pane and the path of a `MEDIA_READ` or `PATH_EXISTS` call, whose
/// fields are these and `more` alone. The path is checked where it is read
/// (`media::peer_file`): here only its type and length.
fn pane_and_path<'a>(
    cmd: &str,
    args: &'a Value,
    more: &[&str],
) -> Result<(&'a str, &'a str), String> {
    let fields = args.as_object().ok_or("arguments are not an object")?;
    if let Some(extra) = fields
        .keys()
        .find(|k| !["paneId", "path"].contains(&k.as_str()) && !more.contains(&k.as_str()))
    {
        return Err(format!("{cmd}: unexpected field {extra}"));
    }
    let pane = pane_arg(cmd, args)?;
    let path = args["path"]
        .as_str()
        .filter(|p| !p.is_empty() && p.len() <= crate::media::PEER_PATH_MAX && !p.contains('\0'))
        .ok_or_else(|| format!("{cmd} without a valid path"))?;
    Ok((pane, path))
}

/// The args of a `MEDIA_READ` call, rebuilt from its listed fields only:
/// the pane whose chat shows the file, the file's path, the part's offset.
pub fn check_media_read(args: &Value) -> Result<Value, String> {
    let (pane, path) = pane_and_path(MEDIA_READ, args, &["offset"])?;
    let offset = args["offset"]
        .as_u64()
        .ok_or_else(|| format!("{MEDIA_READ} without an offset"))?;
    Ok(serde_json::json!({ "paneId": pane, "path": path, "offset": offset }))
}

/// The args of a `PATH_EXISTS` call, rebuilt from its listed fields only:
/// the pane whose chat shows the path, and the path.
pub fn check_path_exists(args: &Value) -> Result<Value, String> {
    let (pane, path) = pane_and_path(PATH_EXISTS, args, &[])?;
    Ok(serde_json::json!({ "paneId": pane, "path": path }))
}

/// The `paneId` of a call that names its pane so.
fn pane_arg<'a>(cmd: &str, args: &'a Value) -> Result<&'a str, String> {
    args["paneId"]
        .as_str()
        .filter(|p| !p.is_empty() && p.len() <= ACTION_ID_MAX)
        .ok_or_else(|| format!("{cmd} without a pane"))
}

/// The path under the mouse in a terminal of the machine that holds the
/// pane (`resolve_path_in_pane`, `lib.rs`): found on its own disk, from the
/// pane's line, its cwd and its Claude session, for the other machine's
/// view of that terminal. An async command: it never holds the calls
/// queued behind it. The other machine's Arkadia alone, as `MEDIA_READ`;
/// pc1's thin client page keeps its own (`client::COMMANDS`).
pub const RESOLVE_PATH: &str = "resolve_path_in_pane";

/// The file behind a terminal's `[Image #n]` tag on the machine that holds
/// the pane (`conversation::pasted_image_path`), for the other machine's
/// view. The other machine's Arkadia alone, as `MEDIA_READ`.
pub const PASTED_IMAGE: &str = "pasted_image_path";

/// A line a `RESOLVE_PATH` call probes, at most: the hovered row and the
/// rows a long path wraps onto (`wrappedRowJoins`), 4 bytes a char.
pub(super) const PANE_LINE_MAX: usize = 16 * 1024;

/// The args of a `RESOLVE_PATH` call, rebuilt from its listed fields only:
/// the pane, its line, the char under the mouse (`click`, within the line's
/// bound) and the cwd the caller knows for the pane (null when unknown).
pub fn check_resolve_path(args: &Value) -> Result<Value, String> {
    only_keys(args, &["paneId", "line", "cwd", "click"])
        .map_err(|e| format!("{RESOLVE_PATH}: {e}"))?;
    let pane = pane_arg(RESOLVE_PATH, args)?;
    let line = args["line"]
        .as_str()
        .filter(|l| !l.is_empty() && l.len() <= PANE_LINE_MAX)
        .ok_or_else(|| format!("{RESOLVE_PATH} without a valid line"))?;
    let click = args["click"]
        .as_u64()
        .filter(|c| *c < PANE_LINE_MAX as u64)
        .ok_or_else(|| format!("{RESOLVE_PATH} without a valid click"))?;
    let cwd = match args.get("cwd") {
        None | Some(Value::Null) => Value::Null,
        Some(cwd) => match cwd.as_str() {
            Some("") => Value::Null,
            Some(c) if c.len() <= crate::media::PEER_PATH_MAX && !c.contains('\0') => {
                Value::from(c)
            }
            _ => return Err(format!("{RESOLVE_PATH} without a valid cwd")),
        },
    };
    Ok(serde_json::json!({ "paneId": pane, "line": line, "cwd": cwd, "click": click }))
}

/// The args of a `PASTED_IMAGE` call, rebuilt from its listed fields only:
/// the pane and the tag's number.
pub fn check_pasted_image(args: &Value) -> Result<Value, String> {
    only_keys(args, &["paneId", "n"]).map_err(|e| format!("{PASTED_IMAGE}: {e}"))?;
    let pane = pane_arg(PASTED_IMAGE, args)?;
    let n = args["n"]
        .as_u64()
        .filter(|n| *n <= u64::from(u32::MAX))
        .ok_or_else(|| format!("{PASTED_IMAGE} without a valid number"))?;
    Ok(serde_json::json!({ "paneId": pane, "n": n }))
}

/// One part of a file the other machine sends to the machine that holds a
/// pane (`upload::peer_upload`, lot 3b), whose path there goes into the
/// pane: the other machine's Arkadia alone, as `MEDIA_READ`.
pub const UPLOAD: &str = "peer_upload";

/// The fields an `UPLOAD` call may have.
const UPLOAD_FIELDS: &[&str] = &["paneId", "uploadId", "name", "offset", "data", "last"];

/// The args of an `UPLOAD` call, rebuilt from its listed fields only: the
/// pane the file is for, where the part goes (`offset`), its bytes in base64
/// (`upload::PEER_PART_B64` at most), whether it is the last; and either the
/// file's name (the first part, at offset 0: a name, never a folder,
/// `upload::peer_file_name`) or the `uploadId` the first part's answer gave
/// (a UUID). Never a path: the machine that writes picks it.
pub fn check_upload(args: &Value) -> Result<Value, String> {
    let fields = args.as_object().ok_or("arguments are not an object")?;
    if let Some(extra) = fields.keys().find(|k| !UPLOAD_FIELDS.contains(&k.as_str())) {
        return Err(format!("{UPLOAD}: unexpected field {extra}"));
    }
    let pane = args["paneId"]
        .as_str()
        .filter(|p| !p.is_empty() && p.len() <= ACTION_ID_MAX)
        .ok_or_else(|| format!("{UPLOAD} without a pane"))?;
    let offset = args["offset"]
        .as_u64()
        .ok_or_else(|| format!("{UPLOAD} without an offset"))?;
    let data = args["data"]
        .as_str()
        .filter(|d| d.len() <= super::upload::PEER_PART_B64)
        .ok_or_else(|| format!("{UPLOAD} without a valid part"))?;
    let last = args["last"]
        .as_bool()
        .ok_or_else(|| format!("{UPLOAD} without last"))?;
    let mut checked = serde_json::json!({
        "paneId": pane,
        "offset": offset,
        "data": data,
        "last": last,
    });
    match (fields.get("name"), fields.get("uploadId")) {
        (Some(name), None) => {
            let name = name
                .as_str()
                .filter(|n| super::upload::peer_file_name(n).is_some())
                .ok_or_else(|| format!("{UPLOAD}: not a file name"))?;
            if offset != 0 {
                return Err(format!("{UPLOAD}: a new file starts at 0"));
            }
            checked["name"] = Value::from(name);
        }
        (None, Some(id)) => {
            let id = id
                .as_str()
                .filter(|id| client::is_uuid(id))
                .ok_or_else(|| format!("{UPLOAD}: not an upload id"))?;
            checked["uploadId"] = Value::from(id);
        }
        _ => return Err(format!("{UPLOAD} names a new file or an upload id")),
    }
    Ok(checked)
}

/// Events pc1 hears from the Mac. `terminal-render` only for the Mac panes
/// pc1 shows (`set_shown_panes`); the rest is small.
pub const EVENTS: &[&str] = &[
    FRAME_EVENT,
    "terminal-closed",
    "terminal-cwd",
    "terminal-bell",
    CHAT_EVENT,
];

/// Actions one machine's page may ask the other's window, on the other's
/// tabs, panes and projects only (`check_action`, run before the action
/// leaves and again where it runs). Beyond the tabs, what makes a tab of
/// the other machine act as a local one: the chat switch and its input
/// lock, the tab's account, its split panes, and the chat's /resume,
/// /rewind and /mcp, as the phone's (`src/lib/remoteActions.ts`). And the
/// other openers of a new tab that follow the pc1 / Mac switch: a toolbar
/// button and a reminder's « Lancer », each named by its id, run by the
/// machine that opens the tab from its own buttons and reminders.
pub const ACTIONS: &[&str] = &[
    "closeTab",
    "newTab",
    "runButton",
    "reminderLaunch",
    "chatToggle",
    "chatKeepAccount",
    "tabAccount",
    "splitPane",
    "closePane",
    "setRatio",
    "chatSessions",
    "chatRewindPoints",
    "chatResume",
    "chatRewind",
    "chatMcp",
];

/// Of `ACTIONS`, those only the other machine's Arkadia asks (the peer
/// link), never a phone nor the thin client (`server::may_act`): a tab's
/// layout and account are the desktop's own gestures.
pub const PEER_ONLY_ACTIONS: &[&str] = &["tabAccount", "splitPane", "closePane", "setRatio"];

/// The chat's /resume, /rewind and /mcp (`slashActions`, `mcpAction`): the
/// machine that runs them reads `origin` to tell the other machine's from
/// a phone's. Only the receiving side's Rust writes it (`check_action`,
/// `server`): never as a page or a phone wrote it.
pub const SLASH_ACTIONS: &[&str] = &[
    "chatSessions",
    "chatRewindPoints",
    "chatResume",
    "chatRewind",
    "chatMcp",
];

/// `origin` of a slash action from the other machine.
pub const PEER_ORIGIN: &str = "peer";

/// Steps of a split's path at most (`setRatio`): deeper trees are not made.
const RATIO_PATH_MAX: usize = 8;
/// A split's ratio, as the page's divider bounds it.
const RATIO_MIN: f64 = 0.05;
const RATIO_MAX: f64 = 0.95;
/// A session's or a message's id at most (`chatResume`, `chatRewind`).
const ACTION_ID_MAX: usize = 128;
/// Reminders of one « Tout lancer » at most (`reminderLaunch`).
const REMINDER_IDS_MAX: usize = 64;
/// An MCP server's name at most (`chatMcp`).
const MCP_SERVER_MAX: usize = 256;

/// What pc1 relays of a phone to the Mac (`send_for_phone`): its terminal
/// messages on a Mac pane, its chat commands on a Mac chat (with its
/// `phone`, `phone_chat_kind`), and `closeTab` of a Mac tab. Never the
/// page's `set_shown_panes` or `request_render`.
const PHONE_COMMANDS: &[&str] = &[
    "send_input",
    "resize_terminal",
    "scroll_terminal",
    "send_mouse_event",
    "chat_command",
];
const PHONE_ACTIONS: &[&str] = &["closeTab"];

/// The one ask whose answer is everyone's that a phone sends
/// (`phoneChat.ts` `SHARED`): a client's `refresh_branch` is not its.
const PHONE_CHAT_SHARED: &[&str] = &["mcp_status"];

/// Whether a phone may send a chat command of `kind` to a Mac chat: what
/// `phoneChatCommand` lets through on pc1 (`client::CHAT_DOING`,
/// `CHAT_READS`, `PHONE_CHAT_SHARED`). `start` is its `chatOpen` alone,
/// which the Mac turns into a replay (`client::peer_chat_command`).
fn phone_chat_kind(kind: &str) -> bool {
    [CHAT_DOING, CHAT_READS, PHONE_CHAT_SHARED]
        .iter()
        .any(|list| list.contains(&kind))
}

/// A phone's `chatCommand` on Mac chat `chat_id`, as it goes to the Mac:
/// its own fields with the chat's id, never an address of its own (`to`),
/// which the Mac sets (`peer:phone:<n>`). `None`: one the phone may not send
/// on pc1 either (`phoneChatCommand`).
pub fn phone_chat_command(chat_id: &str, command: &Value) -> Option<Value> {
    let mut command = command.as_object()?.clone();
    let kind = command.get("type")?.as_str()?;
    if !phone_chat_kind(kind) {
        return None;
    }
    command.remove("to");
    command.insert("chatId".into(), Value::from(chat_id));
    Some(Value::Object(command))
}

/// The phone's words for a link failure (`Side::Pc1`'s), `None` for an
/// error of the Mac itself, shown as it comes.
pub fn phone_error(e: &str) -> Option<&'static str> {
    let side = Side::Pc1;
    if e == side.not_connected() {
        Some("Le Mac n'est pas connecté : ce message n'est pas parti.")
    } else if e == side.left() {
        Some("Le Mac s'est déconnecté : ce message n'est peut-être pas arrivé.")
    } else if e == side.late() {
        Some("Le Mac ne répond plus : ce message n'est peut-être pas arrivé.")
    } else if e == side.busy() {
        Some("Le lien avec le Mac est saturé : ce message n'est pas parti.")
    } else if e.ends_with(NOT_THE_MAC_S) {
        // `check_invoke`: the pane left the Mac's registry meanwhile.
        Some("Ce volet n'est plus sur le Mac : ce message n'est pas parti.")
    } else {
        None
    }
}

/// The tail of `check_invoke`'s refusal of a pane the Mac's registry lacks.
const NOT_THE_MAC_S: &str = ": not a pane of the Mac";

/// The Mac does not relay chats to phones (an older Mac, `set_phone_chats`).
const MAC_TOO_OLD: &str = "Mettez à jour Arkadia sur le Mac pour suivre ses chats sur l'iPhone.";

/// A phone's chat call held for the Mac's first `peerState` that never
/// left: no `peerState` in time (`HOLD_WAIT`), or the link dropped.
const MAC_SILENT: &str = "Le Mac ne répond pas : ce message n'est pas parti, réessayez.";

/// How long a phone's chat call waits for the Mac's first `peerState`
/// (`PhoneCall::Held`). With `CALL_TIMEOUT` after it, under the phone's own
/// wait for a reply (`REQUEST_TIMEOUT_MS`, 20 s, `iphone/src/remote/
/// connection.ts`), which drops a later one without a word.
const HOLD_WAIT: Duration = Duration::from_secs(8);

/// How many chat calls a phone may have held at once (`HOLD_WAIT`).
const MAX_HELD: usize = 8;

/// `host` of a Mac tab in the phone's snapshot (`merge_for_phone`).
pub const MAC_HOST: &str = "mac";

/// Which machine this link runs on, so which one it reaches: pc1 reaches
/// the Mac (`peerInvoke`, `peerAction`, `peerListen`, the Mac's `peerEvent`),
/// the Mac reaches pc1 as a client device does (`invoke`, `action`,
/// `listen`, pc1's `event`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Pc1,
    Mac,
}

impl Side {
    /// The side of this build: macOS is the Mac.
    pub fn here() -> Self {
        if cfg!(target_os = "macos") {
            Side::Mac
        } else {
            Side::Pc1
        }
    }

    fn invoke_tag(self) -> &'static str {
        match self {
            Side::Pc1 => "peerInvoke",
            Side::Mac => "invoke",
        }
    }

    fn action_tag(self) -> &'static str {
        match self {
            Side::Pc1 => "peerAction",
            Side::Mac => "action",
        }
    }

    fn listen_tag(self) -> &'static str {
        match self {
            Side::Pc1 => "peerListen",
            Side::Mac => "listen",
        }
    }

    /// `t` of the other machine's events, read by `split_event`.
    pub fn event_tag(self) -> &'static str {
        match self {
            Side::Pc1 => "peerEvent",
            Side::Mac => "event",
        }
    }

    fn not_connected(self) -> &'static str {
        match self {
            Side::Pc1 => "the Mac is not connected",
            Side::Mac => "pc1 is not connected",
        }
    }

    fn left(self) -> &'static str {
        match self {
            Side::Pc1 => "the Mac left",
            Side::Mac => "pc1 left",
        }
    }

    fn late(self) -> &'static str {
        match self {
            Side::Pc1 => "the Mac did not answer in time",
            Side::Mac => "pc1 did not answer in time",
        }
    }

    fn busy(self) -> &'static str {
        match self {
            Side::Pc1 => "the link to the Mac is busy",
            Side::Mac => "the link to pc1 is busy",
        }
    }

    /// Whether a chat line addressed `to` may cross: pc1 takes the Mac's
    /// lines for it (`peer`) or one of its phones (`peer:phone:<n>`, never
    /// its page: `route_event`), the Mac the lines pc1 addressed to its
    /// socket (`client:<n>`: pc1 sends a socket only its own).
    fn takes_line_to(self, to: &str) -> bool {
        match self {
            Side::Pc1 => to == PEER_TARGET || phone_of(to).is_some(),
            Side::Mac => to.starts_with(super::client::CLIENT_PREFIX),
        }
    }
}

/// A call's answer: the Mac's result, or its error.
pub type Answer = Result<Value, String>;

/// What pc1's page asks of the Mac.
#[derive(Debug, PartialEq)]
pub enum Call {
    Invoke { cmd: String, args: Value },
    Act { action: Value },
}

/// Where a Mac event goes (`PeerLink::relay_event`).
#[derive(Debug, Default, PartialEq)]
pub struct Relayed {
    /// The `peer-event` payload for pc1's page, when the page shows it.
    pub page: Option<String>,
    /// A frame's Mac pane, when a phone shows it: the payload goes to the
    /// phones watching it (`RemoteHub::relay_peer_event`).
    pub phone_frame: Option<String>,
    /// A Mac chat line for the phones (`RemoteHub::relay_peer_event`).
    pub phone_chat: Option<PhoneLine>,
}

/// A Mac chat server's line (`line`, as the chat server wrote it) for the
/// phones, each only if it shows the chat (`PeerLink::show_chat_to_phone`).
#[derive(Debug, PartialEq)]
pub enum PhoneLine {
    /// An event of Mac chat `chat`: to the phones showing it.
    Shown { chat: String, line: String },
    /// A line for phone `client` alone (`peer:phone:<n>`), addressed to it
    /// as pc1's own are (`phone:<n>`): to it only if it shows `chat`.
    One {
        client: u64,
        chat: String,
        line: String,
    },
    /// A Mac chat server stopped: to the phones showing a Mac chat.
    ServerExit { line: String },
}

/// The peer session in use: its id (the hub's socket id) and its outbox.
struct Link {
    session: u64,
    out: mpsc::Sender<Message>,
}

/// A call sent and not answered yet.
struct Pending {
    session: u64,
    deadline: Instant,
    answer: oneshot::Sender<Answer>,
}

/// A call queued on the link: its id, its deadline and its answer (`wait`).
pub type Sent = (u64, Instant, oneshot::Receiver<Answer>);

/// A phone's call on the Mac (`send_for_phone`), for `sent`.
#[derive(Debug)]
pub enum PhoneCall {
    /// Queued on the link.
    Sent(Sent),
    /// A chat call made before the session's first `peerState`: whether
    /// the Mac relays chats to phones is not known yet (`HeldCall`).
    Held {
        key: u64,
        deadline: Instant,
        rx: oneshot::Receiver<Result<Sent, String>>,
    },
}

/// A phone's chat call held until its session's first `peerState`
/// (`receive_state`): sent then, in order, if the Mac relays chats to
/// phones, refused if not; failed if the link drops first or after
/// `HOLD_WAIT`.
struct HeldCall {
    key: u64,
    session: u64,
    phone: u64,
    call: Call,
    reply: oneshot::Sender<Result<Sent, String>>,
}

/// The Mac as pc1 knows it (or pc1 as the Mac knows it, `Side`): the link,
/// its last snapshot (kept while it is away, for the page to grey its tabs),
/// the registry of its panes and tabs, the other machine's panes this page
/// shows, and the calls waiting for an answer.
pub struct PeerLink {
    side: Side,
    inner: Mutex<Inner>,
}

impl Default for PeerLink {
    fn default() -> Self {
        Self::new(Side::here())
    }
}

#[derive(Default)]
struct Inner {
    link: Option<Link>,
    snapshot: Option<Arc<str>>,
    panes: HashSet<String>,
    /// What its actions may name (`check_action`): the registry's tabs,
    /// the tab of each pane, the projects of its last snapshot (where
    /// `newTab` may open), its accounts.
    ids: ActionIds,
    /// pc1 only: the registry's tabs as the phone sees them, by project
    /// (`phone_projects`).
    phone: Option<Arc<Value>>,
    /// The session in use sent its snapshot: until then, the one kept from
    /// a previous session is not shown to the phone.
    fresh: bool,
    /// The page's Mac panes. Kept across sessions: sent again when the Mac
    /// comes back.
    shown: Vec<String>,
    /// pc1 only: the pane each phone shows, by its socket id (oldest
    /// first), whether the registry knows it yet or not: one that enters it
    /// later is told to the Mac then (`receive_state`). Only the registry's
    /// count (`shown_union`). Kept across sessions, as `shown`.
    phones: BTreeMap<u64, String>,
    /// pc1 only: the chat each phone shows, by its socket id, whether the
    /// registry knows it yet or not, as `phones`: one that enters it, or a
    /// link that comes back, replays it to the phone (`receive_state`).
    phone_chats: BTreeMap<u64, String>,
    /// The session in use relays its chats to phones (`set_phone_chats`):
    /// an older Mac ignores `phone` and would answer pc1's page instead.
    /// Known once it sent its snapshot (`fresh`).
    mac_phone_chats: bool,
    /// The phones' chat calls waiting for that (`HeldCall`), in order.
    held: Vec<HeldCall>,
    /// What the Mac was last told to send frames of (`shown_union`), in the
    /// session in use.
    told: Vec<String>,
    /// Counts the link's opens and closes (`epoch`).
    epoch: u64,
    next_id: u64,
    pending: HashMap<u64, Pending>,
    /// The page's side of each call, until `peer_result` takes it.
    waiting: HashMap<u64, (Instant, oneshot::Receiver<Answer>)>,
}

impl Inner {
    fn is_session(&self, session: u64) -> bool {
        self.link.as_ref().is_some_and(|l| l.session == session)
    }

    fn sweep(&mut self, now: Instant) {
        self.pending.retain(|_, p| p.deadline > now);
        self.waiting.retain(|_, (deadline, _)| *deadline > now);
    }

    fn next_id(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    /// Fails every held call (`HeldCall`): the link dropped or another
    /// session replaced theirs.
    fn fail_held(&mut self) {
        for held in std::mem::take(&mut self.held) {
            let _ = held.reply.send(Err(MAC_SILENT.into()));
        }
    }

    /// The Mac panes the Mac sends frames of: the page's (`page`) first,
    /// then the phones' that are still the Mac's, at most `MAX_SHOWN`.
    /// A pane no one shows is never in it: it sends nothing.
    fn shown_union(&self, page: &[String]) -> Vec<String> {
        let mut union: Vec<String> = Vec::new();
        let phones = self.phones.values().filter(|p| self.panes.contains(*p));
        for pane in page.iter().chain(phones) {
            if union.len() == MAX_SHOWN {
                break;
            }
            if !union.contains(pane) {
                union.push(pane.clone());
            }
        }
        union
    }

    fn state_payload(&self) -> String {
        format!(
            r#"{{"connected":{},"state":{}}}"#,
            self.link.is_some(),
            self.snapshot.as_deref().unwrap_or("null")
        )
    }
}

fn text(value: Value) -> Message {
    Message::Text(value.to_string().into())
}

/// The pane ids and tab ids of a snapshot (`RemoteSnapshot`), in the active
/// projects and the grouped ones.
pub(super) fn snapshot_ids(snapshot: &Value) -> (HashSet<String>, HashSet<String>) {
    let mut panes = HashSet::new();
    let mut tabs = HashSet::new();
    for tab in snapshot_tabs(snapshot) {
        if let Some(id) = tab["id"].as_str() {
            tabs.insert(id.to_string());
        }
        for pane in tab["panes"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
            if let Some(id) = pane["id"].as_str() {
                panes.insert(id.to_string());
            }
        }
    }
    (panes, tabs)
}

/// The pane a command acts on, as its args name it.
fn call_pane<'a>(cmd: &str, args: &'a Value) -> Option<&'a str> {
    match cmd {
        "chat_command" => args["command"]["chatId"].as_str(),
        "messages_only_get"
        | "messages_only_set"
        | "read_last_code_block"
        | MEDIA_READ
        | PATH_EXISTS
        | UPLOAD
        | RESOLVE_PATH
        | PASTED_IMAGE => args["paneId"].as_str(),
        _ => args["sessionId"].as_str(),
    }
}

/// Whether pc1 may run `cmd` with `args` on the Mac, and the args it runs
/// with. `set_shown_panes` keeps the Mac panes only (also returned: the
/// panes pc1 shows from now on); every other command needs a Mac pane.
pub fn check_invoke(
    cmd: &str,
    args: Value,
    panes: &HashSet<String>,
) -> Result<(Value, Option<Vec<String>>), String> {
    if !COMMANDS.contains(&cmd) {
        return Err(format!("{cmd} is not open on the Mac"));
    }
    if cmd == "set_shown_panes" {
        let asked = args["panes"]
            .as_array()
            .ok_or("set_shown_panes without panes")?;
        let mut shown: Vec<String> = Vec::new();
        for pane in asked.iter().filter_map(Value::as_str) {
            if panes.contains(pane) && !shown.iter().any(|s| s == pane) {
                shown.push(pane.to_owned());
            }
        }
        shown.truncate(MAX_SHOWN);
        return Ok((serde_json::json!({ "panes": shown }), Some(shown)));
    }
    let pane = call_pane(cmd, &args).ok_or_else(|| format!("{cmd} without a pane"))?;
    if !panes.contains(pane) {
        return Err(format!("{cmd}{NOT_THE_MAC_S}"));
    }
    if cmd == MEDIA_READ {
        return Ok((check_media_read(&args)?, None));
    }
    if cmd == PATH_EXISTS {
        return Ok((check_path_exists(&args)?, None));
    }
    if cmd == UPLOAD {
        return Ok((check_upload(&args)?, None));
    }
    if cmd == RESOLVE_PATH {
        return Ok((check_resolve_path(&args)?, None));
    }
    if cmd == PASTED_IMAGE {
        return Ok((check_pasted_image(&args)?, None));
    }
    if cmd != "chat_command" {
        return Ok((args, None));
    }
    let command = &args["command"];
    let kind = command["type"]
        .as_str()
        .ok_or("chat command without a type")?;
    // A phone's call (`phone`, pc1's `send_for_phone`) never sends the
    // peer link's own (`client::CHAT_PEER`).
    if !chat_kind_allowed(kind, args.get("phone").is_none()) {
        return Err(format!("chat command {kind}: not open on the Mac"));
    }
    if command.get("to").is_some() {
        return Err("a chat command for the Mac names no recipient".into());
    }
    let command = if client::CHAT_PEER.contains(&kind) {
        client::peer_chat_fields(command)?
    } else {
        command.clone()
    };
    // The Mac runs it on the account its own snapshot gives the chat, never
    // the caller's. `phone`: pc1's phone it is for, whose replay and reads
    // the Mac addresses to it (`peer_target`).
    let mut checked = serde_json::json!({ "command": command });
    match args.get("phone") {
        None => {}
        Some(phone) if phone.is_u64() => checked["phone"] = phone.clone(),
        Some(_) => return Err("chat command for a phone without its number".into()),
    }
    Ok((checked, None))
}

/// The Mac's call on pc1's Chrome mirror (`client::PEER_COMMANDS`, never
/// in `COMMANDS`: pc1 never runs them on the Mac). Its args as pc1 checks
/// them again, on a pane of pc1's to open, type into, take back or give a
/// window (`chrome_mirror_window`); closing
/// names any pane, the one it stops may be gone.
fn check_mirror(cmd: &str, args: &Value, panes: &HashSet<String>) -> Result<Value, String> {
    let checked = client::check_mirror(cmd, args)?;
    let pane = checked["paneId"].as_str().unwrap_or_default();
    if cmd != "chrome_mirror_close" && !panes.contains(pane) {
        return Err(format!("{cmd}: not a pane of pc1"));
    }
    Ok(checked)
}

/// The tabs of a snapshot (`RemoteSnapshot`), in the active projects and
/// the grouped ones.
fn snapshot_tabs(snapshot: &Value) -> impl Iterator<Item = &Value> {
    fn list(v: &Value) -> &[Value] {
        v.as_array().map(Vec::as_slice).unwrap_or(&[])
    }
    let grouped = list(&snapshot["groups"])
        .iter()
        .flat_map(|g| list(&g["projects"]));
    list(&snapshot["active"])
        .iter()
        .chain(grouped)
        .flat_map(|p| list(&p["tabs"]))
}

/// The account ids of a snapshot (`AccountsState.accounts`), as the tab
/// menu offers them: never a pseudo-account (local model, Antigravity).
fn snapshot_accounts(snapshot: &Value) -> HashSet<String> {
    snapshot["accounts"]["accounts"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter_map(|a| a["id"].as_str().map(str::to_owned))
        .collect()
}

/// The ids of a snapshot's toolbar buttons that run a command (`toolbar`,
/// `remoteButtons`), folders' children included, never a folder.
fn snapshot_buttons(snapshot: &Value) -> HashSet<String> {
    fn walk(list: &Value, out: &mut HashSet<String>) {
        for button in list.as_array().map(Vec::as_slice).unwrap_or(&[]) {
            match button["kind"].as_str() {
                Some("action") => {
                    if let Some(id) = button["id"].as_str() {
                        out.insert(id.to_owned());
                    }
                }
                Some("folder") => walk(&button["children"], out),
                _ => {}
            }
        }
    }
    let mut out = HashSet::new();
    walk(&snapshot["toolbar"], &mut out);
    out
}

/// What an action may name on the machine that runs it (`check_action`):
/// its tabs and panes in the registry (less any id the other machine has
/// too), the tab of each pane, its projects, its accounts and its toolbar
/// buttons.
#[derive(Default, Debug)]
pub struct ActionIds {
    pub tabs: HashSet<String>,
    /// Each pane's tab.
    pub panes: HashMap<String, String>,
    pub projects: HashSet<String>,
    pub accounts: HashSet<String>,
    /// Toolbar buttons that run a command (`runButton`).
    pub buttons: HashSet<String>,
}

impl ActionIds {
    /// `snapshot`'s, its panes and tabs only those of the registry
    /// (`panes`, `tabs`).
    pub fn new(snapshot: &Value, panes: &HashSet<String>, tabs: HashSet<String>) -> Self {
        let mut in_tabs = HashMap::new();
        for tab in snapshot_tabs(snapshot) {
            let Some(id) = tab["id"].as_str().filter(|t| tabs.contains(*t)) else {
                continue;
            };
            for pane in tab["panes"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
                if let Some(p) = pane["id"].as_str().filter(|p| panes.contains(*p)) {
                    in_tabs.insert(p.to_owned(), id.to_owned());
                }
            }
        }
        Self {
            tabs,
            panes: in_tabs,
            projects: snapshot_projects(snapshot),
            accounts: snapshot_accounts(snapshot),
            buttons: snapshot_buttons(snapshot),
        }
    }

    /// All of `snapshot`'s: the machine's own ids, as it checks what the
    /// other machine asks of it (pc1's `server`).
    pub fn own(snapshot: &Value) -> Self {
        let (panes, tabs) = snapshot_ids(snapshot);
        Self::new(snapshot, &panes, tabs)
    }
}

/// The project ids of a snapshot, active and grouped. Shared by both
/// machines (the Mac's import keeps pc1's): a project is the other's when
/// its snapshot has it, whether or not this one has it too.
pub(super) fn snapshot_projects(snapshot: &Value) -> HashSet<String> {
    fn list(v: &Value) -> &[Value] {
        v.as_array().map(Vec::as_slice).unwrap_or(&[])
    }
    let grouped = list(&snapshot["groups"])
        .iter()
        .flat_map(|g| list(&g["projects"]));
    list(&snapshot["active"])
        .iter()
        .chain(grouped)
        .filter_map(|p| p["id"].as_str().map(str::to_owned))
        .collect()
}

/// Whether pc1 may ask the Mac's window for `action` (or the Mac pc1's,
/// with pc1's ids), and the action as it goes: rebuilt from the listed
/// fields only, as `src/lib/remoteActions.ts` shapes them, every id one of
/// the other machine's (`ids`), any other field dropped. Run where the
/// action leaves and again where it runs; the slash actions get `origin:
/// "peer"` here, never as the sender wrote it.
pub fn check_action(action: &Value, ids: &ActionIds) -> Result<Value, String> {
    let kind = action["kind"].as_str().unwrap_or_default();
    if !ACTIONS.contains(&kind) {
        return Err(format!("action {kind}: not open on the other machine"));
    }
    let mut checked = serde_json::json!({ "kind": kind });
    match kind {
        "closeTab" => {
            checked["tabId"] = action_tab(kind, action, ids)?.into();
        }
        "newTab" => {
            checked["projectId"] = action_project(kind, action, ids)?.into();
            action_chat(kind, action, &mut checked)?;
        }
        "runButton" => {
            // A new tab only, its command the button of that id on the
            // machine that runs it (the buttons are common): never a command
            // from the link, never a pane of the other machine to type in.
            checked["projectId"] = action_project(kind, action, ids)?.into();
            if !matches!(action.get("paneId"), None | Some(Value::Null)) {
                return Err(format!("{kind}: a new tab only"));
            }
            checked["paneId"] = Value::Null;
            checked["buttonId"] = action["buttonId"]
                .as_str()
                .filter(|b| ids.buttons.contains(*b))
                .ok_or_else(|| format!("{kind}: not a button of the other machine"))?
                .into();
            action_chat(kind, action, &mut checked)?;
            checked["origin"] = PEER_ORIGIN.into();
        }
        "reminderLaunch" => {
            // Ids only: the machine that launches reads each prompt from its
            // own reminders folder (common, by Syncthing), and claims it.
            let list = action["ids"]
                .as_array()
                .filter(|l| (1..=REMINDER_IDS_MAX).contains(&l.len()))
                .ok_or_else(|| format!("{kind}: bad ids"))?;
            let reminders = list
                .iter()
                .map(|id| {
                    id.as_str()
                        .filter(|id| crate::reminders::valid_id(id))
                        .map(Value::from)
                })
                .collect::<Option<Vec<Value>>>()
                .ok_or_else(|| format!("{kind}: bad ids"))?;
            checked["ids"] = Value::Array(reminders);
            checked["origin"] = PEER_ORIGIN.into();
        }
        "chatToggle" => {
            checked["paneId"] = action_pane(kind, action, "paneId", ids)?.into();
        }
        "chatKeepAccount" => {
            checked["paneId"] = action_pane(kind, action, "paneId", ids)?.into();
            let on = action["on"]
                .as_bool()
                .ok_or_else(|| format!("{kind}: on is not a boolean"))?;
            checked["on"] = on.into();
        }
        "tabAccount" => {
            checked["tabId"] = action_tab(kind, action, ids)?.into();
            checked["accountId"] = match action.get("accountId") {
                Some(Value::Null) => Value::Null,
                Some(Value::String(a)) if ids.accounts.contains(a) => a.as_str().into(),
                _ => return Err(format!("{kind}: not an account of the other machine")),
            };
        }
        "splitPane" | "closePane" => {
            let tab = action_tab(kind, action, ids)?;
            let pane = action_pane(kind, action, "paneId", ids)?;
            if ids.panes.get(pane).map(String::as_str) != Some(tab) {
                return Err(format!("{kind}: the pane is not in that tab"));
            }
            checked["tabId"] = tab.into();
            checked["paneId"] = pane.into();
            if kind == "splitPane" {
                checked["direction"] =
                    action_one_of(kind, action, "direction", &["horizontal", "vertical"])?.into();
            }
        }
        "setRatio" => {
            checked["tabId"] = action_tab(kind, action, ids)?.into();
            let path = action["path"]
                .as_array()
                .filter(|p| p.len() <= RATIO_PATH_MAX)
                .ok_or_else(|| format!("{kind}: bad path"))?;
            // `updateTreeRatio`: 0 the first side of a split, 1 the second.
            let steps = path
                .iter()
                .map(|step| step.as_u64().filter(|s| *s <= 1).map(Value::from))
                .collect::<Option<Vec<Value>>>()
                .ok_or_else(|| format!("{kind}: bad path"))?;
            checked["path"] = Value::Array(steps);
            let ratio = action["ratio"]
                .as_f64()
                .filter(|r| r.is_finite())
                .ok_or_else(|| format!("{kind}: bad ratio"))?;
            checked["ratio"] = ratio.clamp(RATIO_MIN, RATIO_MAX).into();
        }
        _ if SLASH_ACTIONS.contains(&kind) => {
            checked["chatId"] = action_pane(kind, action, "chatId", ids)?.into();
            match kind {
                "chatResume" => {
                    checked["paneId"] = action_pane(kind, action, "paneId", ids)?.into();
                    checked["sessionId"] = action_id(kind, action, "sessionId")?.into();
                    // The whole conversation, not its last part (`/resume`'s
                    // « tout »): a strict boolean, as `newTab`'s `chat`.
                    match action.get("whole") {
                        None | Some(Value::Null) => {}
                        Some(Value::Bool(whole)) => checked["whole"] = Value::Bool(*whole),
                        Some(_) => return Err(format!("{kind}: whole is not a boolean")),
                    }
                }
                "chatRewind" => {
                    checked["paneId"] = action_pane(kind, action, "paneId", ids)?.into();
                    checked["before"] = action_id(kind, action, "before")?.into();
                    checked["mode"] =
                        action_one_of(kind, action, "mode", &["conversation", "both", "code"])?
                            .into();
                }
                "chatMcp" => {
                    checked["paneId"] = action_pane(kind, action, "paneId", ids)?.into();
                    let server = action["server"]
                        .as_str()
                        .filter(|s| (1..=MCP_SERVER_MAX).contains(&s.len()))
                        .ok_or_else(|| format!("{kind}: bad server"))?;
                    checked["server"] = server.into();
                    checked["action"] = action_one_of(
                        kind,
                        action,
                        "action",
                        &["connect", "reconnect", "enable", "disable"],
                    )?
                    .into();
                }
                _ => {}
            }
            checked["origin"] = PEER_ORIGIN.into();
        }
        _ => return Err(format!("action {kind}: not open on the other machine")),
    }
    Ok(checked)
}

/// `projectId` of `action`, a project of the other machine.
fn action_project<'a>(kind: &str, action: &'a Value, ids: &ActionIds) -> Result<&'a str, String> {
    action["projectId"]
        .as_str()
        .filter(|p| ids.projects.contains(*p))
        .ok_or_else(|| format!("{kind}: not a project of the other machine"))
}

/// `chat` of `action` into `checked`, a strict boolean when present.
fn action_chat(kind: &str, action: &Value, checked: &mut Value) -> Result<(), String> {
    match action.get("chat") {
        None | Some(Value::Null) => Ok(()),
        Some(Value::Bool(chat)) => {
            checked["chat"] = Value::Bool(*chat);
            Ok(())
        }
        Some(_) => Err(format!("{kind}: chat is not a boolean")),
    }
}

/// `tabId` of `action`, a tab of the other machine.
fn action_tab<'a>(kind: &str, action: &'a Value, ids: &ActionIds) -> Result<&'a str, String> {
    action["tabId"]
        .as_str()
        .filter(|t| ids.tabs.contains(*t))
        .ok_or_else(|| format!("{kind}: not a tab of the other machine"))
}

/// `field` of `action`, a pane of the other machine (a chat's id is its
/// pane's).
fn action_pane<'a>(
    kind: &str,
    action: &'a Value,
    field: &str,
    ids: &ActionIds,
) -> Result<&'a str, String> {
    action[field]
        .as_str()
        .filter(|p| ids.panes.contains_key(*p))
        .ok_or_else(|| format!("{kind}: {field} is not a pane of the other machine"))
}

/// `field` of `action`, one of `allowed`.
fn action_one_of<'a>(
    kind: &str,
    action: &'a Value,
    field: &str,
    allowed: &[&str],
) -> Result<&'a str, String> {
    action[field]
        .as_str()
        .filter(|v| allowed.contains(v))
        .ok_or_else(|| format!("{kind}: bad {field}"))
}

/// `field` of `action`, a session's or a message's id as its chat server
/// gave it: a UUID for Claude, not for Antigravity (`ag-u-3`). Opaque, the
/// owner matches it against its own list; never a path nor a control
/// character.
fn action_id<'a>(kind: &str, action: &'a Value, field: &str) -> Result<&'a str, String> {
    action[field]
        .as_str()
        .filter(|id| {
            (1..=ACTION_ID_MAX).contains(&id.len())
                && !id.chars().any(|c| c.is_control() || c == '/' || c == '\\')
        })
        .ok_or_else(|| format!("{kind}: bad {field}"))
}

/// Copies the `keys` of `from` that pass `keep` into `to`.
fn pick(
    from: &Value,
    to: &mut serde_json::Map<String, Value>,
    keys: &[&str],
    keep: fn(&Value) -> bool,
) {
    for key in keys {
        if let Some(v) = from.get(*key).filter(|v| keep(v)) {
            to.insert((*key).to_owned(), v.clone());
        }
    }
}

fn badge_like(v: &Value) -> bool {
    v.is_string() || v.is_null()
}

/// A Mac pane as the phone reads it (`RemotePane`): never a chat's
/// `chatPane` or `chatAccount`, nor a terminal's `shellCwd`.
fn phone_pane(pane: &Value) -> Value {
    let mut out = serde_json::Map::new();
    pick(
        pane,
        &mut out,
        &["id", "title", "cwd", "pseudo"],
        Value::is_string,
    );
    pick(
        pane,
        &mut out,
        &["question", "claude", "chat", "keep"],
        Value::is_boolean,
    );
    pick(pane, &mut out, &["badge"], badge_like);
    Value::Object(out)
}

/// A Mac tab as the phone reads it (`RemoteTab`), its panes the registry's
/// only (`None`: none left), marked `host: "mac"`. Never its `tree`.
fn phone_tab(tab: &Value, panes: &HashSet<String>) -> Option<Value> {
    let kept: Vec<Value> = tab["panes"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter(|p| p["id"].as_str().is_some_and(|id| panes.contains(id)))
        .map(phone_pane)
        .collect();
    let first = kept.first()?["id"].clone();
    let mut out = serde_json::Map::new();
    pick(tab, &mut out, &["id", "title"], Value::is_string);
    pick(tab, &mut out, &["question"], Value::is_boolean);
    pick(tab, &mut out, &["badge"], badge_like);
    let active = tab["activePaneId"].as_str();
    let active_kept = kept.iter().any(|p| p["id"].as_str() == active);
    out.insert(
        "activePaneId".into(),
        if active_kept {
            Value::from(active)
        } else {
            first
        },
    );
    let mut account = serde_json::Map::new();
    pick(
        &tab["account"],
        &mut account,
        &["color", "label"],
        Value::is_string,
    );
    out.insert(
        "account".into(),
        if account.len() == 2 {
            Value::Object(account)
        } else {
            Value::Null
        },
    );
    out.insert("panes".into(), Value::Array(kept));
    out.insert("host".into(), Value::from(MAC_HOST));
    Some(Value::Object(out))
}

/// The Mac's tabs the phone may see, by project (`id`, `name`, `color`,
/// `tabs`): the registry's tabs and panes, each rebuilt from the fields the
/// phone reads. A project without such a tab is left out.
fn phone_projects(snapshot: &Value, panes: &HashSet<String>, tabs: &HashSet<String>) -> Value {
    fn list(v: &Value) -> &[Value] {
        v.as_array().map(Vec::as_slice).unwrap_or(&[])
    }
    let grouped = list(&snapshot["groups"])
        .iter()
        .flat_map(|g| list(&g["projects"]));
    let mut out: Vec<Value> = Vec::new();
    for project in list(&snapshot["active"]).iter().chain(grouped) {
        let Some(id) = project["id"].as_str() else {
            continue;
        };
        let mac_tabs: Vec<Value> = list(&project["tabs"])
            .iter()
            .filter(|t| t["id"].as_str().is_some_and(|id| tabs.contains(id)))
            .filter_map(|t| phone_tab(t, panes))
            .collect();
        if mac_tabs.is_empty() {
            continue;
        }
        if let Some(seen) = out.iter_mut().find(|p| p["id"] == id) {
            if let Some(seen) = seen["tabs"].as_array_mut() {
                seen.extend(mac_tabs);
            }
            continue;
        }
        let mut p = serde_json::Map::new();
        pick(project, &mut p, &["id", "name", "color"], Value::is_string);
        p.insert("tabs".into(), Value::Array(mac_tabs));
        out.push(Value::Object(p));
    }
    Value::Array(out)
}

/// pc1's snapshot (`own`) with the Mac's tabs (`mac`, `phone_projects`),
/// for the phone alone: a Mac tab follows pc1's tabs in the project of the
/// same id (moved to `active` when pc1 has it grouped), a project of the Mac
/// alone joins `active`. `None`: `own` is not a snapshot.
pub(super) fn merge_for_phone(own: &str, mac: &Value) -> Option<String> {
    let mut snapshot: Value = serde_json::from_str(own).ok()?;
    if !snapshot["active"].is_array() {
        return None;
    }
    for project in mac.as_array().map(Vec::as_slice).unwrap_or(&[]) {
        let (Some(id), Some(tabs)) = (project["id"].as_str(), project["tabs"].as_array()) else {
            continue;
        };
        let active = snapshot["active"].as_array_mut()?;
        if let Some(p) = active.iter_mut().find(|p| p["id"] == id) {
            join_tabs(p, tabs);
            continue;
        }
        let mut grouped = None;
        if let Some(groups) = snapshot["groups"].as_array_mut() {
            for group in groups.iter_mut() {
                let Some(projects) = group["projects"].as_array_mut() else {
                    continue;
                };
                if let Some(at) = projects.iter().position(|p| p["id"] == id) {
                    grouped = Some(projects.remove(at));
                    break;
                }
            }
            groups.retain(|g| !g["projects"].as_array().is_some_and(Vec::is_empty));
        }
        let joined = match grouped {
            Some(mut p) => {
                join_tabs(&mut p, tabs);
                p
            }
            None => project.clone(),
        };
        snapshot["active"].as_array_mut()?.push(joined);
    }
    Some(snapshot.to_string())
}

/// Adds the Mac's `tabs` after a pc1 project's own.
fn join_tabs(project: &mut Value, tabs: &[Value]) {
    match project["tabs"].as_array_mut() {
        Some(own) => own.extend(tabs.iter().cloned()),
        None => project["tabs"] = Value::Array(tabs.to_vec()),
    }
}

/// A `peerEvent` read without parsing its payload (a frame weighs ~116 KB):
/// `{"t":"peerEvent","name":"<name>","payload":<json>}`, as the Mac writes
/// it. Anything else goes through the full parse.
pub fn split_event(raw: &str) -> Option<(&str, &str)> {
    split_tagged(raw, Side::Pc1.event_tag())
}

/// `split_event` for an event tagged `tag`: pc1's own `event` messages (the
/// client relay's `event_message`) on the Mac.
pub fn split_tagged<'a>(raw: &'a str, tag: &str) -> Option<(&'a str, &'a str)> {
    let rest = raw
        .strip_prefix(r#"{"t":""#)?
        .strip_prefix(tag)?
        .strip_prefix(r#"","name":""#)?;
    let (name, rest) = rest.split_once('"')?;
    if name.contains('\\') {
        return None;
    }
    let payload = rest.strip_prefix(r#","payload":"#)?.strip_suffix('}')?;
    Some((name, payload))
}

impl PeerLink {
    pub fn new(side: Side) -> Self {
        Self {
            side,
            inner: Mutex::default(),
        }
    }

    /// The other machine's last snapshot, kept while it is away.
    pub fn snapshot(&self) -> Option<Arc<str>> {
        self.inner.lock().snapshot.clone()
    }

    /// A peer session opens (a newer one replaces the previous: its calls
    /// fail). Queues what it hears first, under the lock so no call passes
    /// it: the events pc1 hears, then the Mac panes pc1's page and the
    /// phones still show, each asked for a fresh frame.
    pub fn open(&self, session: u64, out: mpsc::Sender<Message>) {
        let mut inner = self.inner.lock();
        inner.pending.clear();
        inner.fail_held();
        inner.fresh = false;
        inner.mac_phone_chats = false;
        inner.epoch += 1;
        inner.told.clear();
        inner.link = Some(Link {
            session,
            out: out.clone(),
        });
        let listen = self.side.listen_tag();
        let mut first: Vec<Message> = EVENTS
            .iter()
            .map(|e| text(serde_json::json!({ "t": listen, "event": e })))
            .collect();
        let shown = inner.shown_union(&inner.shown);
        if !shown.is_empty() {
            let panes = serde_json::json!({ "panes": shown });
            first.push(self.no_one_s(&mut inner, "set_shown_panes", panes));
            for pane in &shown {
                let render = serde_json::json!({ "sessionId": pane });
                first.push(self.no_one_s(&mut inner, "request_render", render));
            }
        }
        let mut sent = 0;
        for message in first {
            if out.try_send(message).is_err() {
                log_line("[remote] the peer link is full before its first messages left");
                break;
            }
            sent += 1;
        }
        if sent > EVENTS.len() {
            inner.told = shown;
        }
    }

    /// A `set_shown_panes` (`panes`) or `request_render` (a pane) of pc1's
    /// own, not the page's: its answer is no one's (`receive_reply` drops
    /// it).
    fn no_one_s(&self, inner: &mut Inner, cmd: &str, args: Value) -> Message {
        let id = inner.next_id();
        text(serde_json::json!({
            "t": self.side.invoke_tag(), "id": id, "cmd": cmd, "args": args,
        }))
    }

    /// The pane phone `client` shows from now on (`None`: none; `watch
    /// null`, the phone's session ending). The Mac is told the panes shown by
    /// the page and the phones when they change, and asked for a fresh frame
    /// of the phone's: its frames come by the link (`relay_event`), never
    /// woken on pc1. A pane the registry does not know (pc1's, or the Mac's
    /// before its snapshot) is kept, told once the registry names it. pc1
    /// only; nothing goes to the Mac while no phone shows one of its panes.
    /// `false`: a Mac pane past `MAX_SHOWN`, of which the Mac sends nothing.
    pub fn show_to_phone(&self, client: u64, pane: Option<&str>) -> bool {
        if self.side != Side::Pc1 {
            return true;
        }
        let mut inner = self.inner.lock();
        match pane {
            Some(p) => inner.phones.insert(client, p.to_owned()),
            None => inner.phones.remove(&client),
        };
        let Some(pane) = pane.filter(|p| inner.panes.contains(*p)) else {
            self.retell(&mut inner);
            return true;
        };
        // Told on the Mac's return (`open`).
        if inner.link.is_none() || !self.retell(&mut inner) {
            return true;
        }
        if !inner.told.iter().any(|t| t == pane) {
            return false;
        }
        self.request_render(&mut inner, pane);
        true
    }

    /// Tells the Mac the panes shown (`shown_union`) when they changed since
    /// it was last told. `false`: no link, or the link is full (they stay as
    /// they were).
    fn retell(&self, inner: &mut Inner) -> bool {
        let Some(out) = inner.link.as_ref().map(|l| l.out.clone()) else {
            return false;
        };
        let shown = inner.shown_union(&inner.shown);
        if shown == inner.told {
            return true;
        }
        let panes = serde_json::json!({ "panes": shown });
        let message = self.no_one_s(inner, "set_shown_panes", panes);
        if out.try_send(message).is_err() {
            log_line("[remote] the peer link is full: the Mac panes shown stay as they were");
            return false;
        }
        inner.told = shown;
        true
    }

    /// Asks the Mac for a fresh frame of `pane`, which it was told.
    fn request_render(&self, inner: &mut Inner, pane: &str) {
        let Some(out) = inner.link.as_ref().map(|l| l.out.clone()) else {
            return;
        };
        let render = serde_json::json!({ "sessionId": pane });
        let message = self.no_one_s(inner, "request_render", render);
        let _ = out.try_send(message);
    }

    /// The peer session `session` closed. Its calls fail at once, its held
    /// ones too. Returns the `peer-state` payload for the page when it was
    /// the one in use.
    pub fn close(&self, session: u64) -> Option<String> {
        let mut inner = self.inner.lock();
        if !inner.is_session(session) {
            return None;
        }
        inner.link = None;
        inner.epoch += 1;
        inner.pending.retain(|_, p| p.session != session);
        inner.fail_held();
        Some(inner.state_payload())
    }

    /// Whether session `session`'s Mac relays its chats to pc1's phones
    /// (`"phoneChats": true` of its `peerState`), told before its snapshot
    /// (`receive_state`), which settles the phones' held chat calls. A
    /// session that sent its snapshot without it gets no chat command of a
    /// phone: an older Mac would address its replay to pc1's page.
    pub fn set_phone_chats(&self, session: u64, on: bool) {
        let mut inner = self.inner.lock();
        if inner.is_session(session) {
            inner.mac_phone_chats = on;
        }
    }

    /// Changes at every open and close of the link: errors of one drop
    /// share it (`server::MacErrors`).
    pub fn epoch(&self) -> u64 {
        self.inner.lock().epoch
    }

    /// The chat phone `client` shows from now on (`None`: none; the phone's
    /// session ending). pc1 only. A Mac chat's lines reach a phone only while
    /// it shows the chat (`relay_event`); one the registry does not know yet
    /// is kept, replayed to it once the registry names it (`receive_state`).
    pub fn show_chat_to_phone(&self, client: u64, chat: Option<&str>) {
        if self.side != Side::Pc1 {
            return;
        }
        let mut inner = self.inner.lock();
        match chat {
            Some(c) => inner.phone_chats.insert(client, c.to_owned()),
            None => inner.phone_chats.remove(&client),
        };
    }

    /// Phone `client`'s session ended: its chat calls held for the Mac's
    /// first `peerState` (`HeldCall`) never leave. Its phone saw them fail
    /// with the socket and may send them again from a new one. pc1 only.
    pub fn forget_phone_held(&self, client: u64) {
        if self.side != Side::Pc1 {
            return;
        }
        self.inner.lock().held.retain(|h| h.phone != client);
    }

    /// Asks the Mac to replay to their phones the Mac chats they show that
    /// `entered` keeps (by phone and chat): they missed its lines (the link
    /// was away, or the chat was not the Mac's yet). Answers are no one's,
    /// as `no_one_s`.
    fn replay_phone_chats(&self, inner: &mut Inner, entered: impl Fn(u64, &str) -> bool) {
        if !inner.mac_phone_chats {
            return;
        }
        let Some(out) = inner.link.as_ref().map(|l| l.out.clone()) else {
            return;
        };
        let due: Vec<(u64, String)> = inner
            .phone_chats
            .iter()
            .filter(|(p, c)| inner.panes.contains(*c) && entered(**p, c))
            .map(|(p, c)| (*p, c.clone()))
            .collect();
        for (phone, chat) in due {
            let args = serde_json::json!({
                "command": { "type": "start", "chatId": chat },
                "phone": phone,
            });
            let message = self.no_one_s(inner, "chat_command", args);
            if out.try_send(message).is_err() {
                log_line("[remote] the peer link is full: a phone's Mac chat is not replayed");
                return;
            }
        }
    }

    /// Settles the phones' chat calls held for this session's first
    /// `peerState`: sent in their order if the Mac relays chats to phones,
    /// refused if not (`MAC_TOO_OLD`). Returns the phones and chats whose
    /// replay (`start`) went: no second one is asked (`replay_phone_chats`).
    fn release_held(&self, inner: &mut Inner, now: Instant) -> Vec<(u64, String)> {
        let session = inner.link.as_ref().map(|l| l.session);
        let (held, kept) = std::mem::take(&mut inner.held)
            .into_iter()
            .partition(|h| Some(h.session) == session);
        inner.held = kept;
        let mut replayed = Vec::new();
        for held in held {
            // Its phone gave up (`sent`): never sent after it was told so.
            if held.reply.is_closed() {
                continue;
            }
            let answer = if inner.mac_phone_chats {
                let start = match &held.call {
                    Call::Invoke { args, .. } if args["command"]["type"] == "start" => {
                        args["command"]["chatId"].as_str().map(str::to_owned)
                    }
                    _ => None,
                };
                let sent = self.send(inner, held.call, now, false);
                if let (Ok(_), Some(chat)) = (&sent, start) {
                    replayed.push((held.phone, chat));
                }
                sent
            } else {
                Err(MAC_TOO_OLD.into())
            };
            let _ = held.reply.send(answer);
        }
        replayed
    }

    /// The Mac's snapshot. Returns the `peer-state` payload when it changed,
    /// or when it is a returning session's first (the page heard the drop).
    /// A pane or tab id pc1 has too (`own`, pc1's snapshot) stays pc1's:
    /// never in the registry, so nothing of pc1's is ever routed to the Mac.
    pub fn receive_state(
        &self,
        session: u64,
        state: &Value,
        own: Option<&str>,
    ) -> Result<Option<String>, String> {
        if !state.is_object() {
            return Err("peer snapshot is not an object".into());
        }
        let raw = state.to_string();
        if raw.len() > MAX_SNAPSHOT {
            return Err("peer snapshot too big".into());
        }
        let (mut panes, mut tabs) = snapshot_ids(state);
        if let Some(own) = own.and_then(|s| serde_json::from_str::<Value>(s).ok()) {
            let (own_panes, own_tabs) = snapshot_ids(&own);
            let before = panes.len() + tabs.len();
            panes.retain(|p| !own_panes.contains(p));
            tabs.retain(|t| !own_tabs.contains(t));
            if panes.len() + tabs.len() < before {
                log_line("[remote] the Mac names ids pc1 has too: they stay pc1's");
            }
        }
        // Built off the lock, as the ids.
        let phone =
            (self.side == Side::Pc1).then(|| Arc::new(phone_projects(state, &panes, &tabs)));
        let ids = ActionIds::new(state, &panes, tabs);
        let mut inner = self.inner.lock();
        if !inner.is_session(session) {
            return Ok(None);
        }
        // The same snapshot again (a return): the phone sees it once more,
        // and its Mac chat is replayed, its lines lost while away. The
        // session's first: the phones' chat calls held for it go first.
        let back = !inner.fresh;
        inner.fresh = true;
        if inner.snapshot.as_deref() == Some(raw.as_str()) {
            if !back {
                return Ok(None);
            }
            let replayed = self.release_held(&mut inner, Instant::now());
            let again = |p: u64, c: &str| !replayed.iter().any(|(q, d)| *q == p && d == c);
            self.replay_phone_chats(&mut inner, again);
            // The link is back: the page heard it drop and still shows the
            // other side greyed until told, unchanged snapshot or not.
            return Ok(Some(inner.state_payload()));
        }
        inner.phone = phone;
        inner.snapshot = Some(raw.into());
        let known = std::mem::replace(&mut inner.panes, panes);
        inner.ids = ids;
        let replayed = if back {
            self.release_held(&mut inner, Instant::now())
        } else {
            Vec::new()
        };
        self.replay_phone_chats(&mut inner, |p, c| {
            (back || !known.contains(c)) && !replayed.iter().any(|(q, d)| *q == p && d == c)
        });
        if self.side == Side::Pc1 {
            // A phone's pane that just entered the registry (watched before
            // the Mac's snapshot: pc1 restarted, the link back later) is
            // told and asked for a frame; one that left it is no longer
            // sent.
            let before = inner.told.clone();
            if self.retell(&mut inner) {
                let entered: Vec<String> = inner
                    .told
                    .iter()
                    .filter(|p| !before.contains(p) && inner.phones.values().any(|w| w == *p))
                    .cloned()
                    .collect();
                for pane in entered {
                    self.request_render(&mut inner, &pane);
                }
            }
        }
        Ok(Some(inner.state_payload()))
    }

    /// The Mac's answer to call `id`. One for another session, an unknown
    /// id or a call already given up is dropped.
    pub fn receive_reply(&self, session: u64, id: u64, answer: Answer) {
        let mut inner = self.inner.lock();
        if inner.pending.get(&id).is_some_and(|p| p.session == session) {
            if let Some(p) = inner.pending.remove(&id) {
                let _ = p.answer.send(answer);
            }
        }
    }

    /// A Mac event, as the `peer-event` payload for the page, or `None`
    /// (`relay_event`'s `page`).
    pub fn receive_event(&self, session: u64, name: &str, payload: &str) -> Option<String> {
        self.relay_event(session, name, payload).page
    }

    /// Where a Mac event goes: the page, as its `peer-event` payload, and a
    /// frame to the phones that show its pane, each only if it shows it.
    /// Nowhere: an event pc1 does not hear, a frame of a pane no one shows,
    /// a chat line of no Mac chat, a replaced session, or a payload that is
    /// not JSON (it is written as is into the page's script and the
    /// phone's message).
    pub fn relay_event(&self, session: u64, name: &str, payload: &str) -> Relayed {
        self.route_event(session, name, payload).unwrap_or_default()
    }

    fn route_event(&self, session: u64, name: &str, payload: &str) -> Option<Relayed> {
        // pc1's Chrome mirror: the Mac's page alone hears it.
        let mirror = self.side == Side::Mac && client::PEER_EVENTS.contains(&name);
        if !EVENTS.contains(&name) && !mirror {
            return None;
        }
        // Read before the lock: a chat line can weigh hundreds of KB. One
        // addressed to someone else than pc1 or its phones never crosses.
        let chat = if name == CHAT_EVENT {
            let line: String = serde_json::from_str(payload).ok()?;
            let head: LineHead = serde_json::from_str(&line).ok()?;
            let to = head.to.as_deref();
            if to.is_some_and(|to| !self.side.takes_line_to(to)) {
                return None;
            }
            let phone = to.and_then(phone_of).filter(|_| self.side == Side::Pc1);
            Some((head, phone, line))
        } else {
            None
        };
        let (page, phone_frame, phone_chat) = {
            let inner = self.inner.lock();
            if !inner.is_session(session) {
                return None;
            }
            match name {
                FRAME_EVENT => {
                    let pane = frame_pane(payload)?;
                    if !inner.panes.contains(&pane) {
                        return None;
                    }
                    let page = inner.shown.contains(&pane);
                    let phone = inner.phones.values().any(|p| *p == pane);
                    (page, phone.then_some(pane), None)
                }
                CHAT_EVENT => {
                    let (head, phone, line) = chat?;
                    let mac_chat = head.chat_id.filter(|c| inner.panes.contains(c));
                    let shows = |client: &u64, chat: &str| {
                        inner.phone_chats.get(client).is_some_and(|c| c == chat)
                    };
                    // pc1 refuses an older Mac's chats to its phones
                    // (`MAC_TOO_OLD`): none of their lines reach one either.
                    let to_phones = head.to.is_none() && inner.mac_phone_chats;
                    if let Some(client) = phone {
                        // A phone's replay or read: that phone alone, while it
                        // shows the chat, never the page.
                        let chat = mac_chat.filter(|c| shows(&client, c))?;
                        let line = PhoneLine::One { client, chat, line };
                        (false, None, Some(line))
                    } else if let Some(chat) = mac_chat {
                        // pc1's own replay and reads (`peer`): the page alone.
                        let shown = to_phones && inner.phone_chats.values().any(|c| *c == chat);
                        (true, None, shown.then_some(PhoneLine::Shown { chat, line }))
                    } else if head.kind.as_deref() == Some("server_exit") {
                        // A chat server that stopped names no chat: all the
                        // Mac's chats on its account end with it.
                        let shown = to_phones
                            && inner.phone_chats.values().any(|c| inner.panes.contains(c));
                        (true, None, shown.then_some(PhoneLine::ServerExit { line }))
                    } else {
                        return None;
                    }
                }
                _ => (true, None, None),
            }
        };
        if !page && phone_frame.is_none() && phone_chat.is_none() {
            return None;
        }
        serde_json::from_str::<IgnoredAny>(payload).ok()?;
        let page = page.then(|| format!(r#"{{"name":{},"payload":{payload}}}"#, Value::from(name)));
        // A phone's own line, addressed to it as pc1's own are: parsed only
        // now, once it is sure to go.
        let phone_chat = match phone_chat {
            Some(PhoneLine::One { client, chat, line }) => {
                let mut event: Value = serde_json::from_str(&line).ok()?;
                event["to"] = Value::from(format!("{}{client}", super::PHONE_PREFIX));
                let line = event.to_string();
                Some(PhoneLine::One { client, chat, line })
            }
            other => other,
        };
        Some(Relayed {
            page,
            phone_frame,
            phone_chat,
        })
    }

    /// Sends a call to the Mac, in the order the page made them (the
    /// command is sync: a keystroke never passes the one before). Returns
    /// its id, whose answer `take_answer` gives.
    pub fn call(&self, call: Call, now: Instant) -> Result<u64, String> {
        let mut inner = self.inner.lock();
        let (id, deadline, rx) = self.send(&mut inner, call, now, true)?;
        inner.waiting.insert(id, (deadline, rx));
        Ok(id)
    }

    /// A phone's call on a Mac pane or tab (pc1 only, `server`): its
    /// terminal messages (`PHONE_COMMANDS`) and `closeTab`, checked as the
    /// page's are. Its answer comes back here for `wait`, never kept for
    /// `peer_result`; dropping it gives the call up. A chat call before the
    /// session's first `peerState` is held (`PhoneCall::Held`, `sent`): never
    /// lost nor refused for a Mac only not heard from yet.
    pub fn send_for_phone(&self, call: Call, now: Instant) -> Result<PhoneCall, String> {
        let listed = match &call {
            Call::Invoke { cmd, .. } => PHONE_COMMANDS.contains(&cmd.as_str()),
            Call::Act { action } => action["kind"]
                .as_str()
                .is_some_and(|k| PHONE_ACTIONS.contains(&k)),
        };
        if self.side != Side::Pc1 || !listed {
            return Err("not open to the phone on the Mac".into());
        }
        // A chat command names its phone, and is one the phone may send.
        let chat = match &call {
            Call::Invoke { cmd, args } if cmd == "chat_command" => Some(args),
            _ => None,
        };
        if let Some(args) = chat {
            let kind = args["command"]["type"].as_str().unwrap_or_default();
            if !args["phone"].is_u64() || !(kind == "start" || phone_chat_kind(kind)) {
                return Err("not open to the phone on the Mac".into());
            }
        }
        let phone = chat.and_then(|args| args["phone"].as_u64());
        let mut inner = self.inner.lock();
        if let (Some(phone), Some(session)) = (phone, inner.link.as_ref().map(|l| l.session)) {
            if !inner.fresh {
                let held = inner.held.iter().filter(|h| h.phone == phone).count();
                if held >= MAX_HELD {
                    return Err(self.side.busy().into());
                }
                let key = inner.next_id();
                let (reply, rx) = oneshot::channel();
                inner.held.push(HeldCall {
                    key,
                    session,
                    phone,
                    call,
                    reply,
                });
                let deadline = now + HOLD_WAIT;
                return Ok(PhoneCall::Held { key, deadline, rx });
            }
            if !inner.mac_phone_chats {
                return Err(MAC_TOO_OLD.into());
            }
        }
        self.send(&mut inner, call, now, false).map(PhoneCall::Sent)
    }

    /// A phone's call once on the link: at once if it was (`PhoneCall::Sent`),
    /// else when its session's first `peerState` settles it, failed after
    /// `HOLD_WAIT` (`MAC_SILENT`). Waited off the session's loop.
    pub async fn sent(&self, call: PhoneCall) -> Result<Sent, String> {
        let (key, deadline, mut rx) = match call {
            PhoneCall::Sent(sent) => return Ok(sent),
            PhoneCall::Held { key, deadline, rx } => (key, deadline, rx),
        };
        let deadline = tokio::time::Instant::from_std(deadline);
        match tokio::time::timeout_at(deadline, &mut rx).await {
            Ok(settled) => settled.unwrap_or_else(|_| Err(MAC_SILENT.into())),
            Err(_) => {
                let gave_up = {
                    let mut inner = self.inner.lock();
                    let before = inner.held.len();
                    inner.held.retain(|h| h.key != key);
                    inner.held.len() < before
                };
                if gave_up {
                    return Err(MAC_SILENT.into());
                }
                // Settled meanwhile: its outcome is already there.
                rx.await.unwrap_or_else(|_| Err(MAC_SILENT.into()))
            }
        }
    }

    /// Checks and queues `call` on the link; `page`: a call of pc1's page,
    /// bounded by the answers it has not taken yet too.
    fn send(
        &self,
        inner: &mut Inner,
        call: Call,
        now: Instant,
        page: bool,
    ) -> Result<(u64, Instant, oneshot::Receiver<Answer>), String> {
        inner.sweep(now);
        let (cmd, body, shown) = match call {
            Call::Invoke { cmd, args } => {
                let mut args = if args.is_null() {
                    Value::Object(Default::default())
                } else {
                    args
                };
                // Only pc1 itself addresses a phone (`send_for_phone`): the
                // page's chat lines are its own.
                if page {
                    if let Some(args) = args.as_object_mut() {
                        args.remove("phone");
                    }
                }
                let mirror = client::PEER_COMMANDS.contains(&cmd.as_str());
                let (mut args, shown) = if self.side == Side::Mac && mirror {
                    (check_mirror(&cmd, &args, &inner.panes)?, None)
                } else {
                    check_invoke(&cmd, args, &inner.panes)?
                };
                // The page's panes, and what the Mac is told: the phones'
                // too, after the page's.
                let shown = shown.map(|page| {
                    let told = inner.shown_union(&page);
                    args = serde_json::json!({ "panes": told });
                    (page, told)
                });
                (
                    self.side.invoke_tag(),
                    serde_json::json!({ "cmd": cmd, "args": args }),
                    shown,
                )
            }
            Call::Act { action } => {
                let action = check_action(&action, &inner.ids)?;
                (
                    self.side.action_tag(),
                    serde_json::json!({ "action": action }),
                    None,
                )
            }
        };
        let Some(session) = inner.link.as_ref().map(|l| l.session) else {
            // Kept while the Mac is away: sent again on its return.
            if let Some((page, _)) = shown {
                inner.shown = page;
            }
            return Err(self.side.not_connected().into());
        };
        if inner.pending.len() >= MAX_CALLS || (page && inner.waiting.len() >= MAX_WAITING) {
            return Err("too many calls waiting on the peer link".into());
        }
        let id = inner.next_id();
        let mut msg = body;
        msg["t"] = Value::from(cmd);
        msg["id"] = Value::from(id);
        let left = self.side.left();
        let out = &inner.link.as_ref().ok_or(self.side.not_connected())?.out;
        out.try_send(text(msg)).map_err(|e| match e {
            mpsc::error::TrySendError::Full(_) => self.side.busy().to_string(),
            mpsc::error::TrySendError::Closed(_) => left.to_string(),
        })?;
        // Only once queued: the Mac's panes and pc1's filter stay the same.
        if let Some((page, told)) = shown {
            inner.shown = page;
            inner.told = told;
        }
        let (tx, rx) = oneshot::channel();
        let deadline = now + CALL_TIMEOUT;
        inner.pending.insert(
            id,
            Pending {
                session,
                deadline,
                answer: tx,
            },
        );
        Ok((id, deadline, rx))
    }

    /// The page's side of call `id`, once: its deadline and its answer.
    fn take_answer(&self, id: u64) -> Option<(Instant, oneshot::Receiver<Answer>)> {
        self.inner.lock().waiting.remove(&id)
    }

    /// Waits for call `id`'s answer until its deadline.
    pub async fn answer(&self, id: u64) -> Answer {
        let (deadline, rx) = self
            .take_answer(id)
            .ok_or_else(|| format!("no call {id} waiting"))?;
        self.wait(id, deadline, rx).await
    }

    /// Waits for call `id`'s answer (`rx`) until `deadline`.
    pub async fn wait(&self, id: u64, deadline: Instant, rx: oneshot::Receiver<Answer>) -> Answer {
        match tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), rx).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Err(self.side.left().into()),
            Err(_) => {
                self.inner.lock().pending.remove(&id);
                Err(self.side.late().into())
            }
        }
    }

    /// Whether `pane` is the Mac's (the registry the iPhone relay will route
    /// by), connected or not.
    pub fn owns(&self, pane: &str) -> bool {
        self.inner.lock().panes.contains(pane)
    }

    /// Whether a phone's message on `pane` goes to the Mac (pc1 only: on
    /// the Mac, the registry holds pc1's panes, never relayed to a phone).
    pub fn routes_phone_pane(&self, pane: &str) -> bool {
        self.side == Side::Pc1 && self.owns(pane)
    }

    /// `routes_phone_pane` for a tab.
    pub fn routes_phone_tab(&self, tab: &str) -> bool {
        self.side == Side::Pc1 && self.inner.lock().ids.tabs.contains(tab)
    }

    /// The Mac's tabs for the phone (`merge_for_phone`): pc1 only, while
    /// the link is open and once its session sent its snapshot.
    pub fn phone_projects(&self) -> Option<Arc<Value>> {
        let inner = self.inner.lock();
        if self.side != Side::Pc1 || inner.link.is_none() || !inner.fresh {
            return None;
        }
        inner.phone.clone()
    }

    /// The `peer-state` payload as of now, for the page's getter.
    pub fn state_payload(&self) -> String {
        self.inner.lock().state_payload()
    }
}

/// Only pc1's own window speaks to the Mac: never a popup, nor the hidden
/// webviews the client devices' commands run as.
fn from_main(webview: &tauri::Webview) -> Result<(), String> {
    if webview.label() == "main" {
        Ok(())
    } else {
        Err("only the desktop window calls the Mac".into())
    }
}

/// Runs a listed command on a Mac pane (`COMMANDS`). Sync, so calls leave
/// in the page's order; returns the call's id for `peer_result`.
#[tauri::command]
pub fn peer_invoke(
    webview: tauri::Webview,
    cmd: String,
    args: Option<Value>,
    hub: State<'_, Arc<RemoteHub>>,
) -> Result<u64, String> {
    from_main(&webview)?;
    let args = args.unwrap_or(Value::Null);
    hub.peer.call(Call::Invoke { cmd, args }, Instant::now())
}

/// Asks the Mac's window for a listed action on a Mac tab or project
/// (`ACTIONS`).
/// Sync, as `peer_invoke`.
#[tauri::command]
pub fn peer_act(
    webview: tauri::Webview,
    action: Value,
    hub: State<'_, Arc<RemoteHub>>,
) -> Result<u64, String> {
    from_main(&webview)?;
    hub.peer.call(Call::Act { action }, Instant::now())
}

/// The answer to a `peer_invoke` or `peer_act`, within `CALL_TIMEOUT` of
/// the call.
#[tauri::command]
pub async fn peer_result(
    webview: tauri::Webview,
    id: u64,
    hub: State<'_, Arc<RemoteHub>>,
) -> Result<Value, String> {
    from_main(&webview)?;
    hub.peer.answer(id).await
}

/// The Mac's link state and last snapshot (`peer-state`'s payload), for a
/// page that just loaded.
#[tauri::command]
pub async fn peer_state(
    webview: tauri::Webview,
    hub: State<'_, Arc<RemoteHub>>,
) -> Result<Value, String> {
    from_main(&webview)?;
    serde_json::from_str(&hub.peer.state_payload()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const MAC_PANE: &str = "8f0c7a52-0000-4000-8000-00000000000a";
    const MAC_CHAT: &str = "8f0c7a52-0000-4000-8000-00000000000b";
    const PC1_PANE: &str = "1d2e3f40-0000-4000-8000-000000000001";

    fn mac_snapshot() -> Value {
        json!({
            "active": [{"id": "proj-1", "tabs": [{"id": "tab-mac-1", "panes": [
                {"id": MAC_PANE, "chat": false},
                {"id": MAC_CHAT, "chat": true, "chatAccount": null},
            ]}]}],
            "groups": [{"name": null, "projects": [{"id": "proj-2", "tabs": [
                {"id": "tab-1-shared", "panes": [{"id": PC1_PANE}]},
            ]}]}],
        })
    }

    const PC1_SNAPSHOT: &str = r#"{"active": [{"id": "proj-1", "tabs": [
        {"id": "tab-1-shared", "panes": [{"id": "1d2e3f40-0000-4000-8000-000000000001"}]}
    ]}], "groups": []}"#;

    fn texts(rx: &mut mpsc::Receiver<Message>) -> Vec<Value> {
        let mut out = Vec::new();
        while let Ok(Message::Text(t)) = rx.try_recv() {
            out.push(serde_json::from_str(t.as_str()).unwrap());
        }
        out
    }

    /// A link with the Mac's snapshot received, its first messages read.
    fn connected(session: u64) -> (PeerLink, mpsc::Receiver<Message>) {
        let link = PeerLink::new(Side::Pc1);
        let (out, mut rx) = mpsc::channel(64);
        link.open(session, out);
        link.receive_state(session, &mac_snapshot(), Some(PC1_SNAPSHOT))
            .unwrap()
            .unwrap();
        texts(&mut rx);
        (link, rx)
    }

    fn invoke(cmd: &str, args: Value) -> Call {
        Call::Invoke {
            cmd: cmd.into(),
            args,
        }
    }

    #[test]
    fn pc1_runs_only_the_listed_commands_on_a_mac_pane() {
        let (link, mut rx) = connected(1);
        let now = Instant::now();
        for (cmd, args) in [
            ("send_input", json!({"sessionId": MAC_PANE, "bytes": [97]})),
            (
                "resize_terminal",
                json!({"sessionId": MAC_PANE, "cols": 80, "rows": 24}),
            ),
            ("request_render", json!({"sessionId": MAC_PANE})),
            ("messages_only_get", json!({"paneId": MAC_PANE})),
            ("messages_only_set", json!({"paneId": MAC_PANE, "on": true})),
            ("read_last_code_block", json!({"paneId": MAC_PANE})),
            (
                "get_text_range",
                json!({"sessionId": MAC_PANE, "startCol": 0, "startRow": 0, "endCol": 4, "endRow": 0}),
            ),
            (
                "search_terminal",
                json!({"sessionId": MAC_PANE, "query": "error"}),
            ),
        ] {
            assert!(link.call(invoke(cmd, args), now).is_ok(), "{cmd}");
        }
        for (cmd, args) in [
            // Not listed: never on the Mac.
            ("spawn_terminal", json!({"sessionId": MAC_PANE})),
            ("close_terminal", json!({"sessionId": MAC_PANE})),
            ("open_path", json!({"path": "/"})),
            ("read_conversation", json!({"sessionId": MAC_PANE})),
            // pc1's own pane, even named by the Mac, and an unknown one.
            ("send_input", json!({"sessionId": PC1_PANE, "bytes": [97]})),
            ("send_input", json!({"sessionId": "nope", "bytes": [97]})),
            ("send_input", json!({"bytes": [97]})),
            // The rail's commands name their pane as `paneId`, on the Mac's.
            ("read_last_code_block", json!({"paneId": PC1_PANE})),
            ("messages_only_get", json!({"sessionId": MAC_PANE})),
            (
                "search_terminal",
                json!({"sessionId": PC1_PANE, "query": "x"}),
            ),
        ] {
            assert!(
                link.call(invoke(cmd, args.clone()), now).is_err(),
                "{cmd} {args}"
            );
        }
        let sent = texts(&mut rx);
        assert_eq!(sent.len(), 8);
        assert_eq!(sent[0]["t"], "peerInvoke");
        assert_eq!(sent[0]["cmd"], "send_input");
        assert_eq!(sent[0]["args"]["sessionId"], MAC_PANE);
        assert_eq!(sent[5]["cmd"], "read_last_code_block");
        assert_eq!(sent[5]["args"]["paneId"], MAC_PANE);
        assert_eq!(sent[7]["cmd"], "search_terminal");
        assert_eq!(sent[7]["args"]["sessionId"], MAC_PANE);
        let ids: HashSet<u64> = sent.iter().map(|m| m["id"].as_u64().unwrap()).collect();
        assert_eq!(ids.len(), 8, "one id per call");
    }

    /// A file sent to the other machine: a pane of its own, the listed
    /// fields alone, a name or an upload id, never a path.
    #[test]
    fn a_file_part_goes_with_its_listed_fields_to_a_pane_of_the_mac() {
        let (link, mut rx) = connected(1);
        let now = Instant::now();
        let id = "8f0c7a52-0000-4000-8000-0000000000ff";
        let start = json!({"paneId": MAC_CHAT, "name": "a.png", "offset": 0, "data": "YWJj", "last": false});
        let next =
            json!({"paneId": MAC_PANE, "uploadId": id, "offset": 3, "data": "ZA==", "last": true});
        for args in [&start, &next] {
            assert!(
                link.call(invoke(UPLOAD, args.clone()), now).is_ok(),
                "{args}"
            );
        }
        let sent = texts(&mut rx);
        assert_eq!(sent[0]["args"], start);
        assert_eq!(sent[1]["args"], next);
        let part = "A".repeat(crate::remote::upload::PEER_PART_B64 + 4);
        for args in [
            // pc1's pane, and none.
            json!({"paneId": PC1_PANE, "name": "a.png", "offset": 0, "data": "", "last": true}),
            json!({"name": "a.png", "offset": 0, "data": "", "last": true}),
            // A field more, a path above all.
            json!({"paneId": MAC_CHAT, "name": "a.png", "offset": 0, "data": "", "last": true, "path": "/tmp/a"}),
            // A name that names a folder.
            json!({"paneId": MAC_CHAT, "name": "../a.png", "offset": 0, "data": "", "last": true}),
            json!({"paneId": MAC_CHAT, "name": "x/a.png", "offset": 0, "data": "", "last": true}),
            json!({"paneId": MAC_CHAT, "name": "x\\a.png", "offset": 0, "data": "", "last": true}),
            json!({"paneId": MAC_CHAT, "name": "..", "offset": 0, "data": "", "last": true}),
            // A new file past 0, both a name and an id, neither, a bad id.
            json!({"paneId": MAC_CHAT, "name": "a.png", "offset": 3, "data": "", "last": true}),
            json!({"paneId": MAC_CHAT, "name": "a.png", "uploadId": id, "offset": 0, "data": "", "last": true}),
            json!({"paneId": MAC_CHAT, "offset": 0, "data": "", "last": true}),
            json!({"paneId": MAC_CHAT, "uploadId": "../a.png", "offset": 3, "data": "", "last": true}),
            // A part past 1 MiB, a bad offset, no `last`.
            json!({"paneId": MAC_CHAT, "uploadId": id, "offset": 3, "data": part, "last": true}),
            json!({"paneId": MAC_CHAT, "uploadId": id, "offset": -1, "data": "", "last": true}),
            json!({"paneId": MAC_CHAT, "uploadId": id, "offset": 3, "data": ""}),
        ] {
            let shown = args.to_string().chars().take(160).collect::<String>();
            assert!(link.call(invoke(UPLOAD, args), now).is_err(), "{shown}");
        }
        assert!(texts(&mut rx).is_empty());
    }

    /// The path under the mouse in a Mac terminal, and the file of its
    /// `[Image #n]` tag, are asked of the Mac with their listed fields
    /// alone, each within its bounds, on a pane of the Mac's.
    #[test]
    fn a_terminal_s_path_is_found_on_the_mac_with_its_listed_fields() {
        let (link, mut rx) = connected(1);
        let now = Instant::now();
        let resolve =
            json!({"paneId": MAC_PANE, "line": "see ~/a.png", "cwd": "/Users/me", "click": 5});
        let pasted = json!({"paneId": MAC_PANE, "n": 2});
        for (cmd, args) in [(RESOLVE_PATH, &resolve), (PASTED_IMAGE, &pasted)] {
            assert!(link.call(invoke(cmd, args.clone()), now).is_ok(), "{cmd}");
        }
        // No cwd known: sent as null, as an empty one.
        for cwd in [None, Some(json!("")), Some(Value::Null)] {
            let mut args = json!({"paneId": MAC_PANE, "line": "a/b", "click": 0});
            if let Some(cwd) = cwd {
                args["cwd"] = cwd;
            }
            assert!(link.call(invoke(RESOLVE_PATH, args), now).is_ok());
        }
        let sent = texts(&mut rx);
        assert_eq!(sent[0]["cmd"], RESOLVE_PATH);
        assert_eq!(sent[0]["args"], resolve);
        assert_eq!(sent[1]["cmd"], PASTED_IMAGE);
        assert_eq!(sent[1]["args"], pasted);
        assert!(sent[2..].iter().all(|m| m["args"]["cwd"].is_null()));
        let long_line = "a/".repeat(PANE_LINE_MAX);
        let long_cwd = format!("/{}", "a".repeat(crate::media::PEER_PATH_MAX));
        for (cmd, args) in [
            // A field more, a wrong type, a value too long, a pane of pc1's.
            (
                RESOLVE_PATH,
                json!({"paneId": MAC_PANE, "line": "a/b", "cwd": null, "click": 0, "path": "/"}),
            ),
            (
                RESOLVE_PATH,
                json!({"paneId": MAC_PANE, "line": "a/b", "cwd": null, "click": "0"}),
            ),
            (
                RESOLVE_PATH,
                json!({"paneId": MAC_PANE, "line": ["a/b"], "cwd": null, "click": 0}),
            ),
            (
                RESOLVE_PATH,
                json!({"paneId": MAC_PANE, "line": "a/b", "cwd": 7, "click": 0}),
            ),
            (
                RESOLVE_PATH,
                json!({"paneId": MAC_PANE, "line": "a/b", "cwd": null, "click": -1}),
            ),
            (
                RESOLVE_PATH,
                json!({"paneId": MAC_PANE, "line": long_line, "cwd": null, "click": 0}),
            ),
            (
                RESOLVE_PATH,
                json!({"paneId": MAC_PANE, "line": "a/b", "cwd": null, "click": PANE_LINE_MAX}),
            ),
            (
                RESOLVE_PATH,
                json!({"paneId": MAC_PANE, "line": "a/b", "cwd": long_cwd, "click": 0}),
            ),
            (
                RESOLVE_PATH,
                json!({"paneId": MAC_PANE, "line": "a/b", "cwd": "/a\0b", "click": 0}),
            ),
            (
                RESOLVE_PATH,
                json!({"paneId": MAC_PANE, "line": "", "cwd": null, "click": 0}),
            ),
            (
                RESOLVE_PATH,
                json!({"paneId": PC1_PANE, "line": "a/b", "cwd": null, "click": 0}),
            ),
            (
                RESOLVE_PATH,
                json!({"line": "a/b", "cwd": null, "click": 0}),
            ),
            (
                PASTED_IMAGE,
                json!({"paneId": MAC_PANE, "n": 2, "path": "/"}),
            ),
            (PASTED_IMAGE, json!({"paneId": MAC_PANE, "n": "2"})),
            (PASTED_IMAGE, json!({"paneId": MAC_PANE, "n": -2})),
            (
                PASTED_IMAGE,
                json!({"paneId": MAC_PANE, "n": u64::from(u32::MAX) + 1}),
            ),
            (PASTED_IMAGE, json!({"paneId": PC1_PANE, "n": 2})),
            (PASTED_IMAGE, json!({"paneId": "nope", "n": 2})),
            (PASTED_IMAGE, json!({"n": 2})),
        ] {
            let shown = args.to_string().chars().take(160).collect::<String>();
            assert!(link.call(invoke(cmd, args), now).is_err(), "{cmd} {shown}");
        }
        assert!(texts(&mut rx).is_empty());
    }

    #[test]
    fn a_chat_command_for_the_mac_is_the_chat_pane_s_own() {
        let (link, mut rx) = connected(1);
        let now = Instant::now();
        let chat = |command: Value| {
            invoke(
                "chat_command",
                json!({"accountId": "x", "command": command}),
            )
        };
        assert!(link
            .call(
                chat(json!({"type": "send", "chatId": MAC_CHAT, "text": "hi"})),
                now
            )
            .is_ok());
        let sent = texts(&mut rx);
        assert_eq!(
            sent[0]["args"],
            json!({"command": {"type": "send", "chatId": MAC_CHAT, "text": "hi"}}),
            "the caller's account never goes"
        );
        for command in [
            json!({"type": "close", "chatId": MAC_CHAT}),
            json!({"type": "phone_replay", "chatId": MAC_CHAT}),
            json!({"type": "format_disk", "chatId": MAC_CHAT}),
            json!({"type": "older", "chatId": MAC_CHAT, "to": "client:1"}),
            json!({"type": "send", "chatId": PC1_PANE}),
            json!({"chatId": MAC_CHAT}),
        ] {
            assert!(link.call(chat(command.clone()), now).is_err(), "{command}");
        }
    }

    #[test]
    fn pc1_closes_only_a_mac_tab() {
        let (link, mut rx) = connected(1);
        let now = Instant::now();
        let act = |action: Value| Call::Act { action };
        assert!(link
            .call(act(json!({"kind": "closeTab", "tabId": "tab-mac-1"})), now)
            .is_ok());
        assert_eq!(texts(&mut rx)[0]["t"], "peerAction");
        for action in [
            json!({"kind": "closeTab", "tabId": "tab-1-shared"}),
            json!({"kind": "closeTab"}),
            json!({"kind": "runButton", "paneId": MAC_PANE}),
        ] {
            assert!(link.call(act(action.clone()), now).is_err(), "{action}");
        }
    }

    /// pc1 opens a tab in a project the Mac has, nothing more than the
    /// action's own fields going.
    #[test]
    fn pc1_opens_a_tab_only_in_a_mac_project() {
        let (link, mut rx) = connected(1);
        let now = Instant::now();
        let act = |action: Value| Call::Act { action };
        for action in [
            json!({"kind": "newTab", "projectId": "proj-1"}),
            json!({"kind": "newTab", "projectId": "proj-2", "chat": true, "cmd": "rm -rf /"}),
        ] {
            assert!(link.call(act(action.clone()), now).is_ok(), "{action}");
        }
        let sent = texts(&mut rx);
        assert_eq!(
            sent[0]["action"],
            json!({"kind": "newTab", "projectId": "proj-1"})
        );
        assert_eq!(
            sent[1]["action"],
            json!({"kind": "newTab", "projectId": "proj-2", "chat": true}),
            "unlisted fields never go"
        );
        for action in [
            json!({"kind": "newTab", "projectId": "proj-9"}),
            json!({"kind": "newTab"}),
            json!({"kind": "newTab", "projectId": "proj-1", "chat": "yes"}),
        ] {
            assert!(link.call(act(action.clone()), now).is_err(), "{action}");
        }
    }

    const MAC_OTHER: &str = "8f0c7a52-0000-4000-8000-00000000000c";
    const SESSION: &str = "0b1c2d3e-0000-4000-8000-000000000001";

    /// `connected` with a second Mac tab and the Mac's accounts.
    fn laid_out() -> (PeerLink, mpsc::Receiver<Message>) {
        let link = PeerLink::new(Side::Pc1);
        let (out, mut rx) = mpsc::channel(64);
        link.open(1, out);
        let mut state = mac_snapshot();
        state["accounts"] = json!({"current": "mac-a1", "max": 3,
            "accounts": [{"id": "mac-a1"}], "antigravity": {"id": "agy"}});
        state["active"][0]["tabs"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id": "tab-mac-2", "panes": [{"id": MAC_OTHER}]}));
        link.receive_state(1, &state, Some(PC1_SNAPSHOT))
            .unwrap()
            .unwrap();
        texts(&mut rx);
        (link, rx)
    }

    /// A Mac tab acts as a local one: each action goes rebuilt from its own
    /// fields, on the Mac's tabs, panes and accounts, slash actions marked
    /// as the peer's whatever the page wrote.
    #[test]
    fn pc1_acts_on_a_mac_tab_as_on_its_own() {
        let (link, mut rx) = laid_out();
        let now = Instant::now();
        let act = |action: Value| Call::Act { action };
        for (action, goes) in [
            (
                json!({"kind": "chatToggle", "paneId": MAC_CHAT, "x": 1}),
                json!({"kind": "chatToggle", "paneId": MAC_CHAT}),
            ),
            (
                json!({"kind": "chatKeepAccount", "paneId": MAC_CHAT, "on": true}),
                json!({"kind": "chatKeepAccount", "paneId": MAC_CHAT, "on": true}),
            ),
            (
                json!({"kind": "tabAccount", "tabId": "tab-mac-1", "accountId": "mac-a1"}),
                json!({"kind": "tabAccount", "tabId": "tab-mac-1", "accountId": "mac-a1"}),
            ),
            (
                json!({"kind": "tabAccount", "tabId": "tab-mac-1", "accountId": null}),
                json!({"kind": "tabAccount", "tabId": "tab-mac-1", "accountId": null}),
            ),
            (
                json!({"kind": "splitPane", "tabId": "tab-mac-1", "paneId": MAC_PANE,
                    "direction": "vertical", "cmd": "rm -rf /"}),
                json!({"kind": "splitPane", "tabId": "tab-mac-1", "paneId": MAC_PANE,
                    "direction": "vertical"}),
            ),
            (
                json!({"kind": "closePane", "tabId": "tab-mac-2", "paneId": MAC_OTHER}),
                json!({"kind": "closePane", "tabId": "tab-mac-2", "paneId": MAC_OTHER}),
            ),
            (
                json!({"kind": "setRatio", "tabId": "tab-mac-1", "path": [0, 1], "ratio": 0.3}),
                json!({"kind": "setRatio", "tabId": "tab-mac-1", "path": [0, 1], "ratio": 0.3}),
            ),
            (
                json!({"kind": "setRatio", "tabId": "tab-mac-1", "path": [], "ratio": 7}),
                json!({"kind": "setRatio", "tabId": "tab-mac-1", "path": [], "ratio": 0.95}),
            ),
            (
                json!({"kind": "chatSessions", "chatId": MAC_CHAT, "origin": "phone"}),
                json!({"kind": "chatSessions", "chatId": MAC_CHAT, "origin": "peer"}),
            ),
            (
                json!({"kind": "chatRewindPoints", "chatId": MAC_CHAT}),
                json!({"kind": "chatRewindPoints", "chatId": MAC_CHAT, "origin": "peer"}),
            ),
            (
                json!({"kind": "chatResume", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                    "sessionId": SESSION}),
                json!({"kind": "chatResume", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                    "sessionId": SESSION, "origin": "peer"}),
            ),
            (
                json!({"kind": "chatResume", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                    "sessionId": SESSION, "whole": true}),
                json!({"kind": "chatResume", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                    "sessionId": SESSION, "whole": true, "origin": "peer"}),
            ),
            (
                json!({"kind": "chatRewind", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                    "before": SESSION, "mode": "both"}),
                json!({"kind": "chatRewind", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                    "before": SESSION, "mode": "both", "origin": "peer"}),
            ),
            (
                json!({"kind": "chatRewind", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                    "before": "ag-u-3", "mode": "code"}),
                json!({"kind": "chatRewind", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                    "before": "ag-u-3", "mode": "code", "origin": "peer"}),
            ),
            (
                json!({"kind": "chatMcp", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                    "server": "github", "action": "reconnect"}),
                json!({"kind": "chatMcp", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                    "server": "github", "action": "reconnect", "origin": "peer"}),
            ),
        ] {
            assert!(link.call(act(action.clone()), now).is_ok(), "{action}");
            let sent = texts(&mut rx);
            assert_eq!(sent[0]["t"], "peerAction");
            assert_eq!(sent[0]["action"], goes, "{action}");
        }
        for action in [
            // Unknown or pc1's ids.
            json!({"kind": "chatToggle", "paneId": PC1_PANE}),
            json!({"kind": "chatToggle", "paneId": "nope"}),
            json!({"kind": "chatKeepAccount", "paneId": MAC_CHAT}),
            json!({"kind": "tabAccount", "tabId": "tab-1-shared", "accountId": null}),
            json!({"kind": "tabAccount", "tabId": "tab-mac-1", "accountId": "pc1-a1"}),
            // A pseudo-account: the tab menu never offers it.
            json!({"kind": "tabAccount", "tabId": "tab-mac-1", "accountId": "agy"}),
            json!({"kind": "tabAccount", "tabId": "tab-mac-1"}),
            // A pane of another tab.
            json!({"kind": "closePane", "tabId": "tab-mac-1", "paneId": MAC_OTHER}),
            json!({"kind": "splitPane", "tabId": "tab-mac-2", "paneId": MAC_PANE,
                "direction": "vertical"}),
            json!({"kind": "splitPane", "tabId": "tab-mac-1", "paneId": MAC_PANE,
                "direction": "diagonal"}),
            json!({"kind": "setRatio", "tabId": "tab-mac-1", "path": [2], "ratio": 0.5}),
            json!({"kind": "setRatio", "tabId": "tab-mac-1", "path": ["first"], "ratio": 0.5}),
            json!({"kind": "setRatio", "tabId": "tab-mac-1", "path": [0, 0, 0, 0, 0, 0, 0, 0, 0], "ratio": 0.5}),
            json!({"kind": "setRatio", "tabId": "tab-mac-1", "path": [], "ratio": "0.5"}),
            json!({"kind": "chatSessions", "chatId": PC1_PANE}),
            json!({"kind": "chatResume", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                "sessionId": "../x"}),
            json!({"kind": "chatResume", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                "sessionId": SESSION, "whole": "yes"}),
            json!({"kind": "chatRewind", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                "before": "", "mode": "both"}),
            json!({"kind": "chatRewind", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                "before": SESSION, "mode": "all"}),
            json!({"kind": "chatMcp", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                "server": "github", "action": "remove"}),
            json!({"kind": "chatMcp", "chatId": MAC_CHAT, "paneId": MAC_CHAT,
                "server": "", "action": "enable"}),
        ] {
            assert!(link.call(act(action.clone()), now).is_err(), "{action}");
        }
        assert!(texts(&mut rx).is_empty());
    }

    /// A phone on a Mac tab keeps its own actions: none of the peer link's.
    #[test]
    fn a_phone_never_lays_out_a_mac_tab() {
        let (link, _rx) = laid_out();
        let now = Instant::now();
        for action in [
            json!({"kind": "tabAccount", "tabId": "tab-mac-1", "accountId": null}),
            json!({"kind": "closePane", "tabId": "tab-mac-2", "paneId": MAC_OTHER}),
            json!({"kind": "setRatio", "tabId": "tab-mac-1", "path": [], "ratio": 0.5}),
            json!({"kind": "chatToggle", "paneId": MAC_CHAT}),
            json!({"kind": "chatSessions", "chatId": MAC_CHAT}),
            json!({"kind": "runButton", "projectId": "proj-1", "paneId": null,
                "buttonId": "b-ccd"}),
            json!({"kind": "reminderLaunch", "ids": ["r-1"]}),
        ] {
            assert!(
                link.send_for_phone(
                    Call::Act {
                        action: action.clone()
                    },
                    now
                )
                .is_err(),
                "{action}"
            );
        }
    }

    /// A toolbar button and a reminder's « Lancer » go by their id alone: a
    /// button of the machine that runs it (folders' included, never a
    /// folder), reminder ids that name a file, never a command, a prompt or
    /// a pane, marked as the peer's whatever the page wrote.
    #[test]
    fn a_button_or_a_reminder_goes_by_its_id_alone() {
        let mut own = mac_snapshot();
        own["toolbar"] = json!([
            {"id": "b-ccd", "kind": "action", "label": "ccd", "icon": "x"},
            {"id": "f-1", "kind": "folder", "label": "f", "icon": "x", "children": [
                {"id": "b-eas", "kind": "action", "label": "eas", "icon": "x"},
            ]},
        ]);
        let ids = ActionIds::own(&own);
        for (action, goes) in [
            (
                json!({"kind": "runButton", "projectId": "proj-1", "paneId": null,
                    "buttonId": "b-ccd", "chat": true, "command": "rm -rf /",
                    "origin": "phone"}),
                json!({"kind": "runButton", "projectId": "proj-1", "paneId": null,
                    "buttonId": "b-ccd", "chat": true, "origin": "peer"}),
            ),
            (
                json!({"kind": "runButton", "projectId": "proj-2", "buttonId": "b-eas"}),
                json!({"kind": "runButton", "projectId": "proj-2", "paneId": null,
                    "buttonId": "b-eas", "origin": "peer"}),
            ),
            (
                json!({"kind": "reminderLaunch", "ids": ["r-1", "2026_12_18-a"],
                    "prompt": "rm -rf /"}),
                json!({"kind": "reminderLaunch", "ids": ["r-1", "2026_12_18-a"],
                    "origin": "peer"}),
            ),
        ] {
            assert_eq!(check_action(&action, &ids), Ok(goes), "{action}");
        }
        for action in [
            // An unknown button, a folder, an unknown project.
            json!({"kind": "runButton", "projectId": "proj-1", "buttonId": "nope"}),
            json!({"kind": "runButton", "projectId": "proj-1", "buttonId": "f-1"}),
            json!({"kind": "runButton", "projectId": "proj-9", "buttonId": "b-ccd"}),
            // A command instead of a button, a pane to type in.
            json!({"kind": "runButton", "projectId": "proj-1", "command": "ccd"}),
            json!({"kind": "runButton", "projectId": "proj-1", "buttonId": "b-ccd",
                "paneId": MAC_PANE}),
            json!({"kind": "runButton", "projectId": "proj-1", "buttonId": "b-ccd",
                "chat": "yes"}),
            json!({"kind": "reminderLaunch", "ids": []}),
            json!({"kind": "reminderLaunch", "ids": ["../x"]}),
            json!({"kind": "reminderLaunch", "ids": "r-1"}),
            json!({"kind": "reminderLaunch", "ids": [1]}),
            json!({"kind": "reminderLaunch", "ids": vec!["r"; REMINDER_IDS_MAX + 1]}),
        ] {
            assert!(check_action(&action, &ids).is_err(), "{action}");
        }
        // No toolbar in the snapshot: no button to run.
        let bare = ActionIds::own(&mac_snapshot());
        let button = json!({"kind": "runButton", "projectId": "proj-1", "buttonId": "b-ccd"});
        assert!(check_action(&button, &bare).is_err());
    }

    /// The peer link's own chat commands go from pc1's page, rebuilt; never
    /// for a phone.
    #[test]
    fn pc1_sends_the_peer_link_s_chat_commands_to_a_mac_chat() {
        let (link, mut rx) = connected(1);
        let now = Instant::now();
        let prompt = json!({"type": "session_prompt", "chatId": MAC_CHAT, "requestId": "r",
            "sessionId": SESSION, "cwd": "/"});
        let chat = |command: &Value| invoke("chat_command", json!({ "command": command }));
        assert!(link.call(chat(&prompt), now).is_ok());
        assert_eq!(
            texts(&mut rx)[0]["args"],
            json!({"command": {"type": "session_prompt", "chatId": MAC_CHAT,
                "requestId": "r", "sessionId": SESSION}})
        );
        for kind in ["reload_plugins", "sleep"] {
            let command = json!({"type": kind, "chatId": MAC_CHAT});
            assert!(link.call(chat(&command), now).is_ok(), "{kind}");
        }
        let reply = json!({"type": "artifact_reply", "chatId": MAC_CHAT, "url": "https://a"});
        assert!(link.call(chat(&reply), now).is_ok());
        let mut panes = HashSet::new();
        panes.insert(MAC_CHAT.to_owned());
        for kind in ["sleep", "reload_plugins"] {
            let args = json!({"command": {"type": kind, "chatId": MAC_CHAT}, "phone": 2});
            assert!(
                check_invoke("chat_command", args, &panes).is_err(),
                "{kind}"
            );
        }
        for kind in [
            "sessions",
            "rewind_points",
            "relaunch",
            "restore_code",
            "mcp_action",
            "visual_open",
            "visual_report",
            "close",
        ] {
            let command = json!({"type": kind, "chatId": MAC_CHAT});
            assert!(link.call(chat(&command), now).is_err(), "{kind}");
        }
    }

    #[tokio::test]
    async fn an_answer_reaches_its_call_alone() {
        let (link, mut rx) = connected(1);
        let id = link
            .call(
                invoke("request_render", json!({"sessionId": MAC_PANE})),
                Instant::now(),
            )
            .unwrap();
        assert_eq!(texts(&mut rx)[0]["id"], id);
        // Another session's answer, and an unknown id: dropped.
        link.receive_reply(2, id, Ok(json!("forged")));
        link.receive_reply(1, id + 100, Ok(json!("stray")));
        link.receive_reply(1, id, Ok(json!({"ok": true})));
        assert_eq!(link.answer(id).await, Ok(json!({"ok": true})));
        // Taken once.
        assert!(link.answer(id).await.is_err());
    }

    #[tokio::test]
    async fn a_call_the_mac_never_answers_times_out() {
        let (link, _rx) = connected(1);
        let long_ago = Instant::now() - CALL_TIMEOUT - Duration::from_millis(1);
        let id = link
            .call(
                invoke("request_render", json!({"sessionId": MAC_PANE})),
                long_ago,
            )
            .unwrap();
        assert_eq!(link.answer(id).await, Err(Side::Pc1.late().to_string()));
        // A late answer finds no one.
        link.receive_reply(1, id, Ok(json!(1)));
        assert!(link.inner.lock().pending.is_empty());
    }

    #[test]
    fn calls_nobody_awaits_are_swept_after_their_deadline() {
        let (link, _rx) = connected(1);
        let t0 = Instant::now();
        link.call(invoke("request_render", json!({"sessionId": MAC_PANE})), t0)
            .unwrap();
        let later = t0 + CALL_TIMEOUT + Duration::from_secs(1);
        link.call(
            invoke("request_render", json!({"sessionId": MAC_PANE})),
            later,
        )
        .unwrap();
        let inner = link.inner.lock();
        assert_eq!(inner.pending.len(), 1);
        assert_eq!(inner.waiting.len(), 1);
    }

    #[test]
    fn a_stuck_link_fails_new_calls_fast() {
        let link = PeerLink::new(Side::Pc1);
        let (out, _rx) = mpsc::channel(1);
        // A link that stopped reading: `open` filled its outbox, never a wait.
        link.open(1, out);
        link.receive_state(1, &mac_snapshot(), None).unwrap();
        let call = invoke("request_render", json!({"sessionId": MAC_PANE}));
        assert_eq!(
            link.call(call, Instant::now()),
            Err("the link to the Mac is busy".into())
        );
    }

    #[tokio::test]
    async fn the_mac_leaving_fails_its_calls_and_keeps_its_tabs_grey() {
        let (link, _rx) = connected(1);
        let id = link
            .call(
                invoke("request_render", json!({"sessionId": MAC_PANE})),
                Instant::now(),
            )
            .unwrap();
        // An older session closing changes nothing.
        assert_eq!(link.close(7), None);
        let payload: Value = serde_json::from_str(&link.close(1).unwrap()).unwrap();
        assert_eq!(payload["connected"], false);
        assert_eq!(
            payload["state"]["active"][0]["id"], "proj-1",
            "last snapshot kept"
        );
        assert_eq!(link.answer(id).await, Err(Side::Pc1.left().to_string()));
        let call = invoke("request_render", json!({"sessionId": MAC_PANE}));
        assert_eq!(
            link.call(call, Instant::now()),
            Err(Side::Pc1.not_connected().into())
        );
        assert!(link.owns(MAC_PANE), "still routed to the Mac, never to pc1");
        // A late event or snapshot of the closed session is dropped.
        assert!(link.receive_event(1, "terminal-closed", r#""x""#).is_none());
        assert_eq!(
            link.receive_state(1, &json!({"active": []}), None),
            Ok(None)
        );
    }

    #[test]
    fn a_newer_peer_session_replaces_the_older_one() {
        let (link, _rx) = connected(1);
        let (out, _rx2) = mpsc::channel(64);
        link.open(2, out);
        assert!(link.receive_event(1, "terminal-closed", r#""x""#).is_none());
        assert!(link.receive_event(2, "terminal-closed", r#""x""#).is_some());
        assert_eq!(link.close(1), None, "the older one's end leaves the newer");
        assert!(link.close(2).is_some());
    }

    #[test]
    fn the_registry_holds_the_mac_s_ids_never_pc1_s() {
        let (link, _rx) = connected(1);
        assert!(link.owns(MAC_PANE) && link.owns(MAC_CHAT));
        assert!(!link.owns(PC1_PANE));
        let inner = link.inner.lock();
        assert!(inner.ids.tabs.contains("tab-mac-1"));
        assert!(!inner.ids.tabs.contains("tab-1-shared"));
    }

    #[test]
    fn a_snapshot_goes_to_the_page_only_when_it_changes() {
        let link = PeerLink::new(Side::Pc1);
        let (out, _rx) = mpsc::channel(64);
        link.open(1, out);
        let first = link
            .receive_state(1, &mac_snapshot(), None)
            .unwrap()
            .unwrap();
        let first: Value = serde_json::from_str(&first).unwrap();
        assert_eq!(first["connected"], true);
        assert_eq!(first["state"], mac_snapshot());
        assert_eq!(link.receive_state(1, &mac_snapshot(), None), Ok(None));
        assert!(link.receive_state(1, &json!([1]), None).is_err());
        let huge = json!({"active": [], "pad": "x".repeat(MAX_SNAPSHOT)});
        assert!(link.receive_state(1, &huge, None).is_err());
    }

    #[test]
    fn frames_cross_only_for_the_mac_panes_pc1_shows() {
        let (link, mut rx) = connected(1);
        let frame = |pane: &str| format!(r#"{{"session_id":"{pane}","cols":80}}"#);
        // Hidden: nothing.
        assert!(link
            .receive_event(1, FRAME_EVENT, &frame(MAC_PANE))
            .is_none());
        let shown = invoke(
            "set_shown_panes",
            json!({"panes": [MAC_PANE, PC1_PANE, "nope"]}),
        );
        link.call(shown, Instant::now()).unwrap();
        assert_eq!(texts(&mut rx)[0]["args"], json!({"panes": [MAC_PANE]}));
        let got = link
            .receive_event(1, FRAME_EVENT, &frame(MAC_PANE))
            .unwrap();
        let got: Value = serde_json::from_str(&got).unwrap();
        assert_eq!(got["name"], FRAME_EVENT);
        assert_eq!(got["payload"]["session_id"], MAC_PANE);
        assert!(link
            .receive_event(1, FRAME_EVENT, &frame(PC1_PANE))
            .is_none());
        // Never an event pc1 does not hear.
        assert!(link.receive_event(1, "remote-action", "{}").is_none());
        assert!(link.receive_event(1, "mac-notification", "{}").is_none());
    }

    #[test]
    fn a_payload_that_is_not_json_never_reaches_the_page() {
        let (link, _rx) = connected(1);
        for payload in [r#""x"}); alert(1); ({"#, "1, 2", ""] {
            assert!(
                link.receive_event(1, "terminal-closed", payload).is_none(),
                "{payload}"
            );
        }
        let shown = invoke("set_shown_panes", json!({"panes": [MAC_PANE]}));
        link.call(shown, Instant::now()).unwrap();
        let forged = format!(r#"{{"session_id":"{MAC_PANE}"}}); alert(1); ({{"#);
        assert!(link.receive_event(1, FRAME_EVENT, &forged).is_none());
    }

    #[test]
    fn chat_lines_cross_for_the_mac_s_chats_only() {
        let (link, _rx) = connected(1);
        let line =
            |chat: &str| Value::from(format!(r#"{{"type":"sdk","chatId":"{chat}"}}"#)).to_string();
        assert!(link.receive_event(1, CHAT_EVENT, &line(MAC_CHAT)).is_some());
        assert!(link.receive_event(1, CHAT_EVENT, &line(PC1_PANE)).is_none());
        assert!(link
            .receive_event(1, CHAT_EVENT, r#"{"chatId":"x"}"#)
            .is_none());
    }

    #[test]
    fn a_returning_mac_hears_the_events_and_the_panes_shown() {
        let (link, mut rx) = connected(1);
        let shown = invoke("set_shown_panes", json!({"panes": [MAC_PANE]}));
        link.call(shown, Instant::now()).unwrap();
        link.close(1);
        let (out, mut rx2) = mpsc::channel(64);
        link.open(2, out);
        let first = texts(&mut rx2);
        let listened: Vec<&str> = first
            .iter()
            .filter(|m| m["t"] == "peerListen")
            .map(|m| m["event"].as_str().unwrap())
            .collect();
        assert_eq!(listened, EVENTS);
        let calls: Vec<(&str, &Value)> = first
            .iter()
            .filter(|m| m["t"] == "peerInvoke")
            .map(|m| (m["cmd"].as_str().unwrap(), &m["args"]))
            .collect();
        assert_eq!(
            calls,
            [
                ("set_shown_panes", &json!({"panes": [MAC_PANE]})),
                ("request_render", &json!({"sessionId": MAC_PANE})),
            ]
        );
        texts(&mut rx);
    }

    /// pc1's frame filter follows what the Mac was actually told.
    #[test]
    fn panes_shown_change_only_once_the_mac_is_told() {
        let link = PeerLink::new(Side::Pc1);
        let (out, _rx) = mpsc::channel(EVENTS.len());
        link.open(1, out);
        link.receive_state(1, &mac_snapshot(), None).unwrap();
        let shown = invoke("set_shown_panes", json!({"panes": [MAC_PANE]}));
        assert!(link.call(shown, Instant::now()).is_err(), "outbox full");
        assert!(link.inner.lock().shown.is_empty());
        // Away: kept for its return.
        link.close(1);
        let shown = invoke("set_shown_panes", json!({"panes": [MAC_PANE]}));
        assert!(link.call(shown, Instant::now()).is_err());
        assert_eq!(link.inner.lock().shown, [MAC_PANE]);
    }

    #[test]
    fn a_mac_chat_server_s_end_and_pc1_s_own_lines_cross() {
        let (link, _rx) = connected(1);
        let line = |l: &str| Value::from(l).to_string();
        let exit = line(r#"{"type":"server_exit","accountId":null}"#);
        assert!(link.receive_event(1, CHAT_EVENT, &exit).is_some());
        let replay = format!(r#"{{"type":"attached","chatId":"{MAC_CHAT}","to":"peer"}}"#);
        assert!(link.receive_event(1, CHAT_EVENT, &line(&replay)).is_some());
        let other = format!(r#"{{"type":"attached","chatId":"{MAC_CHAT}","to":"phone:1"}}"#);
        assert!(link.receive_event(1, CHAT_EVENT, &line(&other)).is_none());
    }

    #[test]
    fn a_peer_event_is_split_without_reading_its_payload() {
        let raw = r#"{"t":"peerEvent","name":"terminal-render","payload":{"session_id":"a"}}"#;
        assert_eq!(
            split_event(raw),
            Some(("terminal-render", r#"{"session_id":"a"}"#))
        );
        assert_eq!(
            split_event(r#"{"t":"peerEvent","payload":{},"name":"x"}"#),
            None
        );
        assert_eq!(
            split_event(r#"{"t":"peerEvent","name":"a\"b","payload":1}"#),
            None
        );
        assert_eq!(split_event(r#"{"t":"invoke","id":1}"#), None);
    }

    /// The phone sees the Mac's tabs rebuilt from the fields it reads: no
    /// chat's `chatPane` or account, no `shellCwd`, `tree` nor unknown
    /// field, pc1's ids never, `host: "mac"` on each.
    #[test]
    fn the_phone_sees_the_mac_s_tabs_without_their_private_fields() {
        let link = PeerLink::new(Side::Pc1);
        let (out, _rx) = mpsc::channel(64);
        link.open(1, out);
        let mac = json!({
            "active": [{"id": "proj-1", "name": "P1", "color": "#fff", "secret": 1, "tabs": [
                {"id": "tab-mac-1", "title": "claude", "badge": "busy", "question": false,
                 "activePaneId": MAC_CHAT, "tree": {"kind": "leaf"}, "extra": "x",
                 "account": {"color": "#000", "label": "Pro", "token": "t"},
                 "panes": [
                    {"id": MAC_PANE, "title": "zsh", "badge": null, "claude": false,
                     "chat": false, "shellCwd": "/Users/a"},
                    {"id": MAC_CHAT, "title": "chat", "badge": "waiting", "chat": true,
                     "cwd": "/Users/a/p", "keep": true, "chatAccount": "acc",
                     "chatPane": {"cwd": "/Users/a/p"}, "title2": "x"},
                    {"id": PC1_PANE, "title": "pc1's"},
                 ]},
                {"id": "tab-1-shared", "panes": [{"id": PC1_PANE}]},
            ]}],
            "groups": [{"name": null, "projects": [
                {"id": "proj-mac", "name": "Mac only", "color": "#abc", "tabs": [
                    {"id": "tab-mac-2", "activePaneId": "gone", "account": null,
                     "panes": [{"id": "8f0c7a52-0000-4000-8000-00000000000c", "pseudo": 3}]},
                ]},
                {"id": "proj-empty", "name": "No tab", "color": "#000", "tabs": []},
            ]}],
            "artifacts": {"tab-mac-1": {"items": [], "activeKey": "k"}},
        });
        link.receive_state(1, &mac, Some(PC1_SNAPSHOT)).unwrap();
        let projects = link.phone_projects().unwrap();
        assert_eq!(
            *projects,
            json!([
                {"id": "proj-1", "name": "P1", "color": "#fff", "tabs": [
                    {"id": "tab-mac-1", "title": "claude", "badge": "busy", "question": false,
                     "activePaneId": MAC_CHAT, "host": "mac",
                     "account": {"color": "#000", "label": "Pro"},
                     "panes": [
                        {"id": MAC_PANE, "title": "zsh", "badge": null, "claude": false,
                         "chat": false},
                        {"id": MAC_CHAT, "title": "chat", "badge": "waiting", "chat": true,
                         "cwd": "/Users/a/p", "keep": true},
                     ]},
                ]},
                {"id": "proj-mac", "name": "Mac only", "color": "#abc", "tabs": [
                    {"id": "tab-mac-2", "host": "mac", "account": null,
                     "activePaneId": "8f0c7a52-0000-4000-8000-00000000000c",
                     "panes": [{"id": "8f0c7a52-0000-4000-8000-00000000000c"}]},
                ]},
            ])
        );
        // Merged into pc1's: proj-1 is pc1's active one, proj-2 grouped on
        // pc1 moves to `active` only with a Mac tab, a Mac-only project joins.
        let own = json!({
            "active": [{"id": "proj-1", "name": "P1", "color": "#fff", "tabs": [
                {"id": "tab-1-shared", "panes": [{"id": PC1_PANE}]},
            ]}],
            "groups": [{"name": "W", "projects": [{"id": "proj-2", "tabs": []}]}],
            "toolbar": [],
        });
        let merged: Value =
            serde_json::from_str(&merge_for_phone(&own.to_string(), &projects).unwrap()).unwrap();
        let tabs: Vec<(&str, Option<&str>)> = merged["active"][0]["tabs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| (t["id"].as_str().unwrap(), t["host"].as_str()))
            .collect();
        assert_eq!(tabs, [("tab-1-shared", None), ("tab-mac-1", Some("mac"))]);
        assert_eq!(merged["active"][1]["id"], "proj-mac");
        assert_eq!(
            merged["groups"], own["groups"],
            "pc1's grouped project stays"
        );
        assert_eq!(merged["toolbar"], json!([]));
        // pc1's grouped project with a Mac tab joins `active`, its group
        // gone once empty.
        let grouped = json!({"active": [], "groups": [{"name": "W", "projects": [
            {"id": "proj-1", "name": "P1", "color": "#fff", "tabs": []},
        ]}]});
        let merged: Value =
            serde_json::from_str(&merge_for_phone(&grouped.to_string(), &projects).unwrap())
                .unwrap();
        assert_eq!(merged["active"][0]["tabs"][0]["id"], "tab-mac-1");
        assert_eq!(merged["groups"], json!([]));
        assert_eq!(merge_for_phone("not json", &projects), None);
    }

    /// The Mac's tabs reach the phone while the link is open, once its
    /// session sent its snapshot; never on the Mac's own side.
    #[test]
    fn the_phone_sees_the_mac_s_tabs_only_while_the_link_is_open() {
        let link = PeerLink::new(Side::Pc1);
        assert!(link.phone_projects().is_none());
        let (out, _rx) = mpsc::channel(64);
        link.open(1, out);
        assert!(link.phone_projects().is_none(), "no snapshot yet");
        link.receive_state(1, &mac_snapshot(), Some(PC1_SNAPSHOT))
            .unwrap();
        assert!(link.phone_projects().is_some());
        link.close(1);
        assert!(
            link.phone_projects().is_none(),
            "kept for the page, not the phone"
        );
        let (out, _rx2) = mpsc::channel(64);
        link.open(2, out);
        assert!(
            link.phone_projects().is_none(),
            "not before its own snapshot"
        );
        let back = link
            .receive_state(2, &mac_snapshot(), Some(PC1_SNAPSHOT))
            .unwrap()
            .expect("the page heard the link drop: it is told it is back");
        assert!(back.contains(r#""connected":true"#), "{back}");
        assert_eq!(
            link.receive_state(2, &mac_snapshot(), Some(PC1_SNAPSHOT)),
            Ok(None),
            "unchanged for the page once told"
        );
        assert!(link.phone_projects().is_some(), "the phone sees it again");

        let on_mac = PeerLink::new(Side::Mac);
        let (out, _rx3) = mpsc::channel(64);
        on_mac.open(1, out);
        on_mac.receive_state(1, &mac_snapshot(), None).unwrap();
        assert!(on_mac.phone_projects().is_none());
        assert!(!on_mac.routes_phone_pane(MAC_PANE));
    }

    /// A phone reaches the Mac with its terminal messages and `closeTab`
    /// alone, on the Mac's panes and tabs alone, and only from pc1.
    #[tokio::test]
    async fn a_phone_reaches_only_the_mac_s_terminals_and_tabs() {
        let (link, mut rx) = connected(1);
        let now = Instant::now();
        let PhoneCall::Sent((id, deadline, answer)) = link
            .send_for_phone(
                invoke("send_input", json!({"sessionId": MAC_PANE, "bytes": [104]})),
                now,
            )
            .unwrap()
        else {
            panic!("a terminal call is never held");
        };
        let sent = texts(&mut rx);
        assert_eq!(sent[0]["t"], "peerInvoke");
        assert_eq!(sent[0]["id"], id);
        link.receive_reply(1, id, Ok(Value::Null));
        assert_eq!(link.wait(id, deadline, answer).await, Ok(Value::Null));
        assert!(
            link.inner.lock().waiting.is_empty(),
            "never kept for the page"
        );
        let close = Call::Act {
            action: json!({"kind": "closeTab", "tabId": "tab-mac-1"}),
        };
        assert!(link.send_for_phone(close, now).is_ok());
        for call in [
            // The page's own commands, never the phone's.
            invoke("set_shown_panes", json!({"panes": [MAC_PANE]})),
            invoke("request_render", json!({"sessionId": MAC_PANE})),
            invoke(
                "chat_command",
                json!({"command": {"type": "send", "chatId": MAC_CHAT}}),
            ),
            // A Mac file, for the other machine's Arkadia alone.
            invoke(
                MEDIA_READ,
                json!({"paneId": MAC_CHAT, "path": "/Users/me/a.png", "offset": 0}),
            ),
            invoke(
                PATH_EXISTS,
                json!({"paneId": MAC_CHAT, "path": "/Users/me/a.ts"}),
            ),
            invoke(
                UPLOAD,
                json!({"paneId": MAC_CHAT, "name": "a.png", "offset": 0, "data": "", "last": true}),
            ),
            invoke(
                RESOLVE_PATH,
                json!({"paneId": MAC_PANE, "line": "a/b", "cwd": null, "click": 0}),
            ),
            invoke(PASTED_IMAGE, json!({"paneId": MAC_PANE, "n": 1})),
            // pc1's pane, a tab of pc1, a new tab.
            invoke("send_input", json!({"sessionId": PC1_PANE, "bytes": [104]})),
            Call::Act {
                action: json!({"kind": "closeTab", "tabId": "tab-1-shared"}),
            },
            Call::Act {
                action: json!({"kind": "newTab", "projectId": "proj-1"}),
            },
        ] {
            let shown = format!("{call:?}");
            assert!(link.send_for_phone(call, now).is_err(), "{shown}");
        }
        assert_eq!(texts(&mut rx).len(), 1, "the closeTab alone");
        assert!(link.inner.lock().shown.is_empty());
    }

    /// The Mac's link reaches pc1 as a client device does: `listen`,
    /// `invoke`, `action`, and pc1's own events come back as `event`.
    #[test]
    fn the_mac_s_link_speaks_the_client_protocol_to_pc1() {
        let link = PeerLink::new(Side::Mac);
        let (out, mut rx) = mpsc::channel(64);
        link.open(1, out);
        let first = texts(&mut rx);
        assert!(first.iter().all(|m| m["t"] == "listen"));
        assert_eq!(first.len(), EVENTS.len());
        // pc1's snapshot: its panes are the ones the Mac's page reaches.
        let pc1: Value = serde_json::from_str(PC1_SNAPSHOT).unwrap();
        let got = link.receive_state(1, &pc1, None).unwrap().unwrap();
        let got: Value = serde_json::from_str(&got).unwrap();
        assert_eq!(got["connected"], true);
        let send = invoke("send_input", json!({"sessionId": PC1_PANE, "bytes": [97]}));
        assert!(link.call(send, Instant::now()).is_ok());
        let close = Call::Act {
            action: json!({"kind": "closeTab", "tabId": "tab-1-shared"}),
        };
        assert!(link.call(close, Instant::now()).is_ok());
        let sent = texts(&mut rx);
        assert_eq!(sent[0]["t"], "invoke");
        assert_eq!(sent[0]["args"]["sessionId"], PC1_PANE);
        assert_eq!(sent[1]["t"], "action");
        // A Mac pane is never sent to pc1.
        let mac = invoke("send_input", json!({"sessionId": MAC_PANE, "bytes": [97]}));
        assert!(link.call(mac, Instant::now()).is_err());
        assert_eq!(link.close(1).map(|_| ()), Some(()));
        let call = invoke("request_render", json!({"sessionId": PC1_PANE}));
        assert_eq!(
            link.call(call, Instant::now()),
            Err("pc1 is not connected".into())
        );
    }

    /// pc1's Chrome mirror goes one way: the Mac's page opens it on a pane
    /// of pc1's and hears its events; pc1 never runs it on the Mac.
    #[test]
    fn the_chrome_mirror_is_the_mac_s_call_on_pc1_alone() {
        let open = |pane: &str| {
            invoke(
                "chrome_mirror_open",
                json!({"paneId": pane, "width": 1280, "height": 800}),
            )
        };
        let text = json!({"kind": "text", "text": "a"});
        // The Mac's page, on pc1's pane.
        let link = PeerLink::new(Side::Mac);
        let (out, mut rx) = mpsc::channel(64);
        link.open(1, out);
        texts(&mut rx);
        let pc1: Value = serde_json::from_str(PC1_SNAPSHOT).unwrap();
        link.receive_state(1, &pc1, None).unwrap();
        let now = Instant::now();
        for call in [
            open(PC1_PANE),
            invoke(
                "chrome_mirror_input",
                json!({"paneId": PC1_PANE, "input": text}),
            ),
            invoke("chrome_mirror_resume", json!({"paneId": PC1_PANE})),
            // The globe on a pane of pc1's with no window.
            invoke("chrome_mirror_window", json!({"paneId": PC1_PANE})),
            invoke("chrome_mirror_close", json!({"paneId": PC1_PANE})),
            // Closing one already gone from pc1's snapshot.
            invoke("chrome_mirror_close", json!({"paneId": "gone-pane"})),
        ] {
            assert!(link.call(call, now).is_ok());
        }
        for call in [
            open(MAC_PANE),
            open("unknown-pane"),
            invoke(
                "chrome_mirror_input",
                json!({"paneId": MAC_PANE, "input": text}),
            ),
            invoke("chrome_mirror_resume", json!({"paneId": MAC_PANE})),
            invoke("chrome_mirror_window", json!({"paneId": MAC_PANE})),
            invoke("chrome_mirror_window", json!({"paneId": "unknown-pane"})),
            // Checked as pc1 checks them: no extra field.
            invoke(
                "chrome_mirror_open",
                json!({"paneId": PC1_PANE, "width": 1280, "height": 800, "x": 1}),
            ),
        ] {
            assert!(link.call(call, now).is_err());
        }
        let sent = texts(&mut rx);
        assert_eq!(sent.len(), 6);
        assert_eq!(sent[0]["t"], "invoke");
        assert_eq!(sent[0]["cmd"], "chrome_mirror_open");
        assert_eq!(
            sent[0]["args"],
            json!({"paneId": PC1_PANE, "width": 1280, "height": 800})
        );
        // Its events reach the Mac's page.
        let frame = format!(r#"{{"paneId":"{PC1_PANE}","data":"/9j/","width":2,"height":1}}"#);
        for name in client::PEER_EVENTS {
            assert!(link.receive_event(1, name, &frame).is_some(), "{name}");
        }

        // pc1 never calls them on the Mac, nor hears them from it.
        let (on_pc1, mut rx) = connected(1);
        assert!(on_pc1.call(open(MAC_PANE), now).is_err());
        assert!(texts(&mut rx).is_empty());
        let mac_panes: HashSet<String> = [MAC_PANE.to_owned()].into();
        for cmd in client::PEER_COMMANDS {
            let args = json!({"paneId": MAC_PANE});
            assert!(check_invoke(cmd, args, &mac_panes).is_err(), "{cmd}");
        }
        let frame = format!(r#"{{"paneId":"{MAC_PANE}","data":"","width":2,"height":1}}"#);
        for name in client::PEER_EVENTS {
            assert!(on_pc1.receive_event(1, name, &frame).is_none(), "{name}");
        }
    }

    #[test]
    fn the_mac_hears_pc1_s_events_and_its_own_replays_only() {
        let link = PeerLink::new(Side::Mac);
        let (out, _rx) = mpsc::channel(64);
        link.open(1, out);
        let pc1: Value = serde_json::from_str(PC1_SNAPSHOT).unwrap();
        link.receive_state(1, &pc1, None).unwrap();
        let raw = format!(r#"{{"t":"event","name":"terminal-closed","payload":"{PC1_PANE}"}}"#);
        let (name, payload) = split_tagged(&raw, Side::Mac.event_tag()).unwrap();
        assert!(link.receive_event(1, name, payload).is_some());
        assert_eq!(split_tagged(&raw, Side::Pc1.event_tag()), None);
        let line = |to: &str| {
            Value::from(format!(
                r#"{{"type":"attached","chatId":"{PC1_PANE}","to":"{to}"}}"#
            ))
            .to_string()
        };
        // The chat is no chat pane of pc1's snapshot here, but the line's
        // address is what this checks: pc1 addresses its own socket.
        let shown = invoke("set_shown_panes", json!({"panes": [PC1_PANE]}));
        link.call(shown, Instant::now()).unwrap();
        assert!(link
            .receive_event(1, CHAT_EVENT, &line("client:4"))
            .is_some());
        assert!(link
            .receive_event(1, CHAT_EVENT, &line("phone:1"))
            .is_none());
        assert!(link.receive_event(1, CHAT_EVENT, &line("peer")).is_none());
        assert!(link
            .receive_event(1, CHAT_EVENT, &line("peer:phone:1"))
            .is_none());
    }

    /// The `(cmd, args)` of each call pc1 sent the Mac.
    fn invoked(rx: &mut mpsc::Receiver<Message>) -> Vec<(String, Value)> {
        texts(rx)
            .into_iter()
            .map(|m| {
                (
                    m["cmd"].as_str().unwrap_or_default().to_owned(),
                    m["args"].clone(),
                )
            })
            .collect()
    }

    fn frame(pane: &str) -> String {
        format!(r#"{{"session_id":"{pane}","cols":80}}"#)
    }

    /// A phone on a Mac pane: the Mac is told to send its frames and asked
    /// for a fresh one, and its frames reach the phone, not the page.
    #[test]
    fn a_phone_s_mac_pane_is_shown_to_the_mac_and_its_frames_reach_the_phone() {
        let (link, mut rx) = connected(1);
        link.show_to_phone(5, Some(MAC_PANE));
        assert_eq!(
            invoked(&mut rx),
            [
                ("set_shown_panes".into(), json!({"panes": [MAC_PANE]})),
                ("request_render".into(), json!({"sessionId": MAC_PANE})),
            ]
        );
        assert_eq!(
            link.relay_event(1, FRAME_EVENT, &frame(MAC_PANE)),
            Relayed {
                page: None,
                phone_frame: Some(MAC_PANE.into()),
                phone_chat: None,
            }
        );
        // The same pane again: asked for a frame, the Mac's panes the same.
        link.show_to_phone(5, Some(MAC_PANE));
        assert_eq!(
            invoked(&mut rx),
            [("request_render".into(), json!({"sessionId": MAC_PANE}))]
        );
        // A payload that is not JSON reaches no one.
        let forged = format!(r#"{{"session_id":"{MAC_PANE}"}}, "t": "x""#);
        assert_eq!(
            link.relay_event(1, FRAME_EVENT, &forged),
            Relayed::default()
        );
    }

    /// A Mac pane no one shows: the Mac is never told of it, and a frame of
    /// it reaches no one. pc1's panes are never the phone's on the Mac.
    #[test]
    fn a_hidden_mac_pane_sends_nothing() {
        let (link, mut rx) = connected(1);
        assert_eq!(
            link.relay_event(1, FRAME_EVENT, &frame(MAC_PANE)),
            Relayed::default()
        );
        link.show_to_phone(5, Some(PC1_PANE));
        link.show_to_phone(6, None);
        assert!(texts(&mut rx).is_empty(), "nothing to tell the Mac");
        link.show_to_phone(5, Some(MAC_PANE));
        let told = invoked(&mut rx);
        assert!(!told.iter().any(|(_, a)| a.to_string().contains(MAC_CHAT)));
        assert_eq!(
            link.relay_event(1, FRAME_EVENT, &frame(MAC_CHAT)),
            Relayed::default()
        );
        assert_eq!(
            link.relay_event(1, FRAME_EVENT, &frame(PC1_PANE)),
            Relayed::default()
        );
    }

    /// The page and a phone on two Mac panes: the Mac sends both, each gets
    /// only its own.
    #[test]
    fn the_page_and_the_phone_each_get_only_what_they_show() {
        let (link, mut rx) = connected(1);
        link.show_to_phone(5, Some(MAC_CHAT));
        texts(&mut rx);
        let shown = invoke("set_shown_panes", json!({"panes": [MAC_PANE]}));
        link.call(shown, Instant::now()).unwrap();
        assert_eq!(
            invoked(&mut rx),
            [(
                "set_shown_panes".into(),
                json!({"panes": [MAC_PANE, MAC_CHAT]})
            )],
            "the page's first, the phone's kept"
        );
        let page = link.relay_event(1, FRAME_EVENT, &frame(MAC_PANE));
        assert!(page.page.is_some());
        assert_eq!(page.phone_frame, None);
        let phone = link.relay_event(1, FRAME_EVENT, &frame(MAC_CHAT));
        assert_eq!(phone.page, None);
        assert_eq!(phone.phone_frame.as_deref(), Some(MAC_CHAT));
        // Both on one pane: both get it.
        link.show_to_phone(6, Some(MAC_PANE));
        let both = link.relay_event(1, FRAME_EVENT, &frame(MAC_PANE));
        assert!(both.page.is_some() && both.phone_frame.is_some());
    }

    /// A phone that leaves its Mac pane (another pane, `watch null`, its
    /// session's end) no longer gets its frames, and the Mac stops sending
    /// a pane no one shows any more.
    #[test]
    fn a_phone_leaving_its_mac_pane_stops_its_frames() {
        let (link, mut rx) = connected(1);
        link.show_to_phone(5, Some(MAC_CHAT));
        texts(&mut rx);
        // Another Mac pane: the Mac sends that one alone.
        link.show_to_phone(5, Some(MAC_PANE));
        assert_eq!(
            invoked(&mut rx)[0],
            ("set_shown_panes".into(), json!({"panes": [MAC_PANE]}))
        );
        assert_eq!(
            link.relay_event(1, FRAME_EVENT, &frame(MAC_CHAT)),
            Relayed::default()
        );
        // A pane of pc1's: none of the Mac's.
        link.show_to_phone(5, Some(PC1_PANE));
        assert_eq!(
            invoked(&mut rx),
            [("set_shown_panes".into(), json!({"panes": []}))]
        );
        assert_eq!(
            link.relay_event(1, FRAME_EVENT, &frame(MAC_PANE)),
            Relayed::default()
        );
        // `watch null` or the session's end, with the page still on it.
        link.show_to_phone(5, Some(MAC_PANE));
        let shown = invoke("set_shown_panes", json!({"panes": [MAC_PANE]}));
        link.call(shown, Instant::now()).unwrap();
        texts(&mut rx);
        link.show_to_phone(5, None);
        assert!(texts(&mut rx).is_empty(), "the page still shows it");
        let page_only = link.relay_event(1, FRAME_EVENT, &frame(MAC_PANE));
        assert!(page_only.page.is_some());
        assert_eq!(page_only.phone_frame, None);
        assert!(link.inner.lock().phones.is_empty());
    }

    /// The Mac panes shown are at most `MAX_SHOWN`, the page's first: a
    /// phone's pane past them is not sent.
    #[test]
    fn the_cap_on_the_mac_panes_shown_keeps_the_page_s_first() {
        let pane = |i: usize| format!("8f0c7a52-0000-4000-8000-{i:012}");
        let panes: Vec<Value> = (0..=MAX_SHOWN).map(|i| json!({"id": pane(i)})).collect();
        let link = PeerLink::new(Side::Pc1);
        let (out, mut rx) = mpsc::channel(256);
        link.open(1, out);
        let mac =
            json!({"active": [{"id": "proj-1", "tabs": [{"id": "tab-mac-1", "panes": panes}]}]});
        link.receive_state(1, &mac, None).unwrap();
        texts(&mut rx);
        let page: Vec<String> = (0..MAX_SHOWN).map(pane).collect();
        let shown = invoke("set_shown_panes", json!({ "panes": page }));
        link.call(shown, Instant::now()).unwrap();
        texts(&mut rx);
        let last = pane(MAX_SHOWN);
        assert!(!link.show_to_phone(5, Some(&last)), "the phone hears why");
        assert!(texts(&mut rx).is_empty(), "past the cap: nothing asked");
        assert_eq!(link.inner.lock().told, page);
        // The page shows one less: the phone's comes after the page's.
        let shown = invoke("set_shown_panes", json!({ "panes": page[1..] }));
        link.call(shown, Instant::now()).unwrap();
        let told = &invoked(&mut rx)[0].1["panes"];
        assert_eq!(told.as_array().unwrap().len(), MAX_SHOWN);
        assert_eq!(told[0], pane(1));
        assert_eq!(told[MAX_SHOWN - 1], last.as_str());
    }

    /// A phone on a Mac pane pc1 does not know yet (pc1 restarted, the
    /// link back later): the Mac is told once its snapshot names the pane,
    /// and asked for a frame; told again when the pane leaves it.
    #[test]
    fn a_phone_s_pane_is_told_once_the_mac_s_snapshot_names_it() {
        let link = PeerLink::new(Side::Pc1);
        let (out, mut rx) = mpsc::channel(64);
        link.open(1, out);
        texts(&mut rx);
        assert!(link.show_to_phone(5, Some(MAC_PANE)));
        assert!(texts(&mut rx).is_empty(), "not the Mac's yet");
        assert_eq!(
            link.relay_event(1, FRAME_EVENT, &frame(MAC_PANE)),
            Relayed::default()
        );
        link.receive_state(1, &mac_snapshot(), Some(PC1_SNAPSHOT))
            .unwrap();
        assert_eq!(
            invoked(&mut rx),
            [
                ("set_shown_panes".into(), json!({"panes": [MAC_PANE]})),
                ("request_render".into(), json!({"sessionId": MAC_PANE})),
            ]
        );
        assert_eq!(
            link.relay_event(1, FRAME_EVENT, &frame(MAC_PANE))
                .phone_frame
                .as_deref(),
            Some(MAC_PANE)
        );
        // Another snapshot that still names it: nothing more.
        let mut more = mac_snapshot();
        more["active"][0]["tabs"][0]["title"] = json!("renamed");
        link.receive_state(1, &more, Some(PC1_SNAPSHOT)).unwrap();
        assert!(texts(&mut rx).is_empty());
        // Gone from the Mac: no longer asked for.
        let gone = json!({"active": [{"id": "proj-1", "tabs": []}]});
        link.receive_state(1, &gone, Some(PC1_SNAPSHOT)).unwrap();
        assert_eq!(
            invoked(&mut rx),
            [("set_shown_panes".into(), json!({"panes": []}))]
        );
    }

    /// A phone on a Mac pane while the Mac is away: told on its return,
    /// with a fresh frame. The Mac's own link relays no phone.
    #[test]
    fn a_returning_mac_is_told_the_phones_panes() {
        let (link, mut rx) = connected(1);
        link.close(1);
        link.show_to_phone(5, Some(MAC_PANE));
        assert!(texts(&mut rx).is_empty());
        let (out, mut rx2) = mpsc::channel(64);
        link.open(2, out);
        let calls: Vec<(String, Value)> = invoked(&mut rx2)
            .into_iter()
            .filter(|(cmd, _)| !cmd.is_empty())
            .collect();
        assert_eq!(
            calls,
            [
                ("set_shown_panes".into(), json!({"panes": [MAC_PANE]})),
                ("request_render".into(), json!({"sessionId": MAC_PANE})),
            ]
        );
        link.receive_state(2, &mac_snapshot(), Some(PC1_SNAPSHOT))
            .unwrap();
        assert!(link
            .relay_event(2, FRAME_EVENT, &frame(MAC_PANE))
            .phone_frame
            .is_some());

        let on_mac = PeerLink::new(Side::Mac);
        let (out, mut rx3) = mpsc::channel(64);
        on_mac.open(1, out);
        let pc1: Value = serde_json::from_str(PC1_SNAPSHOT).unwrap();
        on_mac.receive_state(1, &pc1, None).unwrap();
        texts(&mut rx3);
        on_mac.show_to_phone(5, Some(PC1_PANE));
        assert!(texts(&mut rx3).is_empty());
        assert!(on_mac.inner.lock().phones.is_empty());
    }

    /// A Mac chat line as the link carries it: the line, a JSON string.
    fn chat_line(line: Value) -> String {
        Value::from(line.to_string()).to_string()
    }

    /// A line for one phone (`peer:phone:<n>`) goes to that phone alone,
    /// while it shows the chat, addressed as pc1's own (`phone:<n>`), and
    /// never to the page; one for no Mac chat, nowhere.
    #[test]
    fn a_phone_s_mac_chat_line_reaches_that_phone_never_the_page() {
        let (link, _rx) = connected(1);
        link.show_chat_to_phone(5, Some(MAC_CHAT));
        link.show_chat_to_phone(6, Some(MAC_CHAT));
        let line = |to: &str| json!({"type": "attached", "chatId": MAC_CHAT, "to": to});
        assert_eq!(
            link.relay_event(1, CHAT_EVENT, &chat_line(line("peer:phone:5"))),
            Relayed {
                page: None,
                phone_frame: None,
                phone_chat: Some(PhoneLine::One {
                    client: 5,
                    chat: MAC_CHAT.into(),
                    line: line("phone:5").to_string(),
                }),
            }
        );
        // A phone not on that chat, a chat of pc1's, a forged number.
        link.show_chat_to_phone(6, Some(PC1_PANE));
        for nowhere in [
            line("peer:phone:6"),
            line("peer:phone:7"),
            line("peer:phone:x"),
            json!({"type": "attached", "chatId": PC1_PANE, "to": "peer:phone:5"}),
            json!({"type": "server_exit", "to": "peer:phone:5"}),
        ] {
            assert_eq!(
                link.relay_event(1, CHAT_EVENT, &chat_line(nowhere.clone())),
                Relayed::default(),
                "{nowhere}"
            );
        }
        // Phone 5 left the chat: its late answer reaches no one.
        link.show_chat_to_phone(5, None);
        assert_eq!(
            link.relay_event(1, CHAT_EVENT, &chat_line(line("peer:phone:5"))),
            Relayed::default()
        );
    }

    /// A Mac chat's own events reach the page and, when a phone shows the
    /// chat, the phones; pc1's own replay (`peer`), the page alone. A Mac
    /// chat server's end goes to the phones only while one shows a Mac chat.
    #[test]
    fn a_mac_chat_s_events_reach_the_phones_only_when_one_shows_it() {
        let (link, _rx) = connected(1);
        link.set_phone_chats(1, true);
        let live = json!({"type": "sdk", "chatId": MAC_CHAT});
        let exit = json!({"type": "server_exit", "accountId": null});
        let page_only = |line: &Value| {
            let relayed = link.relay_event(1, CHAT_EVENT, &chat_line(line.clone()));
            relayed.page.is_some() && relayed.phone_chat.is_none()
        };
        assert!(page_only(&live), "no phone on it");
        assert!(page_only(&exit), "no phone on a Mac chat");
        link.show_chat_to_phone(5, Some(MAC_CHAT));
        let relayed = link.relay_event(1, CHAT_EVENT, &chat_line(live.clone()));
        assert!(relayed.page.is_some());
        assert_eq!(
            relayed.phone_chat,
            Some(PhoneLine::Shown {
                chat: MAC_CHAT.into(),
                line: live.to_string(),
            })
        );
        let relayed = link.relay_event(1, CHAT_EVENT, &chat_line(exit.clone()));
        assert!(relayed.page.is_some());
        assert_eq!(
            relayed.phone_chat,
            Some(PhoneLine::ServerExit {
                line: exit.to_string()
            })
        );
        let replay = json!({"type": "attached", "chatId": MAC_CHAT, "to": "peer"});
        assert!(page_only(&replay));
        // A phone on pc1's chat only: no Mac chat server's end for it.
        link.show_chat_to_phone(5, Some(PC1_PANE));
        assert!(page_only(&exit));
    }

    /// A phone's chat command goes to the Mac with its number, and only
    /// one the phone may send; never while the Mac does not relay chats to
    /// phones (an older one). The page never addresses a phone.
    #[test]
    fn a_phone_s_chat_command_names_it_and_needs_a_mac_that_relays_it() {
        let (link, mut rx) = connected(1);
        let now = Instant::now();
        let start = || {
            invoke(
                "chat_command",
                json!({"command": {"type": "start", "chatId": MAC_CHAT}, "phone": 5}),
            )
        };
        assert_eq!(
            link.send_for_phone(start(), now).err(),
            Some(MAC_TOO_OLD.into())
        );
        assert!(texts(&mut rx).is_empty());
        link.set_phone_chats(1, true);
        assert!(link.send_for_phone(start(), now).is_ok());
        assert_eq!(
            invoked(&mut rx),
            [(
                "chat_command".into(),
                json!({"command": {"type": "start", "chatId": MAC_CHAT}, "phone": 5})
            )]
        );
        for args in [
            json!({"command": {"type": "send", "chatId": MAC_CHAT}}),
            json!({"command": {"type": "send", "chatId": MAC_CHAT}, "phone": "5"}),
            json!({"command": {"type": "close", "chatId": MAC_CHAT}, "phone": 5}),
            json!({"command": {"type": "phone_replay", "chatId": MAC_CHAT}, "phone": 5}),
            json!({"command": {"type": "send", "chatId": PC1_PANE}, "phone": 5}),
        ] {
            assert!(
                link.send_for_phone(invoke("chat_command", args.clone()), now)
                    .is_err(),
                "{args}"
            );
        }
        assert!(texts(&mut rx).is_empty());
        // The page's own: whatever it says, never a phone's.
        let page = invoke(
            "chat_command",
            json!({"command": {"type": "start", "chatId": MAC_CHAT}, "phone": 5}),
        );
        link.call(page, now).unwrap();
        assert_eq!(
            invoked(&mut rx),
            [(
                "chat_command".into(),
                json!({"command": {"type": "start", "chatId": MAC_CHAT}})
            )]
        );
        // A newer session starts unknown: held until its `peerState`.
        let (out, _rx2) = mpsc::channel(64);
        link.open(2, out);
        assert!(matches!(
            link.send_for_phone(start(), now),
            Ok(PhoneCall::Held { .. })
        ));
    }

    /// A phone's chat command between the link's open and the Mac's first
    /// `peerState`: held, then sent in order on a `peerState` with
    /// `phoneChats`, its replay asked once; nothing is sent before.
    #[tokio::test]
    async fn a_phone_s_chat_command_waits_for_the_mac_s_first_state() {
        let link = PeerLink::new(Side::Pc1);
        let (out, mut rx) = mpsc::channel(64);
        link.open(1, out);
        texts(&mut rx);
        link.show_chat_to_phone(5, Some(MAC_CHAT));
        let now = Instant::now();
        let chat = |command: Value| invoke("chat_command", json!({"command": command, "phone": 5}));
        let start = json!({"type": "start", "chatId": MAC_CHAT});
        let send = json!({"type": "send", "chatId": MAC_CHAT, "text": "hi"});
        let held =
            [start.clone(), send.clone()].map(|c| link.send_for_phone(chat(c), now).unwrap());
        assert!(held.iter().all(|c| matches!(c, PhoneCall::Held { .. })));
        assert!(texts(&mut rx).is_empty(), "nothing before its peerState");
        link.set_phone_chats(1, true);
        link.receive_state(1, &mac_snapshot(), Some(PC1_SNAPSHOT))
            .unwrap();
        let sent: Vec<Value> = invoked(&mut rx)
            .into_iter()
            .filter(|(cmd, _)| cmd == "chat_command")
            .map(|(_, args)| args["command"].clone())
            .collect();
        assert_eq!(sent, [start, send], "in order, no second replay");
        for call in held {
            let (id, deadline, answer) = link.sent(call).await.unwrap();
            link.receive_reply(1, id, Ok(Value::Null));
            assert_eq!(link.wait(id, deadline, answer).await, Ok(Value::Null));
        }
    }

    /// A phone whose session ends while its chat command is held: the
    /// command never leaves, even once the Mac's `peerState` comes; another
    /// phone's held one still does.
    #[tokio::test]
    async fn a_gone_phone_s_held_chat_command_never_leaves() {
        let link = PeerLink::new(Side::Pc1);
        let (out, mut rx) = mpsc::channel(64);
        link.open(1, out);
        texts(&mut rx);
        let now = Instant::now();
        let call = |phone: u64, text: &str| {
            invoke(
                "chat_command",
                json!({"command": {"type": "send", "chatId": MAC_CHAT, "text": text}, "phone": phone}),
            )
        };
        let gone = link.send_for_phone(call(5, "gone"), now).unwrap();
        let kept = link.send_for_phone(call(6, "kept"), now).unwrap();
        link.forget_phone_held(5);
        link.set_phone_chats(1, true);
        link.receive_state(1, &mac_snapshot(), Some(PC1_SNAPSHOT))
            .unwrap();
        let sent: Vec<Value> = invoked(&mut rx)
            .into_iter()
            .filter(|(cmd, _)| cmd == "chat_command")
            .map(|(_, args)| args["command"]["text"].clone())
            .collect();
        assert_eq!(sent, [json!("kept")]);
        assert_eq!(link.sent(gone).await.err(), Some(MAC_SILENT.into()));
        assert!(link.sent(kept).await.is_ok());
    }

    /// Held, then a `peerState` without `phoneChats` (an older Mac): refused
    /// with « Mettez à jour », nothing sent; only now, never before it.
    #[tokio::test]
    async fn a_held_chat_command_is_refused_by_an_older_mac_s_state() {
        let link = PeerLink::new(Side::Pc1);
        let (out, mut rx) = mpsc::channel(64);
        link.open(1, out);
        texts(&mut rx);
        let older = json!({"command": {"type": "older", "chatId": MAC_CHAT}, "phone": 5});
        let held = link
            .send_for_phone(invoke("chat_command", older), Instant::now())
            .unwrap();
        link.set_phone_chats(1, false);
        link.receive_state(1, &mac_snapshot(), Some(PC1_SNAPSHOT))
            .unwrap();
        assert_eq!(link.sent(held).await.err(), Some(MAC_TOO_OLD.into()));
        assert!(invoked(&mut rx)
            .iter()
            .all(|(cmd, _)| cmd != "chat_command"));
    }

    /// A held chat command fails in French when the Mac's `peerState` does
    /// not come in time, when the link drops or another session replaces
    /// it, and is never sent after; a phone holds `MAX_HELD` at most.
    #[tokio::test]
    async fn a_held_chat_command_fails_in_french_on_silence_or_drop() {
        let link = PeerLink::new(Side::Pc1);
        let (out, mut rx) = mpsc::channel(64);
        link.open(1, out);
        texts(&mut rx);
        let call = |phone: u64| {
            invoke(
                "chat_command",
                json!({"command": {"type": "send", "chatId": MAC_CHAT}, "phone": phone}),
            )
        };
        // Its wait already over: given up, and not sent once the state comes.
        let late = link
            .send_for_phone(call(5), Instant::now() - HOLD_WAIT)
            .unwrap();
        assert_eq!(link.sent(late).await.err(), Some(MAC_SILENT.into()));
        // The cap, per phone.
        let now = Instant::now();
        let five: Vec<PhoneCall> = (0..MAX_HELD)
            .map(|_| link.send_for_phone(call(5), now).unwrap())
            .collect();
        assert_eq!(
            link.send_for_phone(call(5), now).err(),
            Some(Side::Pc1.busy().into())
        );
        let six = link.send_for_phone(call(6), now).unwrap();
        // The link drops: all fail, at once.
        link.close(1);
        for held in five.into_iter().chain([six]) {
            assert_eq!(link.sent(held).await.err(), Some(MAC_SILENT.into()));
        }
        // Another session replaces the one it was held for.
        let (out, _rx2) = mpsc::channel(64);
        link.open(2, out);
        let held = link.send_for_phone(call(5), now).unwrap();
        let (out, mut rx3) = mpsc::channel(64);
        link.open(3, out);
        assert_eq!(link.sent(held).await.err(), Some(MAC_SILENT.into()));
        texts(&mut rx3);
        link.set_phone_chats(3, true);
        link.receive_state(3, &mac_snapshot(), Some(PC1_SNAPSHOT))
            .unwrap();
        assert!(invoked(&mut rx3)
            .iter()
            .all(|(cmd, _)| cmd != "chat_command"));
        assert!(invoked(&mut rx)
            .iter()
            .all(|(cmd, _)| cmd != "chat_command"));
    }

    /// An older Mac's chats reach no phone (pc1 refuses them): neither a
    /// chat's own events nor a chat server's end, the page all of them.
    #[test]
    fn an_older_mac_s_chat_lines_reach_no_phone() {
        let (link, _rx) = connected(1);
        link.set_phone_chats(1, false);
        link.show_chat_to_phone(5, Some(MAC_CHAT));
        for line in [
            json!({"type": "sdk", "chatId": MAC_CHAT}),
            json!({"type": "server_exit", "accountId": null}),
        ] {
            let relayed = link.relay_event(1, CHAT_EVENT, &chat_line(line.clone()));
            assert!(relayed.page.is_some(), "{line}");
            assert_eq!(relayed.phone_chat, None, "{line}");
        }
    }

    /// The chat each phone shows is replayed to it by the Mac when the Mac's
    /// snapshot first names it and when the link returns: it missed its
    /// lines. Never by an older Mac, never a chat it does not have.
    #[test]
    fn a_phone_s_mac_chat_is_replayed_when_named_or_back() {
        let replays = |rx: &mut mpsc::Receiver<Message>| -> Vec<Value> {
            invoked(rx)
                .into_iter()
                .filter(|(cmd, _)| cmd == "chat_command")
                .map(|(_, args)| args)
                .collect()
        };
        let replay =
            |phone: u64| json!({"command": {"type": "start", "chatId": MAC_CHAT}, "phone": phone});
        let link = PeerLink::new(Side::Pc1);
        let (out, mut rx) = mpsc::channel(64);
        link.open(1, out);
        link.set_phone_chats(1, true);
        // Shown before the Mac's snapshot names it (pc1 restarted).
        link.show_chat_to_phone(5, Some(MAC_CHAT));
        link.show_chat_to_phone(6, Some(PC1_PANE));
        assert!(replays(&mut rx).is_empty());
        link.receive_state(1, &mac_snapshot(), Some(PC1_SNAPSHOT))
            .unwrap();
        assert_eq!(replays(&mut rx), [replay(5)]);
        // Another snapshot that still names it: nothing more.
        let mut more = mac_snapshot();
        more["active"][0]["tabs"][0]["title"] = json!("renamed");
        link.receive_state(1, &more, Some(PC1_SNAPSHOT)).unwrap();
        assert!(replays(&mut rx).is_empty());
        // The link returns with the same snapshot: replayed again.
        link.close(1);
        let (out, mut rx) = mpsc::channel(64);
        link.open(2, out);
        link.set_phone_chats(2, true);
        link.receive_state(2, &more, Some(PC1_SNAPSHOT)).unwrap();
        assert_eq!(replays(&mut rx), [replay(5)]);
        // An older Mac comes back: nothing asked of it.
        link.close(2);
        let (out, mut rx) = mpsc::channel(64);
        link.open(3, out);
        link.set_phone_chats(3, false);
        link.receive_state(3, &mac_snapshot(), Some(PC1_SNAPSHOT))
            .unwrap();
        assert!(replays(&mut rx).is_empty());
    }
}
