//! What the stand-in says and when it starts the real server. Pure: lines in,
//! actions out (`main.rs` does the pipes and the process).
//!
//! A Claude Code session starts every MCP server it is configured with, and
//! each one is a ~130 MB node process that most sessions never call (measured
//! 14/12/2026 over 30 days: Playwright in 4 % of sessions, Sentry 3 %, Chrome
//! DevTools 0.2 %). The stand-in answers the handshake and the discovery
//! lists from what the server said last time, and starts it on the first
//! request it cannot answer: a tool call.

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// The cache file's layout: another one is read as no cache.
pub const FORMAT: u32 = 1;

/// Ids of the stand-in's own requests to the server: their answers never reach the client.
const INIT_ID: &str = "mcp-lazy:init";
const TOOLS_ID: &str = "mcp-lazy:tools";
const REPLAY_ID: &str = "mcp-lazy:replay";

/// Discovery requests: the same answer for a given server, kept from one session to the next.
const LISTS: [&str; 4] = [
    "tools/list",
    "prompts/list",
    "resources/list",
    "resources/templates/list",
];

/// Claude Code's first line (2.1.346): it asks whether the server speaks the
/// stateless protocol, before any handshake. Unanswered from the cache, it
/// would start every server with every session.
const PROBE: &str = "server/discover";

/// A client line longer than this is never a handshake nor a list: passed on unread.
const READ_LIMIT: usize = 64 * 1024;

/// What a server said the last time it ran, by the command that starts it.
#[derive(Serialize, Deserialize, Clone, PartialEq, Default, Debug)]
pub struct Cache {
    pub format: u32,
    /// The server's files when it was recorded (`main::stamp`): changed, it is recorded again.
    pub stamp: String,
    /// The protocol version the client asked for: the answer was negotiated on it.
    pub protocol: String,
    /// The result of `initialize`.
    pub initialize: Option<Value>,
    /// The result of each list asked without a cursor, when it came whole.
    pub lists: BTreeMap<String, Value>,
    /// What the server answered to `PROBE`: its `result`, or its `error` (it doesn't know it).
    #[serde(default)]
    pub probe: Option<Value>,
}

#[derive(Debug, PartialEq)]
pub enum Action {
    /// Start the real server, before anything is written to it.
    Spawn,
    ToClient(Vec<u8>),
    ToServer(Vec<u8>),
    /// What the server said changed: keep it for the next session.
    Save(Cache),
    /// The server refused its handshake: nothing left to stand in for.
    Exit(i32),
}

#[derive(Debug, PartialEq, Clone, Copy)]
enum Mode {
    /// Nothing recorded: the first line starts the server, and it is recorded.
    Cold,
    /// Answering from the cache, no server.
    Lazy,
    /// The server starts: the client's lines wait for its handshake.
    Starting,
    /// Every line passes through.
    Live,
}

pub struct Proxy {
    mode: Mode,
    cache: Cache,
    /// The client's `initialize` params, replayed to the server when it starts.
    client_init: Option<Value>,
    /// The client said `notifications/initialized`.
    initialized: bool,
    /// Requests answered for the server while it slept, sent to it once it runs.
    deferred: Vec<Value>,
    /// Client lines held while the server starts.
    queue: Vec<Vec<u8>>,
    /// The tool list the client got from the cache: checked against the server's once it runs.
    served_tools: Option<Value>,
    /// Client requests whose answer is worth keeping, by id.
    recording: HashMap<String, String>,
    /// The stand-in's own requests still unanswered.
    internal: usize,
    dirty: bool,
}

fn line(value: &Value) -> Vec<u8> {
    let mut out = serde_json::to_vec(value).unwrap_or_default();
    out.push(b'\n');
    out
}

fn result(id: &Value, result: Value) -> Action {
    Action::ToClient(line(&json!({ "jsonrpc": "2.0", "id": id, "result": result })))
}

