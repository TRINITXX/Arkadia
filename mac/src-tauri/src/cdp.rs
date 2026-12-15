//! A Chrome DevTools Protocol client for Claude's Chrome on this Mac
//! (`claude_chrome`, `--remote-debugging-port=9333`), used by `chrome_view`.
//!
//! It only ever talks to 127.0.0.1:9333: the target list over HTTP
//! (`/json/list`), and a target's WebSocket, whose URL must name that same
//! host and port (`local_ws`). One task per connection reads and writes the
//! socket on Tauri's async runtime; a call waits for its answer
//! `CALL_TIMEOUT` at most, and events go to the handler given at connection.
//! A connection that fails or closes answers every pending call with an
//! error and tells the handler (`Event::Closed`): nothing here panics on
//! what Chrome sends.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::Url;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

use crate::claude_chrome::DEBUG_PORT;

const HOST: &str = "127.0.0.1";
/// How long a call waits for Chrome's answer.
const CALL_TIMEOUT: Duration = Duration::from_secs(5);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// `/json/list` is a few KB; anything far bigger is not Chrome's. Its
/// `Content-Length` says when it is whole (`http_body`).
const LIST_MAX: u64 = 4 << 20;

/// A target of `/json/list`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub web_socket_debugger_url: Option<String>,
}

/// Chrome's targets: pages, service workers, extension pages.
pub async fn list() -> Result<Vec<Target>, String> {
    let body = tokio::time::timeout(CONNECT_TIMEOUT, http_get("/json/list"))
        .await
        .map_err(|_| "Chrome n'a pas répondu".to_owned())??;
    serde_json::from_str(&body).map_err(|e| format!("/json/list: {e}"))
}

async fn http_get(path: &str) -> Result<String, String> {
    let mut stream = TcpStream::connect((HOST, DEBUG_PORT))
        .await
        .map_err(|e| format!("Chrome: {e}"))?;
    let request =
        format!("GET {path} HTTP/1.1\r\nHost: {HOST}:{DEBUG_PORT}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| format!("Chrome: {e}"))?;
    // Chrome keeps the connection open despite `Connection: close`: read
    // until the body is whole, not until the end of the stream.
    let mut raw = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|e| format!("Chrome: {e}"))?;
        raw.extend_from_slice(&chunk[..n]);
        if n == 0 || raw.len() as u64 > LIST_MAX || complete(&raw) {
            break;
        }
    }
    http_body(&raw).map(str::to_owned)
}

/// Whether `raw` holds a whole response: headers, and the body its
/// `Content-Length` announces. Without one, only the end of the stream says.
fn complete(raw: &[u8]) -> bool {
    let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return false;
    };
    let head = String::from_utf8_lossy(&raw[..end]);
    content_length(&head).is_some_and(|n| raw.len() >= end + 4 + n)
}

fn content_length(head: &str) -> Option<usize> {
    head.split("\r\n").skip(1).find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim()
            .eq_ignore_ascii_case("content-length")
            .then(|| value.trim().parse::<usize>().ok())?
    })
}

/// The body of an HTTP response with status 200, cut to its
/// `Content-Length` when it says one.
fn http_body(raw: &[u8]) -> Result<&str, String> {
    let text = std::str::from_utf8(raw).map_err(|_| "réponse illisible".to_owned())?;
    let (head, body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| "réponse coupée".to_owned())?;
    let status = head.split("\r\n").next().unwrap_or_default();
    if status.split(' ').nth(1) != Some("200") {
        return Err(format!("Chrome a répondu « {status} »"));
    }
    match content_length(head) {
        Some(n) => body.get(..n).ok_or_else(|| "réponse coupée".to_owned()),
        None => Ok(body),
    }
}

/// `url` if it is a WebSocket of Claude's Chrome on this Mac
/// (`ws://127.0.0.1:9333/devtools/…`), else None.
pub fn local_ws(url: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    let local = parsed.scheme() == "ws"
        && parsed.host_str() == Some(HOST)
        && parsed.port() == Some(DEBUG_PORT)
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.path().starts_with("/devtools/");
    local.then(|| parsed.to_string())
}

/// The WebSocket of page target `id` (`chrome.debugger.getTargets()`'s id).
pub fn page_ws(id: &str) -> Option<String> {
    let ok = (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric());
    ok.then(|| format!("ws://{HOST}:{DEBUG_PORT}/devtools/page/{id}"))
}

/// What a connection tells its handler.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// A CDP event (`Page.screencastFrame`, …).
    Message { method: String, params: Value },
    /// The socket closed or failed: no more events, every call fails.
    Closed,
}

/// The handler of a connection's events, called on its task.
pub type OnEvent = Box<dyn Fn(Event) + Send + Sync>;

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

/// One CDP connection. Dropped, its socket closes.
pub struct Cdp {
    out: mpsc::UnboundedSender<Message>,
    pending: Pending,
    next: AtomicU64,
}

