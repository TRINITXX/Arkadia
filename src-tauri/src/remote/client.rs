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
/// the desktop's: they open windows or run `claude` on pc1.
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
];

const FRAME_EVENT: &str = "terminal-render";
const CHAT_EVENT: &str = "chat-event";

/// pc1's Chrome mirror (`chrome_mirror`, `docs/portage-mac.md` « Lot 10 »):
/// pc1 films the Chrome window of one of its panes for the Mac's app, which
/// types and clicks into it. Open to the peer seat alone (the Mac's own
/// Arkadia), never the thin client page nor a phone (no `invoke` at all,
/// `server::may_send`). Args checked and rebuilt by `check_mirror`.
/// `chrome_mirror_window`: the Mac's globe on a pane of pc1's with no
/// window, which pc1 opens parked (`chrome_view::chrome_mirror_window`).
pub const PEER_COMMANDS: &[&str] = &[
    "chrome_mirror_open",
    "chrome_mirror_close",
    "chrome_mirror_input",
    "chrome_mirror_resume",
    "chrome_mirror_window",
];

/// The mirror's events, heard by the peer seat alone. Its pictures go by
/// the frame lane (`FRAME_EVENTS`), the latest of each pane only; a copy
/// for the Mac's clipboard never does (none is merged).
pub const PEER_EVENTS: &[&str] = &[
    MIRROR_FRAME_EVENT,
    MIRROR_STATE_EVENT,
    MIRROR_READY_EVENT,
    MIRROR_GONE_EVENT,
    MIRROR_CLIPBOARD_EVENT,
];

pub(super) const MIRROR_FRAME_EVENT: &str = "chrome-mirror-frame";
pub(super) const MIRROR_STATE_EVENT: &str = "chrome-mirror-state";
pub(super) const MIRROR_READY_EVENT: &str = "chrome-mirror-ready";
pub(super) const MIRROR_GONE_EVENT: &str = "chrome-mirror-gone";
/// What the Mac copied in the filmed window (`chrome_mirror::copy_for_mac`).
pub(super) const MIRROR_CLIPBOARD_EVENT: &str = "chrome-mirror-clipboard";

/// Events that carry a picture of one pane: a client gets the latest of each
/// pane, paced by its small frame queue, never the unbounded event queue
/// (a slow link would pile up megabytes of stale pictures).
const FRAME_EVENTS: &[&str] = &[FRAME_EVENT, MIRROR_FRAME_EVENT];

/// The mirror's limits, as the Mac's view may ask them: its CSS size, an
/// id of pc1's (a UUID), one input event.
const MIRROR_PANE_MAX: usize = 128;
const MIRROR_SIZE: std::ops::RangeInclusive<u64> = 100..=4000;
const MIRROR_WHEEL_MAX: f64 = 10_000.0;
const MIRROR_KEY_MAX: usize = 32;
const MIRROR_TEXT_MAX: usize = 2000;
const MIRROR_MODIFIERS_MAX: u64 = 15;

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
/// `restore_code`, `mcp_action` and the /resume and /rewind lists go
/// through the brain's `action` as for the phone, `visual_open` (a file and
/// an explorer on pc1), `visual_report` (the brain's page checks visuals),
/// `phone_replay`, `sleep_after` (the whole server's) and `history` (sent by
/// no chat pane). `reload_plugins`, `sleep`, `session_prompt` and
/// `artifact_reply`: the peer link's alone (`CHAT_PEER`).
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

/// Chat commands only the other machine's Arkadia sends (the peer link:
/// `Seat::Peer` here, pc1 on the Mac's chats in `peer_link`), so that a
/// chat pane of the other machine does what a local one does. Never the
/// thin client nor a phone (a phone's call carries `phone`). Each is
/// rebuilt from its own fields (`peer_chat_fields`), and acts on that one
/// chat of the snapshot alone, as Alexis at its pane:
/// - `session_prompt`: the first prompt of a past session of the chat's
///   folder, for the /resume list. A UUID, never a path (checked here and
///   by `sessionPrompt`), read only: it opens, relaunches nothing.
/// - `reload_plugins`: the chat's own Claude Code reloads its plugins and
///   skills, as the « reload » button of its notice does
///   (`useChatSdkActions`). Nothing runs that the chat's settings on its
///   own machine do not already list.
/// - `sleep`: puts the chat asleep only if it is idle (`sleepIfDue(now,
///   0)`: no turn, task, request nor command running), the next key wakes
///   it. Nothing is lost.
/// - `artifact_reply`: tells the chat an artifact it published got a reply;
///   the server only sends a fixed text with the artifact's link, for an
///   artifact link alone (`replyRelayText`), less than `send` already can.
pub(super) const CHAT_PEER: &[&str] = &[
    "session_prompt",
    "reload_plugins",
    "sleep",
    "artifact_reply",
];

/// A request id of `session_prompt`, as long as the page's at most.
const CHAT_REQUEST_MAX: usize = 128;
/// An artifact link of `artifact_reply` at most.
const CHAT_URL_MAX: usize = 2048;

/// A `CHAT_PEER` command rebuilt from its listed fields only, each checked:
/// any other field (an address, an account) never goes.
pub(super) fn peer_chat_fields(command: &Value) -> Result<Value, String> {
    let kind = command["type"].as_str().unwrap_or_default();
    let chat_id = command["chatId"]
        .as_str()
        .ok_or("chat command without a chat")?;
    let mut checked = serde_json::json!({ "type": kind, "chatId": chat_id });
    let bad = |field: &str| format!("chat command {kind}: bad {field}");
    match kind {
        "session_prompt" => {
            let request = command["requestId"]
                .as_str()
                .filter(|r| (1..=CHAT_REQUEST_MAX).contains(&r.len()))
                .ok_or_else(|| bad("requestId"))?;
            let session = command["sessionId"]
                .as_str()
                .filter(|s| is_uuid(s))
                .ok_or_else(|| bad("sessionId"))?;
            checked["requestId"] = Value::from(request);
            checked["sessionId"] = Value::from(session);
        }
        "artifact_reply" => {
            let url = command["url"]
                .as_str()
                .filter(|u| (1..=CHAT_URL_MAX).contains(&u.len()))
                .ok_or_else(|| bad("url"))?;
            checked["url"] = Value::from(url);
        }
        "reload_plugins" | "sleep" => {}
        _ => return Err(format!("chat command {kind}: not the peer link's")),
    }
    Ok(checked)
}