/// A list asked from its start: its answer is the whole list, or says a cursor follows.
fn whole_list(method: &str, msg: &Value) -> bool {
    LISTS.contains(&method) && msg.pointer("/params/cursor").is_none()
}

impl Proxy {
    /// `cache`: what the server said last time, if its files haven't changed since.
    pub fn new(cache: Option<Cache>, stamp: String) -> Self {
        let usable = cache.filter(|c| c.initialize.is_some());
        let mode = if usable.is_some() { Mode::Lazy } else { Mode::Cold };
        let cache = usable.unwrap_or(Cache {
            format: FORMAT,
            stamp,
            ..Cache::default()
        });
        Proxy {
            mode,
            cache,
            client_init: None,
            initialized: false,
            deferred: Vec::new(),
            queue: Vec::new(),
            served_tools: None,
            recording: HashMap::new(),
            internal: 0,
            dirty: false,
        }
    }

    /// The server runs (or is starting).
    #[cfg(test)]
    pub fn started(&self) -> bool {
        matches!(self.mode, Mode::Starting | Mode::Live)
    }

    /// A line from the client.
    pub fn on_client(&mut self, raw: &[u8]) -> Vec<Action> {
        match self.mode {
            Mode::Live => vec![self.forward(raw)],
            Mode::Starting => {
                self.queue.push(raw.to_vec());
                Vec::new()
            }
            Mode::Cold => {
                self.mode = Mode::Live;
                vec![Action::Spawn, self.forward(raw)]
            }
            Mode::Lazy => self.answer(raw),
        }
    }

    /// Passes a client line on, noting a request whose answer is kept.
    fn forward(&mut self, raw: &[u8]) -> Action {
        if raw.len() <= READ_LIMIT {
            if let Ok(msg) = serde_json::from_slice::<Value>(raw) {
                self.note(&msg);
            }
        }
        Action::ToServer(raw.to_vec())
    }

    fn note(&mut self, msg: &Value) {
        let Some(method) = msg.get("method").and_then(Value::as_str) else {
            return;
        };
        if method == "notifications/cancelled" {
            // Its answer may never come: awaited forever, every server line would be read.
            if let Some(id) = msg.pointer("/params/requestId") {
                self.recording.remove(&id.to_string());
            }
            return;
        }
        let Some(id) = msg.get("id") else {
            return;
        };
        if method == "initialize" {
            let asked = msg
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or_default();
            self.cache.protocol = asked.to_string();
        } else if method != PROBE && !whole_list(method, msg) {
            return;
        }
        self.recording.insert(id.to_string(), method.to_string());
    }

    /// Lazy: answers from the cache, or starts the server for what the cache cannot say.
    fn answer(&mut self, raw: &[u8]) -> Vec<Action> {
        let Ok(msg) = serde_json::from_slice::<Value>(raw) else {
            return self.wake(raw);
        };
        let Some(method) = msg.get("method").and_then(Value::as_str) else {
            // An answer to a request the server never made, or a batch: the server's to judge.
            return if msg.is_object() { Vec::new() } else { self.wake(raw) };
        };
        let Some(id) = msg.get("id") else {
            // A notification: the handshake's is replayed, the others are about nothing running.
            if method == "notifications/initialized" {
                self.initialized = true;
            }
            return Vec::new();
        };
        match method {
            "initialize" => {
                let asked = msg.pointer("/params/protocolVersion").and_then(Value::as_str);
                let cached = self.cache.initialize.clone();
                match cached {
                    Some(mut init) if asked == Some(self.cache.protocol.as_str()) => {
                        self.client_init = msg.get("params").cloned();
                        // The list served may be an older one: the client must
                        // listen for `tools/list_changed`, said or not by the server.
                        if let Some(tools) = init.pointer_mut("/capabilities/tools").and_then(Value::as_object_mut) {
                            tools.insert("listChanged".into(), json!(true));
                        }
                        vec![result(id, init)]
                    }
                    // Another protocol version: the server negotiates it, and is recorded anew.
                    _ => {
                        self.cache.initialize = None;
                        self.cache.lists.clear();
                        self.mode = Mode::Live;
                        vec![Action::Spawn, self.forward(raw)]
                    }
                }
            }
            PROBE if self.cache.probe.is_some() => {
                let mut answer = self.cache.probe.clone().unwrap_or_default();
                answer["jsonrpc"] = json!("2.0");
                answer["id"] = id.clone();
                vec![Action::ToClient(line(&answer))]
            }
            "ping" => vec![result(id, json!({}))],
            // Kept for the server: it starts with the level the client chose.
            "logging/setLevel" => {
                self.deferred.push(msg.clone());
                vec![result(id, json!({}))]
            }
            _ if whole_list(method, &msg) && self.cache.lists.contains_key(method) => {
                let list = self.cache.lists[method].clone();
                if method == "tools/list" {
                    self.served_tools = Some(list.clone());
                }
                vec![result(id, list)]
            }
            _ => self.wake(raw),
        }
    }