/// What a frame from Chrome is.
#[derive(Debug, PartialEq)]
enum Incoming {
    Reply(u64, Result<Value, String>),
    Event(String, Value),
    Other,
}

fn parse_incoming(text: &str) -> Incoming {
    let Ok(Value::Object(mut msg)) = serde_json::from_str::<Value>(text) else {
        return Incoming::Other;
    };
    if let Some(id) = msg.get("id").and_then(Value::as_u64) {
        let reply = match msg.remove("error") {
            Some(error) => Err(error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("CDP error")
                .to_owned()),
            None => Ok(msg.remove("result").unwrap_or(Value::Null)),
        };
        return Incoming::Reply(id, reply);
    }
    match msg.remove("method") {
        Some(Value::String(method)) => {
            Incoming::Event(method, msg.remove("params").unwrap_or(Value::Null))
        }
        _ => Incoming::Other,
    }
}

impl Cdp {
    /// Connects to `url`, a WebSocket of Claude's Chrome (`local_ws`).
    pub async fn connect(url: &str, on_event: OnEvent) -> Result<Self, String> {
        let url = local_ws(url).ok_or("adresse refusée : pas le Chrome de Claude")?;
        let (socket, _) = tokio::time::timeout(
            CONNECT_TIMEOUT,
            tokio_tungstenite::connect_async(url.as_str()),
        )
        .await
        .map_err(|_| "Chrome n'a pas répondu".to_owned())?
        .map_err(|e| format!("Chrome: {e}"))?;
        let (out, out_rx) = mpsc::unbounded_channel();
        let pending: Pending = Arc::default();
        tauri::async_runtime::spawn(pump(socket, out_rx, pending.clone(), on_event));
        Ok(Self {
            out,
            pending,
            next: AtomicU64::new(1),
        })
    }

    fn frame(&self, method: &str, params: Value) -> (u64, Message) {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let text = json!({ "id": id, "method": method, "params": params }).to_string();
        (id, Message::text(text))
    }

    /// Calls `method` and waits for its result.
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let (id, frame) = self.frame(method, params);
        let (tx, rx) = oneshot::channel();
        lock(&self.pending).insert(id, tx);
        if self.out.send(frame).is_err() {
            lock(&self.pending).remove(&id);
            return Err("connexion à Chrome fermée".into());
        }
        match tokio::time::timeout(CALL_TIMEOUT, rx).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Err("connexion à Chrome fermée".into()),
            Err(_) => {
                lock(&self.pending).remove(&id);
                Err(format!("{method} : pas de réponse de Chrome"))
            }
        }
    }

    /// Sends `method` without waiting: its answer is dropped. Sent in order
    /// with every other call of this connection.
    pub fn send(&self, method: &str, params: Value) {
        let (_, frame) = self.frame(method, params);
        let _ = self.out.send(frame);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The connection's task: frames out as they are queued, replies to their
/// callers, events to the handler. Ends when the socket fails or closes,
/// or when the `Cdp` is dropped.
async fn pump<S>(
    socket: tokio_tungstenite::WebSocketStream<S>,
    mut out: mpsc::UnboundedReceiver<Message>,
    pending: Pending,
    on_event: OnEvent,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut sink, mut stream) = socket.split();
    loop {
        tokio::select! {
            frame = out.recv() => match frame {
                Some(frame) => {
                    if sink.send(frame).await.is_err() {
                        break;
                    }
                }
                None => {
                    let _ = sink.close().await;
                    break;
                }
            },
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Text(text))) => match parse_incoming(&text) {
                    Incoming::Reply(id, reply) => {
                        if let Some(tx) = lock(&pending).remove(&id) {
                            let _ = tx.send(reply);
                        }
                    }
                    Incoming::Event(method, params) => on_event(Event::Message { method, params }),
                    Incoming::Other => {}
                },
                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
    for (_, tx) in lock(&pending).drain() {
        let _ = tx.send(Err("connexion à Chrome fermée".into()));
    }
    on_event(Event::Closed);
}

/// Why an evaluation failed.
#[derive(Debug, Clone, PartialEq)]
pub enum Fail {
    /// The script threw or its promise was rejected (no such tab, …).
    Script(String),
    /// Chrome did not answer: closed, too slow, refused the call.
    Link(String),
}

impl From<Fail> for String {
    fn from(fail: Fail) -> Self {
        match fail {
            Fail::Script(e) | Fail::Link(e) => e,
        }
    }
}

/// Evaluates `expression` in the target, awaiting a promise, and returns
/// its value.
pub async fn evaluate(cdp: &Cdp, expression: String) -> Result<Value, Fail> {
    let reply = cdp
        .call(
            "Runtime.evaluate",
            json!({ "expression": expression, "awaitPromise": true, "returnByValue": true }),
        )
        .await
        .map_err(Fail::Link)?;
    evaluated(reply)
}

