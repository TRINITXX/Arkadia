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

use super::client::{chat_kind_allowed, frame_pane};
use super::RemoteHub;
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
];

/// Events pc1 hears from the Mac. `terminal-render` only for the Mac panes
/// pc1 shows (`set_shown_panes`); the rest is small.
pub const EVENTS: &[&str] = &[
    FRAME_EVENT,
    "terminal-closed",
    "terminal-cwd",
    "terminal-bell",
    CHAT_EVENT,
];

/// Actions pc1 may ask the Mac's window, on a Mac tab only.
pub const ACTIONS: &[&str] = &["closeTab", "newTab"];

/// What pc1 relays of a phone to the Mac (`send_for_phone`): its terminal
/// messages on a Mac pane, and `closeTab` of a Mac tab. Never the page's
/// `set_shown_panes`, `request_render` or `chat_command`.
const PHONE_COMMANDS: &[&str] = &[
    "send_input",
    "resize_terminal",
    "scroll_terminal",
    "send_mouse_event",
];
const PHONE_ACTIONS: &[&str] = &["closeTab"];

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

    /// Whether a chat line addressed `to` may reach this page: pc1 takes
    /// the Mac's lines for it (`peer`), the Mac the lines pc1 addressed to
    /// its socket (`client:<n>`: pc1 sends a socket only its own).
    fn takes_line_to(self, to: &str) -> bool {
        match self {
            Side::Pc1 => to == PEER_TARGET,
            Side::Mac => to.starts_with(super::client::CLIENT_PREFIX),
        }
    }
}

/// A call's answer: the Mac's result, or its error.
pub type Answer = Result<Value, String>;