    /// Starts the server and replays the handshake: `raw` and what follows wait for its end.
    fn wake(&mut self, raw: &[u8]) -> Vec<Action> {
        let Some(params) = self.client_init.clone() else {
            // No handshake yet: the client's own lines do it.
            self.mode = Mode::Live;
            return vec![Action::Spawn, self.forward(raw)];
        };
        self.mode = Mode::Starting;
        self.queue.push(raw.to_vec());
        let init = json!({ "jsonrpc": "2.0", "id": INIT_ID, "method": "initialize", "params": params });
        vec![Action::Spawn, Action::ToServer(line(&init))]
    }

    /// A line from the server.
    pub fn on_server(&mut self, raw: &[u8]) -> Vec<Action> {
        // Nothing awaited: the line is the client's, unread (a screenshot is megabytes).
        if self.mode == Mode::Live && self.internal == 0 && self.recording.is_empty() {
            return vec![Action::ToClient(raw.to_vec())];
        }
        let Ok(msg) = serde_json::from_slice::<Value>(raw) else {
            return vec![Action::ToClient(raw.to_vec())];
        };
        let mut actions = match msg.get("id") {
            // An answer has no method: a request of the server's own may share an id.
            Some(id) if msg.get("method").is_none() => self.on_answer(id, &msg, raw),
            _ => vec![Action::ToClient(raw.to_vec())],
        };
        if self.dirty {
            self.dirty = false;
            actions.push(Action::Save(self.cache.clone()));
        }
        actions
    }

    fn on_answer(&mut self, id: &Value, msg: &Value, raw: &[u8]) -> Vec<Action> {
        match id.as_str() {
            Some(INIT_ID) => return self.on_started(msg),
            Some(TOOLS_ID) => {
                self.internal = self.internal.saturating_sub(1);
                return self.on_tools_check(msg);
            }
            Some(REPLAY_ID) => {
                self.internal = self.internal.saturating_sub(1);
                return Vec::new();
            }
            _ => {}
        }
        if let Some(method) = self.recording.remove(&id.to_string()) {
            if method == PROBE {
                // An error is an answer too: the server doesn't know the probe.
                let said = ["result", "error"].iter().find_map(|k| Some(json!({ *k: msg.get(*k)? })));
                if said.is_some() && self.cache.probe != said {
                    self.cache.probe = said;
                    self.dirty = true;
                }
            } else if let Some(answer) = msg.get("result") {
                self.keep(&method, answer);
            }
        }
        vec![Action::ToClient(raw.to_vec())]
    }

    /// Keeps an answer for the next session: the handshake, or a list that came whole.
    fn keep(&mut self, method: &str, answer: &Value) {
        if method == "initialize" {
            if self.cache.initialize.as_ref() != Some(answer) {
                self.cache.initialize = Some(answer.clone());
                self.dirty = true;
            }
        } else if answer.get("nextCursor").is_none_or(Value::is_null)
            && self.cache.lists.get(method) != Some(answer)
        {
            self.cache.lists.insert(method.to_string(), answer.clone());
            self.dirty = true;
        }
    }