/// The value of a `Runtime.evaluate` result, or why it threw.
fn evaluated(mut reply: Value) -> Result<Value, Fail> {
    if let Some(details) = reply.get("exceptionDetails") {
        let why = details
            .pointer("/exception/description")
            .or_else(|| details.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("exception")
            .lines()
            .next()
            .unwrap_or_default()
            .to_owned();
        return Err(Fail::Script(why));
    }
    Ok(reply
        .pointer_mut("/result/value")
        .map(Value::take)
        .unwrap_or(Value::Null))
}

/// Calls the JS function `function` with `args` (a JSON array, so nothing
/// of the page's reaches the script but as data).
pub async fn run(cdp: &Cdp, function: &str, args: Value) -> Result<Value, Fail> {
    evaluate(cdp, format!("({function})(...{args})")).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_claude_s_chrome_on_this_mac() {
        let ok = "ws://127.0.0.1:9333/devtools/page/ACFC6CBDCFCBA1AC87673B5F932CB06D";
        assert_eq!(local_ws(ok).as_deref(), Some(ok));
        assert!(local_ws("ws://127.0.0.1:9333/devtools/browser/c235dcdc-28ff").is_some());
        for bad in [
            "ws://localhost:9333/devtools/page/A",
            "ws://127.0.0.1:9222/devtools/page/A",
            "ws://127.0.0.1/devtools/page/A",
            "wss://127.0.0.1:9333/devtools/page/A",
            "http://127.0.0.1:9333/devtools/page/A",
            "ws://evil.com:9333/devtools/page/A",
            "ws://127.0.0.1.evil.com:9333/devtools/page/A",
            "ws://x@127.0.0.1:9333/devtools/page/A",
            "ws://127.0.0.1:9333/json/list",
            "ws://[::1]:9333/devtools/page/A",
            "",
        ] {
            assert!(local_ws(bad).is_none(), "{bad}");
        }
        assert_eq!(
            page_ws("7A0E88FC6313EAE31FB5106D3C8A7C7F").as_deref(),
            Some("ws://127.0.0.1:9333/devtools/page/7A0E88FC6313EAE31FB5106D3C8A7C7F")
        );
        assert!(page_ws("").is_none());
        assert!(page_ws("../browser/x").is_none());
        assert!(page_ws("A?x=1").is_none());
        assert!(page_ws(&"A".repeat(65)).is_none());
    }

    #[test]
    fn reads_chrome_s_http_answer() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length:7\r\nContent-Type: application/json\r\n\r\n[{}]   extra";
        assert_eq!(http_body(raw), Ok("[{}]   "));
        assert_eq!(http_body(b"HTTP/1.1 200 OK\r\n\r\n[]"), Ok("[]"));
        assert!(http_body(b"HTTP/1.1 404 Not Found\r\n\r\n").is_err());
        assert!(http_body(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n[]").is_err());
        assert!(http_body(b"HTTP/1.1 200 OK\r\n").is_err());
        assert!(http_body(b"\xff\xfe").is_err());

        assert!(complete(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[]"));
        assert!(!complete(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n[]"));
        assert!(!complete(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n"));
        // No length: whole only at the end of the stream.
        assert!(!complete(b"HTTP/1.1 200 OK\r\n\r\n[]"));
    }

    #[test]
    fn sorts_replies_from_events() {
        assert_eq!(
            parse_incoming(r#"{"id":3,"result":{"a":1}}"#),
            Incoming::Reply(3, Ok(json!({ "a": 1 })))
        );
        assert_eq!(
            parse_incoming(r#"{"id":4,"error":{"code":-32000,"message":"No target"}}"#),
            Incoming::Reply(4, Err("No target".into()))
        );
        assert_eq!(
            parse_incoming(r#"{"id":5}"#),
            Incoming::Reply(5, Ok(Value::Null))
        );
        assert_eq!(
            parse_incoming(r#"{"method":"Page.screencastFrame","params":{"sessionId":1}}"#),
            Incoming::Event("Page.screencastFrame".into(), json!({ "sessionId": 1 }))
        );
        assert_eq!(parse_incoming(r#"{"method":3}"#), Incoming::Other);
        assert_eq!(parse_incoming("[1]"), Incoming::Other);
        assert_eq!(parse_incoming("not json"), Incoming::Other);
    }

    #[test]
    fn an_evaluation_gives_its_value_or_why_it_threw() {
        assert_eq!(
            evaluated(json!({ "result": { "type": "number", "value": 7 } })),
            Ok(json!(7))
        );
        assert_eq!(
            evaluated(json!({ "result": { "type": "undefined" } })),
            Ok(Value::Null)
        );
        assert_eq!(
            evaluated(json!({
                "result": { "type": "object" },
                "exceptionDetails": {
                    "text": "Uncaught (in promise)",
                    "exception": { "description": "Error: No window with id: 9.\n    at x" }
                }
            })),
            Err(Fail::Script("Error: No window with id: 9.".into()))
        );
        assert_eq!(
            evaluated(json!({ "exceptionDetails": { "text": "Uncaught" } })),
            Err(Fail::Script("Uncaught".into()))
        );
    }
}