/// A UUID as Claude Code writes them (36 characters with dashes): never a
/// path, nor another of the forms `Uuid::parse_str` takes.
pub(super) fn is_uuid(id: &str) -> bool {
    id.len() == 36 && uuid::Uuid::parse_str(id).is_ok()
}

/// Whether the `paneId` of checked args is one of pc1's own, as its latest
/// snapshot (`snapshot`) lists them.
fn pc1_pane(snapshot: Option<&str>, checked: &Value) -> bool {
    let pane = checked["paneId"].as_str().unwrap_or_default();
    snapshot
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .is_some_and(|s| super::peer_link::snapshot_ids(&s).0.contains(pane))
}

/// Whether a client may run `cmd` with `args`, and the args it runs with.
/// `snapshot` is the brain's latest one (`remote_publish_state`), `client`
/// the socket's id in the hub, `seat` the session's (`PEER_COMMANDS` need
/// the peer's).
pub fn check_invoke(
    cmd: &str,
    args: &Value,
    snapshot: Option<&str>,
    client: u64,
    seat: Seat,
) -> Result<Value, String> {
    if PEER_COMMANDS.contains(&cmd) {
        if seat != Seat::Peer {
            return Err(format!("{cmd} is open to the Mac's app only"));
        }
        let checked = check_mirror(cmd, args)?;
        // What starts or takes the mirror back, or opens a window, is for a
        // pane of pc1's; input and close only reach the mirror already
        // running.
        if matches!(
            cmd,
            "chrome_mirror_open" | "chrome_mirror_resume" | "chrome_mirror_window"
        ) && !pc1_pane(snapshot, &checked)
        {
            return Err(format!("{cmd}: not a pane of pc1"));
        }
        return Ok(checked);
    }
    // An image or video of a pc1 chat, or whether a path it shows is here,
    // for the Mac's view, or a Mac file sent for a pc1 pane: the Mac's app
    // alone, never the thin client page (`peer_link::MEDIA_READ`,
    // `PATH_EXISTS`, `UPLOAD`), on a pane of pc1's.
    if [
        super::peer_link::MEDIA_READ,
        super::peer_link::PATH_EXISTS,
        super::peer_link::UPLOAD,
    ]
    .contains(&cmd)
    {
        if seat != Seat::Peer {
            return Err(format!("{cmd} is open to the Mac's app only"));
        }
        let checked = if cmd == super::peer_link::MEDIA_READ {
            super::peer_link::check_media_read(args)?
        } else if cmd == super::peer_link::UPLOAD {
            super::peer_link::check_upload(args)?
        } else {
            super::peer_link::check_path_exists(args)?
        };
        if !pc1_pane(snapshot, &checked) {
            return Err(format!("{cmd}: not a pane of pc1"));
        }
        return Ok(checked);
    }
    // The path under the mouse in a pc1 terminal the Mac shows, or the file
    // of its `[Image #n]` tag, found on pc1's disk: for the Mac's app, args
    // rebuilt as its link does (`peer_link::RESOLVE_PATH`, `PASTED_IMAGE`),
    // on a pane of pc1's. The thin client page keeps its own unchanged
    // `resolve_path_in_pane` (`COMMANDS`), and never `pasted_image_path`.
    if seat == Seat::Peer
        && [
            super::peer_link::RESOLVE_PATH,
            super::peer_link::PASTED_IMAGE,
        ]
        .contains(&cmd)
    {
        let checked = if cmd == super::peer_link::RESOLVE_PATH {
            super::peer_link::check_resolve_path(args)?
        } else {
            super::peer_link::check_pasted_image(args)?
        };
        if !pc1_pane(snapshot, &checked) {
            return Err(format!("{cmd}: not a pane of pc1"));
        }
        return Ok(checked);
    }
    if !COMMANDS.contains(&cmd) {
        return Err(format!("{cmd} is not open to a client"));
    }
    match cmd {
        "chat_command" => chat_command(
            &args["command"],
            snapshot,
            client_target(client),
            seat == Seat::Peer,
        ),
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

/// A Chrome mirror command's args (`PEER_COMMANDS`), rebuilt from the listed
/// fields only, each within its bounds; any other field is refused. Checked
/// on the Mac before it leaves (`peer_link`) and again on pc1.
pub(super) fn check_mirror(cmd: &str, args: &Value) -> Result<Value, String> {
    let keys: &[&str] = match cmd {
        "chrome_mirror_open" => &["paneId", "width", "height"],
        "chrome_mirror_input" => &["paneId", "input"],
        "chrome_mirror_close" | "chrome_mirror_resume" | "chrome_mirror_window" => &["paneId"],
        _ => return Err(format!("{cmd} is not a Chrome mirror command")),
    };
    only_keys(args, keys).map_err(|e| format!("{cmd}: {e}"))?;
    let pane = args["paneId"]
        .as_str()
        .filter(|p| mirror_pane_id(p))
        .ok_or_else(|| format!("{cmd}: not a pane id"))?;
    let mut checked = serde_json::json!({ "paneId": pane });
    match cmd {
        "chrome_mirror_open" => {
            for side in ["width", "height"] {
                let size = args[side]
                    .as_u64()
                    .filter(|n| MIRROR_SIZE.contains(n))
                    .ok_or_else(|| format!("{cmd}: {side} out of bounds"))?;
                checked[side] = Value::from(size);
            }
        }
        "chrome_mirror_input" => {
            checked["input"] = mirror_input(&args["input"]).map_err(|e| format!("{cmd}: {e}"))?;
        }
        _ => {}
    }
    Ok(checked)
}

/// An id of pc1's (a UUID): a few letters, digits, dashes, underscores.
fn mirror_pane_id(id: &str) -> bool {
    (1..=MIRROR_PANE_MAX).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Whether `value` is an object with no field outside `keys` (also the
/// peer link's calls, `peer_link::check_resolve_path`).
pub(super) fn only_keys(value: &Value, keys: &[&str]) -> Result<(), String> {
    let fields = value.as_object().ok_or("arguments are not an object")?;
    match fields.keys().find(|k| !keys.contains(&k.as_str())) {
        Some(extra) => Err(format!("unexpected field {extra}")),
        None => Ok(()),
    }
}

/// One input event of the Mac's view, rebuilt: `mouse` (`type` move, down or
/// up, `x` and `y` fractions of the picture, `button` with `none` for a bare
/// move, `clickCount` 0 for one, as `macChromeView.ts` sends them),
/// `wheel` (`x`, `y`, `dx`, `dy`), `key` (`type` down or up, `code`, `key`),
/// `text`; `modifiers` CDP's bits (0 to 15) on all but `text`.
fn mirror_input(input: &Value) -> Result<Value, String> {
    let kind = input["kind"].as_str().unwrap_or_default();
    let keys: &[&str] = match kind {
        "mouse" => &[
            "kind",
            "type",
            "x",
            "y",
            "button",
            "clickCount",
            "modifiers",
        ],
        "wheel" => &["kind", "x", "y", "dx", "dy", "modifiers"],
        "key" => &["kind", "type", "code", "key", "modifiers"],
        "text" => &["kind", "text"],
        _ => return Err(format!("input {kind:?} is not open")),
    };
    only_keys(input, keys).map_err(|e| format!("input {kind}: {e}"))?;
    let bad = |field: &str| format!("input {kind}: bad {field}");
    let mut out = serde_json::Map::new();
    out.insert("kind".into(), Value::from(kind));
    let real = |field: &str, min: f64, max: f64| {
        input[field]
            .as_f64()
            .filter(|v| v.is_finite() && (min..=max).contains(v))
            // As written: a whole number stays one.
            .map(|_| input[field].clone())
            .ok_or_else(|| bad(field))
    };
    let one_of = |field: &str, allowed: &[&str]| {
        input[field]
            .as_str()
            .filter(|v| allowed.contains(v))
            .map(Value::from)
            .ok_or_else(|| bad(field))
    };
    let short = |field: &str, max: usize| {
        input[field]
            .as_str()
            .filter(|v| v.chars().count() <= max)
            .map(Value::from)
            .ok_or_else(|| bad(field))
    };
    let whole = |field: &str, min: u64, max: u64| {
        input[field]
            .as_u64()
            .filter(|v| (min..=max).contains(v))
            .map(Value::from)
            .ok_or_else(|| bad(field))
    };
    match kind {
        "mouse" => {
            out.insert("type".into(), one_of("type", &["move", "down", "up"])?);
            out.insert("x".into(), real("x", 0.0, 1.0)?);
            out.insert("y".into(), real("y", 0.0, 1.0)?);
            out.insert(
                "button".into(),
                one_of("button", &["left", "right", "middle", "none"])?,
            );
            out.insert("clickCount".into(), whole("clickCount", 0, 3)?);
        }
        "wheel" => {
            out.insert("x".into(), real("x", 0.0, 1.0)?);
            out.insert("y".into(), real("y", 0.0, 1.0)?);
            out.insert(
                "dx".into(),
                real("dx", -MIRROR_WHEEL_MAX, MIRROR_WHEEL_MAX)?,
            );
            out.insert(
                "dy".into(),
                real("dy", -MIRROR_WHEEL_MAX, MIRROR_WHEEL_MAX)?,
            );
        }
        "key" => {
            out.insert("type".into(), one_of("type", &["down", "up"])?);
            out.insert("code".into(), short("code", MIRROR_KEY_MAX)?);
            out.insert("key".into(), short("key", MIRROR_KEY_MAX)?);
        }
        _ => {
            out.insert("text".into(), short("text", MIRROR_TEXT_MAX)?);
        }
    }
    if kind != "text" {
        out.insert(
            "modifiers".into(),
            whole("modifiers", 0, MIRROR_MODIFIERS_MAX)?,
        );
    }
    Ok(Value::Object(out))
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
///
/// `peer`: the other machine's Arkadia, which may also send `CHAT_PEER`.
fn chat_command(
    command: &Value,
    snapshot: Option<&str>,
    to: String,
    peer: bool,
) -> Result<Value, String> {
    let kind = command["type"]
        .as_str()
        .ok_or("chat command without a type")?;
    if !chat_kind_allowed(kind, peer) {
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
    let mut command = if CHAT_PEER.contains(&kind) {
        peer_chat_fields(command)?
    } else {
        command.clone()
    };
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
/// phone `phone` (`peer:phone:<n>`), which pc1 forwards to it alone. A
/// phone's never sends `CHAT_PEER`.
pub(super) fn peer_chat_command(
    command: &Value,
    snapshot: Option<&str>,
    phone: Option<u64>,
) -> Result<Value, String> {
    let to = super::peer_link::peer_target(phone);
    chat_command(command, snapshot, to, phone.is_none())
}

/// Whether a chat pane may send a chat command of `kind` from another
/// machine (a client device here, pc1 to the Mac's chats: `peer_link`);
/// `peer`: the other machine's Arkadia itself, never the thin client nor
/// a phone, which may send `CHAT_PEER` too.
pub(super) fn chat_kind_allowed(kind: &str, peer: bool) -> bool {
    kind == "start"
        || [CHAT_DOING, CHAT_READS, CHAT_SHARED]
            .iter()
            .any(|list| list.contains(&kind))
        || (peer && CHAT_PEER.contains(&kind))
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

/// Whether a session on `seat` may hear `name`: the listed events, and the
/// Chrome mirror's on the peer seat alone.
fn may_listen(seat: Seat, name: &str) -> bool {
    event_allowed(name) || (seat == Seat::Peer && PEER_EVENTS.contains(&name))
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MirrorHead {
    pane_id: String,
}

/// The pane of a `chrome-mirror-frame` payload. pc1 writes `paneId` first:
/// a picture (a JPEG in base64) is not read whole for it.
fn mirror_pane(payload: &str) -> Option<String> {
    if let Some(rest) = payload.strip_prefix(r#"{"paneId":""#) {
        if let Some(id) = rest.split('"').next().filter(|id| !id.contains('\\')) {
            return Some(id.to_string());
        }
    }
    serde_json::from_str::<MirrorHead>(payload)
        .ok()
        .map(|h| h.pane_id)
}

/// The pane of a picture event (`FRAME_EVENTS`).
fn picture_pane(name: &str, payload: &str) -> Option<String> {
    if name == FRAME_EVENT {
        frame_pane(payload)
    } else {
        mirror_pane(payload)
    }
}

/// The latest picture of each event and pane a client gets, sent at most
/// once per `FRAME_GAP` for each. One that arrives meanwhile replaces the
/// waiting one: on a slow link the client skips pictures, never falls behind.
#[derive(Default)]
pub struct FrameCoalescer {
    panes: HashMap<(&'static str, String), Slot>,
}

#[derive(Default)]
struct Slot {
    pending: Option<Arc<str>>,
    sent_at: Option<Instant>,
}

impl FrameCoalescer {
    pub fn push(&mut self, name: &'static str, pane: String, frame: Arc<str>) {
        self.panes.entry((name, pane)).or_default().pending = Some(frame);
    }

    /// Drops what waits of event `name`: the client no longer hears it.
    pub fn forget(&mut self, name: &str) {
        self.panes.retain(|(n, _), _| *n != name);
    }

    /// The pictures due at `now`, with their event's name, of the panes
    /// still `shown` (by event name and pane), and when the next waiting
    /// one falls due.
    pub fn take_due(
        &mut self,
        now: Instant,
        shown: impl Fn(&str, &str) -> bool,
    ) -> (Vec<(&'static str, Arc<str>)>, Option<Instant>) {
        self.panes.retain(|(name, pane), _| shown(name, pane));
        let mut due = Vec::new();
        let mut next: Option<Instant> = None;
        for ((name, _), slot) in self.panes.iter_mut() {
            let Some(frame) = slot.pending.take() else {
                continue;
            };
            let ready_at = slot.sent_at.map_or(now, |t| t + FRAME_GAP);
            if ready_at <= now {
                due.push((*name, frame));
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
    match check_invoke(&cmd, &args, snapshot.as_deref(), client, seat) {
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

/// The pictures waiting for one client, and the wake of its sender.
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
    /// The picture lane (`FRAME_EVENTS`), one sender for them all, while
    /// any of them is heard.
    frames: Option<(Arc<Frames>, tokio::task::JoinHandle<()>)>,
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
        if !may_listen(self.seat, event) {
            return Err(format!("{event} is not open to a client"));
        }
        if self.listening.contains_key(event) {
            return Ok(());
        }
        // A picture never goes by the unbounded queue: a slow link would
        // pile up megabytes of stale ones.
        let id = if let Some(name) = FRAME_EVENTS.iter().find(|n| **n == event) {
            self.listen_frames(name)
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

    /// Pictures of event `name` by the picture lane, coalesced per pane: a
    /// terminal's only while the client webview shows its pane, the
    /// mirror's always (pc1 films only while the Mac's view asks). The
    /// listener runs on the emitting thread: it only files the picture.
    fn listen_frames(&mut self, name: &'static str) -> EventId {
        let label = self.seat.label();
        let filed = self.frame_lane();
        let app = self.app.clone();
        self.app.listen_any(name, move |e| {
            let payload = e.payload();
            let Some(pane) = picture_pane(name, payload) else {
                return;
            };
            if name == FRAME_EVENT && !app.state::<PaneViewers>().shows(label, &pane) {
                return;
            }
            filed.pending.lock().push(name, pane, payload.into());
            filed.wake.notify_one();
        })
    }

    /// The picture lane, its sender started on first use.
    fn frame_lane(&mut self) -> Arc<Frames> {
        if let Some((frames, _)) = &self.frames {
            return frames.clone();
        }
        let frames = Arc::new(Frames::default());
        let task = tokio::spawn(send_frames(
            self.app.clone(),
            self.seat.label(),
            frames.clone(),
            self.frames_out.clone(),
        ));
        self.frames = Some((frames.clone(), task));
        frames
    }

    pub fn unlisten(&mut self, event: &str) {
        if let Some(id) = self.listening.remove(event) {
            self.app.unlisten(id);
        }
        if !FRAME_EVENTS.contains(&event) {
            return;
        }
        let heard = FRAME_EVENTS.iter().any(|n| self.listening.contains_key(*n));
        if heard {
            if let Some((frames, _)) = &self.frames {
                frames.pending.lock().forget(event);
            }
        } else if let Some((_, task)) = self.frames.take() {
            task.abort();
        }
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        for (_, id) in self.listening.drain() {
            self.app.unlisten(id);
        }
        if let Some((_, task)) = self.frames.take() {
            task.abort();
        }
        // Replaced meanwhile: the panes shown are the newer session's.
        let (app, label) = (&self.app, self.seat.label());
        release(self.seat, self.session, || {
            crate::terminal::forget_window_panes(app, label)
        });
    }
}

/// Sends the due pictures, waiting on the queue when the link is slow: the
/// ones that arrive meanwhile only replace the waiting ones.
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
                .take_due(Instant::now(), |name, pane| {
                    name != FRAME_EVENT || viewers.shows(label, pane)
                })
        };
        for (name, frame) in due {
            if out.send(event_message(name, &frame)).await.is_err() {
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
    fn a_chat_s_media_is_read_by_the_mac_s_app_alone_on_pc1_s_panes() {
        let read = json!({"paneId": "chat-1", "path": "C:\\x\\a.png", "offset": 0});
        assert_eq!(
            check_invoke("peer_media_read", &read, Some(SNAPSHOT), 1, Seat::Peer),
            Ok(read.clone())
        );
        assert!(check_invoke("peer_media_read", &read, Some(SNAPSHOT), 1, Seat::Client).is_err());
        let not_pc1 = json!({"paneId": "mac-chat", "path": "C:\\x\\a.png", "offset": 0});
        let extra = json!({"paneId": "chat-1", "path": "C:\\x\\a.png", "offset": 0, "len": 9});
        let no_offset = json!({"paneId": "chat-1", "path": "C:\\x\\a.png"});
        for args in [not_pc1, extra, no_offset] {
            assert!(
                check_invoke("peer_media_read", &args, Some(SNAPSHOT), 1, Seat::Peer).is_err(),
                "{args}"
            );
        }
        assert!(check_invoke("peer_media_read", &read, None, 1, Seat::Peer).is_err());
    }

    #[test]
    fn whether_a_path_is_here_is_asked_by_the_mac_s_app_alone_on_pc1_s_panes() {
        let ask = json!({"paneId": "chat-1", "path": "C:\\x\\main.ts"});
        assert_eq!(
            check_invoke("peer_path_exists", &ask, Some(SNAPSHOT), 1, Seat::Peer),
            Ok(ask.clone())
        );
        assert!(check_invoke("peer_path_exists", &ask, Some(SNAPSHOT), 1, Seat::Client).is_err());
        for args in [
            json!({"paneId": "mac-chat", "path": "C:\\x\\main.ts"}),
            json!({"paneId": "chat-1", "path": "C:\\x\\main.ts", "offset": 0}),
            json!({"paneId": "chat-1", "path": ""}),
            json!({"paneId": "chat-1", "path": "C:\\x\u{0}.ts"}),
            json!({"paneId": "chat-1", "path": "C:\\".repeat(2049)}),
            json!({"paneId": "chat-1"}),
        ] {
            assert!(
                check_invoke("peer_path_exists", &args, Some(SNAPSHOT), 1, Seat::Peer).is_err(),
                "{args}"
            );
        }
        assert!(check_invoke("peer_path_exists", &ask, None, 1, Seat::Peer).is_err());
    }

    /// A pc1 terminal's path, found on pc1 for the Mac's app: its args
    /// rebuilt on a pane of pc1's. The thin client keeps its unchecked
    /// `resolve_path_in_pane`, and never gets `pasted_image_path`.
    #[test]
    fn a_terminal_s_path_is_found_for_the_mac_s_app_on_pc1_s_panes() {
        let resolve =
            json!({"paneId": "term-1", "line": "voir C:\\a.png", "cwd": "C:\\x", "click": 6});
        let pasted = json!({"paneId": "term-1", "n": 3});
        let peer = |cmd: &str, args: &Value| check_invoke(cmd, args, Some(SNAPSHOT), 1, Seat::Peer);
        assert_eq!(peer("resolve_path_in_pane", &resolve), Ok(resolve.clone()));
        assert_eq!(peer("pasted_image_path", &pasted), Ok(pasted.clone()));
        let client =
            |cmd: &str, args: &Value| check_invoke(cmd, args, Some(SNAPSHOT), 1, Seat::Client);
        let loose = json!({"paneId": "term-1", "line": "C:\\a.png", "click": 0, "more": 1});
        assert_eq!(client("resolve_path_in_pane", &loose), Ok(loose.clone()));
        assert!(client("pasted_image_path", &pasted).is_err());
        let long_line = "a\\".repeat(super::super::peer_link::PANE_LINE_MAX);
        for (cmd, args) in [
            ("resolve_path_in_pane", loose.clone()),
            (
                "resolve_path_in_pane",
                json!({"paneId": "term-1", "line": "C:\\a.png", "cwd": null, "click": "0"}),
            ),
            (
                "resolve_path_in_pane",
                json!({"paneId": "term-1", "line": long_line, "cwd": null, "click": 0}),
            ),
            (
                "resolve_path_in_pane",
                json!({"paneId": "mac-term", "line": "C:\\a.png", "cwd": null, "click": 0}),
            ),
            (
                "pasted_image_path",
                json!({"paneId": "term-1", "n": 3, "x": 1}),
            ),
            ("pasted_image_path", json!({"paneId": "term-1", "n": "3"})),
            ("pasted_image_path", json!({"paneId": "mac-term", "n": 3})),
        ] {
            let shown = args.to_string().chars().take(120).collect::<String>();
            assert!(peer(cmd, &args).is_err(), "{cmd} {shown}");
        }
        assert!(check_invoke("pasted_image_path", &pasted, None, 1, Seat::Peer).is_err());
    }

    #[test]
    fn a_mac_file_is_sent_by_the_mac_s_app_alone_for_pc1_s_panes() {
        let start = json!({"paneId": "chat-1", "name": "a.png", "offset": 0, "data": "YWJj", "last": false});
        assert_eq!(
            check_invoke("peer_upload", &start, Some(SNAPSHOT), 1, Seat::Peer),
            Ok(start.clone())
        );
        let id = "8f0c7a52-0000-4000-8000-0000000000ff";
        let next =
            json!({"paneId": "chat-1", "uploadId": id, "offset": 3, "data": "ZA==", "last": true});
        assert_eq!(
            check_invoke("peer_upload", &next, Some(SNAPSHOT), 1, Seat::Peer),
            Ok(next.clone())
        );
        assert!(check_invoke("peer_upload", &start, Some(SNAPSHOT), 1, Seat::Client).is_err());
        assert!(check_invoke("peer_upload", &start, None, 1, Seat::Peer).is_err());
        let not_pc1 =
            json!({"paneId": "mac-chat", "name": "a.png", "offset": 0, "data": "", "last": true});
        let extra = json!({"paneId": "chat-1", "name": "a.png", "offset": 0, "data": "", "last": true, "path": "C:\\x"});
        assert!(check_invoke("peer_upload", &not_pc1, Some(SNAPSHOT), 1, Seat::Peer).is_err());
        assert!(check_invoke("peer_upload", &extra, Some(SNAPSHOT), 1, Seat::Peer).is_err());
    }

    #[test]
    fn runs_only_the_listed_commands() {
        let args = json!({"sessionId": "a"});
        assert_eq!(
            check_invoke("send_input", &args, None, 1, Seat::Client),
            Ok(args)
        );
        assert!(check_invoke("read_image_bytes", &json!({}), None, 1, Seat::Client).is_ok());
        // The « Comptes » menu of the Mac page: its credits and local model.
        for cmd in ["credits_refresh", "local_model_state", "local_model_stop"] {
            assert!(
                check_invoke(cmd, &json!({}), None, 1, Seat::Client).is_ok(),
                "{cmd}"
            );
        }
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
                check_invoke(refused, &json!({}), None, 1, Seat::Client).is_err(),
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
        for cmd in COMMANDS.iter().chain(PEER_COMMANDS) {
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
            Seat::Client,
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

    /// The peer link's own chat commands: the Mac's Arkadia alone (its
    /// seat, or pc1 on the Mac's chats without a phone), rebuilt field by
    /// field; never the thin client nor a phone.
    #[test]
    fn only_the_peer_link_sends_its_own_chat_commands() {
        let snap = Some(SNAPSHOT);
        let session = "0b1c2d3e-0000-4000-8000-000000000001";
        let peer = |command: Value| {
            check_invoke(
                "chat_command",
                &json!({ "command": command }),
                snap,
                7,
                Seat::Peer,
            )
        };
        for (command, runs) in [
            (
                json!({"type": "session_prompt", "chatId": "chat-1", "requestId": "r1",
                    "sessionId": session, "accountId": "x", "path": "C:/x"}),
                json!({"type": "session_prompt", "chatId": "chat-1", "requestId": "r1",
                    "sessionId": session}),
            ),
            (
                json!({"type": "reload_plugins", "chatId": "chat-1", "extra": 1}),
                json!({"type": "reload_plugins", "chatId": "chat-1"}),
            ),
            (
                json!({"type": "sleep", "chatId": "chat-1"}),
                json!({"type": "sleep", "chatId": "chat-1"}),
            ),
            (
                json!({"type": "artifact_reply", "chatId": "chat-1", "url": "https://a"}),
                json!({"type": "artifact_reply", "chatId": "chat-1", "url": "https://a"}),
            ),
        ] {
            assert_eq!(
                peer(command.clone()),
                Ok(json!({"accountId": "1e37cada", "command": runs})),
                "{command}"
            );
            assert!(
                chat(command.clone(), snap).is_err(),
                "thin client: {command}"
            );
            let kind = command["type"].as_str().unwrap();
            let bare = json!({"type": kind, "chatId": "chat-2", "requestId": "r",
                "sessionId": session, "url": "https://a"});
            assert!(peer_chat_command(&bare, snap, None).is_ok(), "{kind}");
            assert!(
                peer_chat_command(&bare, snap, Some(3)).is_err(),
                "phone: {kind}"
            );
        }
        for bad in [
            json!({"type": "session_prompt", "chatId": "chat-1", "requestId": "r",
                "sessionId": "../../secret"}),
            json!({"type": "session_prompt", "chatId": "chat-1", "sessionId": session}),
            json!({"type": "artifact_reply", "chatId": "chat-1"}),
            json!({"type": "sleep", "chatId": "term-1"}),
            json!({"type": "sleep", "chatId": "chat-1", "to": "client:2"}),
        ] {
            assert!(peer(bad.clone()).is_err(), "{bad}");
        }
        // The rest stays the owner's actions', the peer's seat or not.
        for refused in [
            "sessions",
            "rewind_points",
            "relaunch",
            "restore_code",
            "mcp_action",
            "visual_open",
            "visual_report",
            "close",
        ] {
            assert!(
                peer(json!({"type": refused, "chatId": "chat-1"})).is_err(),
                "{refused}"
            );
        }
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
        let claim =
            |args: Value| check_invoke("reminder_claim", &args, None, 1, Seat::Client).is_ok();
        assert!(claim(json!({"id": "r", "outcome": "dismissed"})));
        assert!(claim(json!({"id": "r", "outcome": "stopped"})));
        assert!(!claim(json!({"id": "r", "outcome": "launched"})));
        assert!(!claim(json!({"id": "r"})));
    }

    #[test]
    fn a_reminder_is_edited_but_never_launched_piecewise() {
        for cmd in ["reminder_set_at", "reminder_set_repeat", "reminder_requeue"] {
            assert!(
                check_invoke(cmd, &json!({"id": "r"}), None, 1, Seat::Client).is_ok(),
                "{cmd}"
            );
        }
        for cmd in ["reminder_unclaim", "reminder_note_pane"] {
            assert!(
                check_invoke(cmd, &json!({"doneId": "r"}), None, 1, Seat::Client).is_err(),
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
        let preview = |path: &str| {
            check_invoke(
                "session_preview",
                &json!({ "path": path }),
                None,
                1,
                Seat::Client,
            )
        };
        let real = crate::sessions::projects_root()
            .unwrap()
            .join("C--a")
            .join("0f1e.jsonl");
        assert!(preview(&real.to_string_lossy()).is_ok());
        assert!(preview(&format!("{root}{s}..{s}x")).is_err());
        assert!(check_invoke("session_preview", &json!({}), None, 1, Seat::Client).is_err());
    }

    /// pc1's Chrome mirror: the Mac's app only, a pane of pc1 to start it,
    /// every field within its bounds, nothing else.
    #[test]
    fn the_chrome_mirror_is_the_peer_seat_s_alone_within_bounds() {
        const PANE: &str = "term-1";
        let peer = |cmd: &str, args: Value| check_invoke(cmd, &args, Some(SNAPSHOT), 1, Seat::Peer);
        let open = json!({"paneId": PANE, "width": 1280, "height": 800});
        assert_eq!(peer("chrome_mirror_open", open.clone()), Ok(open.clone()));
        for cmd in PEER_COMMANDS {
            let args = match *cmd {
                "chrome_mirror_open" => open.clone(),
                "chrome_mirror_input" => {
                    json!({"paneId": PANE, "input": {"kind": "text", "text": "a"}})
                }
                _ => json!({"paneId": PANE}),
            };
            assert!(peer(cmd, args.clone()).is_ok(), "{cmd}");
            // Never the thin client page.
            let thin = check_invoke(cmd, &args, Some(SNAPSHOT), 1, Seat::Client);
            assert!(thin.is_err(), "{cmd} on the client seat");
        }
        // Started or taken back on a pane of pc1 only.
        let elsewhere = json!({"paneId": "mac-pane", "width": 1280, "height": 800});
        assert!(peer("chrome_mirror_open", elsewhere).is_err());
        assert!(peer("chrome_mirror_resume", json!({"paneId": "mac-pane"})).is_err());
        assert!(peer("chrome_mirror_window", json!({"paneId": "mac-pane"})).is_err());
        assert!(check_invoke("chrome_mirror_open", &open, None, 1, Seat::Peer).is_err());
        let window = json!({"paneId": PANE});
        assert!(check_invoke("chrome_mirror_window", &window, None, 1, Seat::Peer).is_err());
        // The window's pane alone: never an account nor a size of the Mac's.
        for refused in [
            json!({"paneId": PANE, "accountId": "acc"}),
            json!({"paneId": PANE, "key": "chrome:x"}),
            json!({"paneId": "a b"}),
            json!({}),
        ] {
            assert!(
                peer("chrome_mirror_window", refused.clone()).is_err(),
                "{refused}"
            );
        }
        assert!(peer("chrome_mirror_close", json!({"paneId": "gone-pane"})).is_ok());
        for refused in [
            json!({"paneId": PANE, "width": 99, "height": 800}),
            json!({"paneId": PANE, "width": 1280, "height": 4001}),
            json!({"paneId": PANE, "width": 1280.5, "height": 800}),
            json!({"paneId": PANE, "width": "1280", "height": 800}),
            json!({"paneId": PANE, "width": 1280}),
            json!({"paneId": PANE, "width": 1280, "height": 800, "x": 0}),
            json!({"paneId": "a b", "width": 1280, "height": 800}),
            json!({"paneId": "x".repeat(129), "width": 1280, "height": 800}),
            json!({"paneId": "", "width": 1280, "height": 800}),
            json!(null),
        ] {
            assert!(
                check_mirror("chrome_mirror_open", &refused).is_err(),
                "{refused}"
            );
        }
        assert!(check_mirror(
            "chrome_mirror_open",
            &json!({"paneId": "x".repeat(128), "width": 100, "height": 4000})
        )
        .is_ok());

        let input = |input: Value| {
            check_mirror(
                "chrome_mirror_input",
                &json!({"paneId": PANE, "input": input}),
            )
        };
        let accepted = [
            json!({"kind": "mouse", "type": "down", "x": 0.0, "y": 1.0, "button": "left", "clickCount": 1, "modifiers": 0}),
            json!({"kind": "mouse", "type": "move", "x": 0.5, "y": 0.25, "button": "middle", "clickCount": 3, "modifiers": 15}),
            // A bare move, as the Mac's Chrome view sends it.
            json!({"kind": "mouse", "type": "move", "x": 1, "y": 0, "button": "none", "clickCount": 0, "modifiers": 0}),
            json!({"kind": "wheel", "x": 0.5, "y": 0.5, "dx": -10000, "dy": 120.5, "modifiers": 0}),
            json!({"kind": "key", "type": "up", "code": "KeyA", "key": "a", "modifiers": 2}),
            json!({"kind": "key", "type": "down", "code": "", "key": "é", "modifiers": 0}),
            json!({"kind": "text", "text": "é".repeat(2000)}),
        ];
        for ok in accepted {
            assert_eq!(input(ok.clone()), Ok(json!({"paneId": PANE, "input": ok})));
        }
        let mouse = json!({"kind": "mouse", "type": "down", "x": 0.5, "y": 0.5, "button": "left", "clickCount": 1, "modifiers": 0});
        let with = |field: &str, v: Value| {
            let mut m = mouse.clone();
            m[field] = v;
            m
        };
        let refused = [
            with("type", json!("drag")),
            with("x", json!(1.01)),
            with("y", json!(-0.1)),
            with("x", json!("0.5")),
            with("button", json!("back")),
            with("button", json!(null)),
            with("clickCount", json!(4)),
            with("modifiers", json!(16)),
            with("modifiers", json!(-1)),
            with("extra", json!(1)),
            json!({"kind": "mouse", "type": "down", "x": 0.5, "y": 0.5, "button": "left", "modifiers": 0}),
            json!({"kind": "wheel", "x": 0.5, "y": 0.5, "dx": 10000.5, "dy": 0, "modifiers": 0}),
            json!({"kind": "wheel", "x": 0.5, "y": 0.5, "dx": 0, "dy": -20000, "modifiers": 0}),
            json!({"kind": "key", "type": "press", "code": "KeyA", "key": "a", "modifiers": 0}),
            json!({"kind": "key", "type": "down", "code": "K".repeat(33), "key": "a", "modifiers": 0}),
            json!({"kind": "key", "type": "down", "code": "KeyA", "key": "a".repeat(33), "modifiers": 0}),
            json!({"kind": "text", "text": "a".repeat(2001)}),
            json!({"kind": "text", "text": "a", "modifiers": 0}),
            json!({"kind": "text", "text": 5}),
            json!({"kind": "find", "text": "a", "backwards": false}),
            json!({"text": "a"}),
            json!("a"),
        ];
        for bad in refused {
            assert!(input(bad.clone()).is_err(), "{bad}");
        }
        // Never a command outside the list.
        assert!(check_mirror("chrome_view_show", &json!({"paneId": PANE})).is_err());
        assert!(check_invoke("chrome_view_show", &json!({}), None, 1, Seat::Peer).is_err());
    }

    #[test]
    fn hears_only_the_listed_events() {
        assert!(event_allowed("terminal-render"));
        assert!(event_allowed("chat-event"));
        assert!(event_allowed("mac-notification"));
        assert!(!event_allowed("chrome-mac-setup"));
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
        let shown = |_: &str, pane: &str| pane == "a";
        let t0 = Instant::now();
        c.push(FRAME_EVENT, "a".into(), frame("a1"));
        c.push(FRAME_EVENT, "a".into(), frame("a2"));
        c.push(FRAME_EVENT, "hidden".into(), frame("h1"));
        let (due, next) = c.take_due(t0, shown);
        assert_eq!(
            due,
            vec![(FRAME_EVENT, frame("a2"))],
            "latest frame only, shown panes only"
        );
        assert_eq!(next, None);

        // Within the gap: held, then sent once it has passed.
        c.push(FRAME_EVENT, "a".into(), frame("a3"));
        let (due, next) = c.take_due(t0 + Duration::from_millis(10), shown);
        assert!(due.is_empty());
        assert_eq!(next, Some(t0 + FRAME_GAP));
        let (due, _) = c.take_due(t0 + FRAME_GAP, shown);
        assert_eq!(due, vec![(FRAME_EVENT, frame("a3"))]);

        // A pane no longer shown drops its waiting frame.
        c.push(FRAME_EVENT, "a".into(), frame("a4"));
        let (due, next) = c.take_due(t0 + FRAME_GAP * 3, |_, _| false);
        assert!(due.is_empty() && next.is_none());
    }

    /// A terminal's frame and the mirror's picture of the same pane each
    /// keep their latest, and an event no longer heard drops what waits.
    #[test]
    fn pictures_are_coalesced_by_event_and_pane() {
        let frame = |s: &str| -> Arc<str> { s.into() };
        assert_eq!(
            mirror_pane(r#"{"paneId":"p-1","data":"/9j/","width":2,"height":1}"#).as_deref(),
            Some("p-1")
        );
        assert_eq!(
            mirror_pane(r#"{"width":2,"paneId":"p-2","data":""}"#).as_deref(),
            Some("p-2")
        );
        assert_eq!(mirror_pane(r#"{"data":""}"#), None);
        assert_eq!(
            picture_pane(MIRROR_FRAME_EVENT, r#"{"paneId":"p","data":""}"#).as_deref(),
            Some("p")
        );
        assert_eq!(
            picture_pane(FRAME_EVENT, r#"{"session_id":"t","cols":1}"#).as_deref(),
            Some("t")
        );

        let mut c = FrameCoalescer::default();
        let all = |_: &str, _: &str| true;
        let t0 = Instant::now();
        c.push(FRAME_EVENT, "p".into(), frame("t1"));
        c.push(MIRROR_FRAME_EVENT, "p".into(), frame("m1"));
        c.push(MIRROR_FRAME_EVENT, "p".into(), frame("m2"));
        c.push(MIRROR_FRAME_EVENT, "q".into(), frame("q1"));
        let (mut due, _) = c.take_due(t0, all);
        due.sort();
        let mut expected = vec![
            (FRAME_EVENT, frame("t1")),
            (MIRROR_FRAME_EVENT, frame("m2")),
            (MIRROR_FRAME_EVENT, frame("q1")),
        ];
        expected.sort();
        assert_eq!(due, expected);

        // The mirror's pictures pass the terminal's pane filter (the lane's).
        c.push(FRAME_EVENT, "p".into(), frame("t2"));
        c.push(MIRROR_FRAME_EVENT, "p".into(), frame("m3"));
        let lane = |name: &str, _: &str| name != FRAME_EVENT;
        let (due, _) = c.take_due(t0 + FRAME_GAP, lane);
        assert_eq!(due, vec![(MIRROR_FRAME_EVENT, frame("m3"))]);

        // Forgotten: the mirror's waiting picture goes, the terminal's stays.
        c.push(FRAME_EVENT, "p".into(), frame("t3"));
        c.push(MIRROR_FRAME_EVENT, "p".into(), frame("m4"));
        c.forget(MIRROR_FRAME_EVENT);
        let (due, _) = c.take_due(t0 + FRAME_GAP * 3, all);
        assert_eq!(due, vec![(FRAME_EVENT, frame("t3"))]);
    }

    /// The mirror's events reach the Mac's app alone, never the thin
    /// client page; the listed events reach both.
    #[test]
    fn only_the_peer_seat_hears_the_chrome_mirror() {
        for event in PEER_EVENTS {
            assert!(may_listen(Seat::Peer, event), "{event}");
            assert!(!may_listen(Seat::Client, event), "{event}");
            assert!(!event_allowed(event), "{event}");
        }
        for event in EVENTS {
            assert!(may_listen(Seat::Client, event), "{event}");
            assert!(may_listen(Seat::Peer, event), "{event}");
        }
        assert!(!may_listen(Seat::Peer, "chrome-ready"));
        assert!(!may_listen(Seat::Peer, "remote-action"));
        // Every picture event is one a seat may hear.
        for event in FRAME_EVENTS {
            assert!(may_listen(Seat::Peer, event), "{event}");
        }
        // A copy goes by the event queue: never merged with another.
        assert!(PEER_EVENTS.contains(&MIRROR_CLIPBOARD_EVENT));
        assert!(!FRAME_EVENTS.contains(&MIRROR_CLIPBOARD_EVENT));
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