    /// The server answered the replayed handshake: it gets what waited for it.
    fn on_started(&mut self, msg: &Value) -> Vec<Action> {
        let Some(answer) = msg.get("result") else {
            return vec![Action::Exit(1)];
        };
        if self.cache.initialize.as_ref() != Some(answer) {
            // Not the server that was recorded: its lists are asked again next time.
            self.cache.initialize = Some(answer.clone());
            self.cache.lists.clear();
            self.dirty = true;
        }
        let mut actions = Vec::new();
        if self.initialized {
            actions.push(Action::ToServer(line(
                &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            )));
        }
        for mut request in std::mem::take(&mut self.deferred) {
            request["id"] = json!(REPLAY_ID);
            self.internal += 1;
            actions.push(Action::ToServer(line(&request)));
        }
        if self.served_tools.is_some() {
            self.internal += 1;
            actions.push(Action::ToServer(line(
                &json!({ "jsonrpc": "2.0", "id": TOOLS_ID, "method": "tools/list" }),
            )));
        }
        self.mode = Mode::Live;
        for raw in std::mem::take(&mut self.queue) {
            actions.push(self.forward(&raw));
        }
        actions
    }

    /// The server's tool list, against the one the client got from the cache.
    fn on_tools_check(&mut self, msg: &Value) -> Vec<Action> {
        let Some(answer) = msg.get("result") else {
            return Vec::new();
        };
        // Kept even when unchanged: a handshake that changed emptied the lists.
        self.keep("tools/list", answer);
        if self.served_tools.as_ref() == Some(answer) {
            return Vec::new();
        }
        vec![Action::ToClient(line(
            &json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" }),
        ))]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(value: Value) -> Vec<u8> {
        line(&value)
    }

    fn init_request(id: u64) -> Vec<u8> {
        msg(json!({ "jsonrpc": "2.0", "id": id, "method": "initialize",
            "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "t" } } }))
    }

    fn init_result() -> Value {
        json!({ "protocolVersion": "2025-06-18", "capabilities": { "tools": {} }, "serverInfo": { "name": "s" } })
    }

    fn tools() -> Value {
        json!({ "tools": [{ "name": "click", "inputSchema": { "type": "object" } }] })
    }

    fn recorded() -> Cache {
        Cache {
            format: FORMAT,
            stamp: "s".into(),
            protocol: "2025-06-18".into(),
            initialize: Some(init_result()),
            lists: BTreeMap::from([("tools/list".to_string(), tools())]),
            probe: None,
        }
    }

    fn sent(action: &Action) -> Value {
        match action {
            Action::ToClient(raw) | Action::ToServer(raw) => serde_json::from_slice(raw).unwrap(),
            other => panic!("not a line: {other:?}"),
        }
    }

    /// A session that never calls a tool never starts the server.
    #[test]
    fn answers_the_handshake_and_the_lists_without_the_server() {
        let mut p = Proxy::new(Some(recorded()), "s".into());
        let a = p.on_client(&init_request(0));
        let mut served = init_result();
        served["capabilities"]["tools"]["listChanged"] = json!(true);
        assert_eq!(sent(&a[0]), json!({ "jsonrpc": "2.0", "id": 0, "result": served }));
        assert!(matches!(a[0], Action::ToClient(_)));
        assert!(p.on_client(&msg(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))).is_empty());
        let a = p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })));
        assert_eq!(sent(&a[0])["result"], tools());
        let a = p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" })));
        assert_eq!(sent(&a[0]), json!({ "jsonrpc": "2.0", "id": 2, "result": {} }));
        assert!(!p.started());
    }

    /// The first tool call starts it: handshake replayed, then the call, in the client's order.
    #[test]
    fn starts_the_server_on_the_first_call() {
        let mut p = Proxy::new(Some(recorded()), "s".into());
        p.on_client(&init_request(0));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })));
        let call = msg(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "click" } }));
        let a = p.on_client(&call);
        assert_eq!(a[0], Action::Spawn);
        let replay = sent(&a[1]);
        assert_eq!(replay["method"], "initialize");
        assert_eq!(replay["params"]["clientInfo"]["name"], "t");
        // A second call while it starts waits behind the first.
        let second = msg(json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "click" } }));
        assert!(p.on_client(&second).is_empty());

        let a = p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": INIT_ID, "result": init_result() })));
        let methods: Vec<Value> = a.iter().map(|x| sent(x)["method"].clone()).collect();
        assert_eq!(methods, ["notifications/initialized", "tools/list", "tools/call", "tools/call"]);
        assert!(a.iter().all(|x| matches!(x, Action::ToServer(_))));
        assert_eq!(sent(&a[2])["id"], 2);
        assert_eq!(sent(&a[3])["id"], 3);

        // Its own check of the tool list is swallowed when nothing changed.
        assert!(p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": TOOLS_ID, "result": tools() }))).is_empty());
        // The call's answer is the client's, untouched.
        let answer = msg(json!({ "jsonrpc": "2.0", "id": 2, "result": { "content": [] } }));
        assert_eq!(p.on_server(&answer), vec![Action::ToClient(answer.clone())]);
    }

    /// The server's tools changed since it was recorded: the client is told, the cache follows.
    #[test]
    fn tells_the_client_when_the_tools_changed() {
        let mut p = Proxy::new(Some(recorded()), "s".into());
        p.on_client(&init_request(0));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call" })));
        p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": INIT_ID, "result": init_result() })));
        let newer = json!({ "tools": [{ "name": "tap" }] });
        let a = p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": TOOLS_ID, "result": newer })));
        assert_eq!(sent(&a[0])["method"], "notifications/tools/list_changed");
        match &a[1] {
            Action::Save(cache) => assert_eq!(cache.lists["tools/list"], newer),
            other => panic!("no save: {other:?}"),
        }
    }

    /// A handshake that changed empties the lists: the checked tool list is kept all the same.
    #[test]
    fn keeps_the_tools_of_a_server_whose_handshake_changed() {
        let mut p = Proxy::new(Some(recorded()), "s".into());
        p.on_client(&init_request(0));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call" })));
        let mut newer = init_result();
        newer["serverInfo"]["version"] = json!("2");
        p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": INIT_ID, "result": newer })));
        let a = p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": TOOLS_ID, "result": tools() })));
        match a.as_slice() {
            [Action::Save(cache)] => assert_eq!(cache.lists["tools/list"], tools()),
            other => panic!("no save: {other:?}"),
        }
    }

    /// A cancelled list is no longer awaited: server lines pass unread again.
    #[test]
    fn forgets_a_cancelled_request() {
        let mut p = Proxy::new(None, "s".into());
        p.on_client(&init_request(0));
        p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": 0, "result": init_result() })));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "method": "notifications/cancelled", "params": { "requestId": 1 } })));
        assert!(p.recording.is_empty());
    }

    /// Claude Code's probe before the handshake is answered as the server did, without it.
    #[test]
    fn answers_the_probe_from_the_cache() {
        let probe = |id: &str| msg(json!({ "jsonrpc": "2.0", "id": id, "method": PROBE, "params": {} }));
        let refused = json!({ "code": -32601, "message": "Method not found" });
        // Never asked before: the server says, and it is kept.
        let mut p = Proxy::new(Some(recorded()), "s".into());
        assert_eq!(p.on_client(&probe("p1"))[0], Action::Spawn);
        let a = p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": "p1", "error": refused })));
        let kept = match &a[1] {
            Action::Save(cache) => cache.clone(),
            other => panic!("no save: {other:?}"),
        };
        assert_eq!(kept.probe, Some(json!({ "error": refused })));
        // Next session: answered at once, then the handshake, no server.
        let mut p = Proxy::new(Some(kept), "s".into());
        let a = p.on_client(&probe("p2"));
        assert_eq!(sent(&a[0]), json!({ "jsonrpc": "2.0", "id": "p2", "error": refused }));
        assert!(matches!(p.on_client(&init_request(0))[0], Action::ToClient(_)));
        assert!(!p.started());
    }

    /// Nothing recorded: the server starts at once, and what it says is kept.
    #[test]
    fn records_a_server_it_never_saw() {
        let mut p = Proxy::new(None, "s".into());
        let a = p.on_client(&init_request(0));
        assert_eq!(a[0], Action::Spawn);
        assert_eq!(a[1], Action::ToServer(init_request(0)));
        let a = p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": 0, "result": init_result() })));
        assert!(matches!(a[0], Action::ToClient(_)));
        assert!(matches!(a[1], Action::Save(_)));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })));
        let a = p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": 1, "result": tools() })));
        match &a[1] {
            Action::Save(cache) => assert_eq!(cache, &recorded()),
            other => panic!("no save: {other:?}"),
        }
    }

    /// A list cut in pages, or asked from a cursor, is never kept as the whole list.
    #[test]
    fn keeps_no_partial_list() {
        let mut p = Proxy::new(None, "s".into());
        p.on_client(&init_request(0));
        p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": 0, "result": init_result() })));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })));
        let paged = json!({ "tools": [], "nextCursor": "p2" });
        let a = p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": 1, "result": paged })));
        assert_eq!(a.len(), 1);
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": { "cursor": "p2" } })));
        let a = p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": 2, "result": tools() })));
        assert_eq!(a.len(), 1);
    }

    /// A client on another protocol version gets the server's own handshake.
    #[test]
    fn another_protocol_version_goes_to_the_server() {
        let mut p = Proxy::new(Some(recorded()), "s".into());
        let other = msg(json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize",
            "params": { "protocolVersion": "2026-01-01" } }));
        let a = p.on_client(&other);
        assert_eq!(a, vec![Action::Spawn, Action::ToServer(other.clone())]);
    }

    /// A server that refuses the replayed handshake ends the stand-in.
    #[test]
    fn a_refused_handshake_ends_it() {
        let mut p = Proxy::new(Some(recorded()), "s".into());
        p.on_client(&init_request(0));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call" })));
        let a = p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": INIT_ID, "error": { "code": -1, "message": "no" } })));
        assert_eq!(a, vec![Action::Exit(1)]);
    }

    /// The log level chosen while the server slept reaches it when it starts.
    #[test]
    fn replays_the_log_level() {
        let mut p = Proxy::new(Some(recorded()), "s".into());
        p.on_client(&init_request(0));
        let a = p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 1, "method": "logging/setLevel", "params": { "level": "debug" } })));
        assert_eq!(sent(&a[0])["result"], json!({}));
        p.on_client(&msg(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call" })));
        let a = p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": INIT_ID, "result": init_result() })));
        let replayed = sent(&a[0]);
        assert_eq!(replayed["method"], "logging/setLevel");
        assert_eq!(replayed["params"]["level"], "debug");
        assert!(p.on_server(&msg(json!({ "jsonrpc": "2.0", "id": REPLAY_ID, "result": {} }))).is_empty());
    }

    /// A request of the server's own (roots, sampling) is the client's, whatever its id.
    #[test]
    fn a_server_request_passes_through() {
        let mut p = Proxy::new(None, "s".into());
        p.on_client(&init_request(0));
        let roots = msg(json!({ "jsonrpc": "2.0", "id": 0, "method": "roots/list" }));
        assert_eq!(p.on_server(&roots), vec![Action::ToClient(roots.clone())]);
    }
}