/// What pc1's page asks of the Mac.
#[derive(Debug)]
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
    tabs: HashSet<String>,
    /// The projects of its last snapshot, where `newTab` may open.
    projects: HashSet<String>,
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
    /// What the Mac was last told to send frames of (`shown_union`), in the
    /// session in use.
    told: Vec<String>,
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
    fn list(v: &Value) -> &[Value] {
        v.as_array().map(Vec::as_slice).unwrap_or(&[])
    }
    let grouped = list(&snapshot["groups"])
        .iter()
        .flat_map(|g| list(&g["projects"]));
    let mut panes = HashSet::new();
    let mut tabs = HashSet::new();
    for tab in list(&snapshot["active"])
        .iter()
        .chain(grouped)
        .flat_map(|p| list(&p["tabs"]))
    {
        if let Some(id) = tab["id"].as_str() {
            tabs.insert(id.to_string());
        }
        for pane in list(&tab["panes"]) {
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
        return Err(format!("{cmd}: not a pane of the Mac"));
    }
    if cmd != "chat_command" {
        return Ok((args, None));
    }
    let command = &args["command"];
    let kind = command["type"]
        .as_str()
        .ok_or("chat command without a type")?;
    if !chat_kind_allowed(kind) {
        return Err(format!("chat command {kind}: not open on the Mac"));
    }
    if command.get("to").is_some() {
        return Err("a chat command for the Mac names no recipient".into());
    }
    // The Mac runs it on the account its own snapshot gives the chat, never
    // the caller's.
    Ok((serde_json::json!({ "command": command }), None))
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
/// with pc1's ids), and the action as it goes: `closeTab` on a tab of the
/// other machine, `newTab` (`chat` optional) in a project it has. Rebuilt
/// from the listed fields only, as `src/lib/remoteActions.ts` shapes them.
pub fn check_action(
    action: &Value,
    tabs: &HashSet<String>,
    projects: &HashSet<String>,
) -> Result<Value, String> {
    let kind = action["kind"].as_str().unwrap_or_default();
    if !ACTIONS.contains(&kind) {
        return Err(format!("action {kind}: not open on the other machine"));
    }
    match kind {
        "closeTab" => match action["tabId"].as_str() {
            Some(tab) if tabs.contains(tab) => {
                Ok(serde_json::json!({ "kind": kind, "tabId": tab }))
            }
            _ => Err(format!("{kind}: not a tab of the other machine")),
        },
        "newTab" => {
            let project = match action["projectId"].as_str() {
                Some(p) if projects.contains(p) => p,
                _ => return Err(format!("{kind}: not a project of the other machine")),
            };
            let mut checked = serde_json::json!({ "kind": kind, "projectId": project });
            match action.get("chat") {
                None | Some(Value::Null) => {}
                Some(Value::Bool(chat)) => checked["chat"] = Value::Bool(*chat),
                Some(_) => return Err(format!("{kind}: chat is not a boolean")),
            }
            Ok(checked)
        }
        _ => Err(format!("action {kind}: not open on the other machine")),
    }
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
        inner.fresh = false;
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

    /// The peer session `session` closed. Its calls fail at once. Returns
    /// the `peer-state` payload for the page when it was the one in use.
    pub fn close(&self, session: u64) -> Option<String> {
        let mut inner = self.inner.lock();
        if !inner.is_session(session) {
            return None;
        }
        inner.link = None;
        inner.pending.retain(|_, p| p.session != session);
        Some(inner.state_payload())
    }

    /// The Mac's snapshot. Returns the `peer-state` payload when it changed.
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
        let projects = snapshot_projects(state);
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
        let mut inner = self.inner.lock();
        if !inner.is_session(session) {
            return Ok(None);
        }
        // The same snapshot again (a return): the phone sees it once more.
        inner.fresh = true;
        if inner.snapshot.as_deref() == Some(raw.as_str()) {
            return Ok(None);
        }
        inner.phone = phone;
        inner.snapshot = Some(raw.into());
        inner.panes = panes;
        inner.tabs = tabs;
        inner.projects = projects;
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
        if !EVENTS.contains(&name) {
            return None;
        }
        // Read before the lock: a chat line can weigh hundreds of KB. One
        // addressed to someone else than pc1 never crosses.
        let chat = if name == CHAT_EVENT {
            let line: String = serde_json::from_str(payload).ok()?;
            let head: LineHead = serde_json::from_str(&line).ok()?;
            if head
                .to
                .as_deref()
                .is_some_and(|to| !self.side.takes_line_to(to))
            {
                return None;
            }
            Some(head)
        } else {
            None
        };
        // TODO(sub-lot 5, part 3): a Mac chat's lines to the phones that
        // show it (`peer:phone:<n>`, `server_exit`).
        let (page, phone_frame) = {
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
                    (page, phone.then_some(pane))
                }
                CHAT_EVENT => {
                    // A chat server that stopped names no chat: all the Mac's
                    // chats on its account end with it.
                    let head = chat?;
                    let mac_chat = head.chat_id.is_some_and(|c| inner.panes.contains(&c));
                    if !mac_chat && head.kind.as_deref() != Some("server_exit") {
                        return None;
                    }
                    (true, None)
                }
                _ => (true, None),
            }
        };
        if !page && phone_frame.is_none() {
            return None;
        }
        serde_json::from_str::<IgnoredAny>(payload).ok()?;
        let page = page.then(|| format!(r#"{{"name":{},"payload":{payload}}}"#, Value::from(name)));
        Some(Relayed { page, phone_frame })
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
    /// `peer_result`; dropping it gives the call up.
    pub fn send_for_phone(
        &self,
        call: Call,
        now: Instant,
    ) -> Result<(u64, Instant, oneshot::Receiver<Answer>), String> {
        let listed = match &call {
            Call::Invoke { cmd, .. } => PHONE_COMMANDS.contains(&cmd.as_str()),
            Call::Act { action } => action["kind"]
                .as_str()
                .is_some_and(|k| PHONE_ACTIONS.contains(&k)),
        };
        if self.side != Side::Pc1 || !listed {
            return Err("not open to the phone on the Mac".into());
        }
        let mut inner = self.inner.lock();
        self.send(&mut inner, call, now, false)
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
                let args = if args.is_null() {
                    Value::Object(Default::default())
                } else {
                    args
                };
                let (mut args, shown) = check_invoke(&cmd, args, &inner.panes)?;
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
                let action = check_action(&action, &inner.tabs, &inner.projects)?;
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
            mpsc::error::TrySendError::Full(_) => match self.side {
                Side::Pc1 => "the link to the Mac is busy".to_string(),
                Side::Mac => "the link to pc1 is busy".to_string(),
            },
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
        self.side == Side::Pc1 && self.inner.lock().tabs.contains(tab)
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
        ] {
            assert!(
                link.call(invoke(cmd, args.clone()), now).is_err(),
                "{cmd} {args}"
            );
        }
        let sent = texts(&mut rx);
        assert_eq!(sent.len(), 3);
        assert_eq!(sent[0]["t"], "peerInvoke");
        assert_eq!(sent[0]["cmd"], "send_input");
        assert_eq!(sent[0]["args"]["sessionId"], MAC_PANE);
        let ids: HashSet<u64> = sent.iter().map(|m| m["id"].as_u64().unwrap()).collect();
        assert_eq!(ids.len(), 3, "one id per call");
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
        assert!(inner.tabs.contains("tab-mac-1"));
        assert!(!inner.tabs.contains("tab-1-shared"));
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
        assert_eq!(
            link.receive_state(2, &mac_snapshot(), Some(PC1_SNAPSHOT)),
            Ok(None),
            "unchanged for the page"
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
        let (id, deadline, answer) = link
            .send_for_phone(
                invoke("send_input", json!({"sessionId": MAC_PANE, "bytes": [104]})),
                now,
            )
            .unwrap();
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
}
