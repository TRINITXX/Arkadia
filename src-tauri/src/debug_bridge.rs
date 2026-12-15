//! Test bridge, DEBUG BUILDS ONLY (`lib.rs` declares this module under
//! `cfg(debug_assertions)`): a tiny HTTP server that drives the page without
//! the screen, for `scripts/mac-check.sh eval` and `shot`.
//!
//!   POST /eval   body = a JS expression or an async function body (with
//!                `return`), run in the "main" webview; answers
//!                `{"ok":true,"value":<JSON>}` or
//!                `{"ok":false,"error":"…","stack":"…"}`.
//!   GET  /windows  the window labels, the pid and, on macOS, each window's
//!                `windowNumber` (the id `screencapture -l` takes).
//!
//! It runs code in the app, so it is loopback-only, refuses any Host other
//! than its own (DNS rebinding) and any request a browser sent (`Origin`,
//! `Sec-Fetch-*`), whatever the page. The result comes back through the
//! `plugin:event|emit` call every window of `capabilities/default.json`
//! already holds (`core:default`): no command, no capability added.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State as AxState;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tauri::{AppHandle, Listener, Manager};
use tokio::sync::oneshot;

use crate::popup::log_line;

const PORT: u16 = 47690;
/// Event the page emits with its result (`wrap`).
const RESULT_EVENT: &str = "debug-bridge-result";
const EVAL_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_BODY: usize = 1 << 20;

type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>;

#[derive(Clone)]
struct Ctx {
    app: AppHandle,
    pending: Pending,
}

/// Starts the server and the listener of the page's answers.
pub fn spawn(app: AppHandle) {
    let pending: Pending = Arc::default();
    let answers = pending.clone();
    app.listen(RESULT_EVENT, move |event| {
        let Ok(answer) = serde_json::from_str::<Value>(event.payload()) else {
            return;
        };
        let Some(id) = answer.get("id").and_then(Value::as_str) else {
            return;
        };
        if let Some(tx) = answers.lock().remove(id) {
            let _ = tx.send(answer);
        }
    });
    tauri::async_runtime::spawn(serve(Ctx { app, pending }));
}

async fn serve(ctx: Ctx) {
    let listener = match tokio::net::TcpListener::bind(("127.0.0.1", PORT)).await {
        Ok(l) => l,
        Err(e) => {
            log_line(&format!(
                "[debug-bridge] cannot listen on 127.0.0.1:{PORT}: {e}"
            ));
            return;
        }
    };
    log_line(&format!("[debug-bridge] listening on 127.0.0.1:{PORT}"));
    let router = Router::new()
        .route("/eval", post(eval_route))
        .route("/windows", get(windows_route))
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY))
        .with_state(ctx);
    if let Err(e) = axum::serve(listener, router).await {
        log_line(&format!("[debug-bridge] server stopped: {e}"));
    }
}

/// Lets a request through only if it comes from a plain local client (curl):
/// this host and port, and none of the headers a browser adds. A web page
/// can reach a loopback port, and a rebinding page sends its own Host.
fn check_request(headers: &HeaderMap) -> Result<(), StatusCode> {
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .ok_or(StatusCode::FORBIDDEN)?;
    let own = host == format!("127.0.0.1:{PORT}")
        || host.eq_ignore_ascii_case(&format!("localhost:{PORT}"));
    if !own || headers.contains_key("origin") || headers.contains_key("sec-fetch-site") {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(())
}

/// Whether `code` is statements (run as a function body, `return` to answer)
/// rather than one expression. Statements: a leading keyword, a line that
/// starts with `return`, or a `;` outside quotes and brackets that is not
/// the last character (so an arrow function's block body stays an
/// expression). The one miss: statements with no `;`, no leading keyword and
/// no `return` line, which cannot answer anyway.
fn is_body(code: &str) -> bool {
    let code = code.trim();
    let first = code
        .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '$')
        .next()
        .unwrap_or("");
    const STATEMENT: &[&str] = &[
        "const", "let", "var", "return", "if", "for", "while", "do", "try", "throw", "switch",
        "function", "class",
    ];
    if STATEMENT.contains(&first) || code.lines().any(|l| l.trim_start().starts_with("return ")) {
        return true;
    }
    let code = code.trim_end_matches(';');
    let (mut depth, mut quote, mut escaped) = (0i32, None::<char>, false);
    for c in code.chars() {
        match quote {
            Some(q) => {
                if escaped {
                    escaped = false;
                } else if c == '\\' {
                    escaped = true;
                } else if c == q {
                    quote = None;
                }
            }
            None => match c {
                '\'' | '"' | '`' => quote = Some(c),
                '(' | '[' | '{' => depth += 1,
                ')' | ']' | '}' => depth -= 1,
                ';' if depth <= 0 => return true,
                _ => {}
            },
        }
    }
    false
}

/// The script injected in the page: runs `code` and emits `{id, ok, …}`.
/// A native injection is not under the page's CSP (no `eval` there), so the
/// code is spliced in as source, never passed through `new Function`.
fn wrap(id: &str, code: &str) -> String {
    let run = if is_body(code) {
        format!("{{\n{code}\n}}")
    } else {
        format!("(\n{}\n)", code.trim().trim_end_matches(';'))
    };
    format!(
        r#"(async () => {{
  const send = (p) => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', {{ event: '{RESULT_EVENT}', payload: {{ id: '{id}', ...p }} }});
  try {{
    const v = await (async () => {run})();
    let value = null;
    try {{ value = JSON.stringify(v) ?? null; }} catch (_) {{ value = JSON.stringify(String(v)); }}
    await send({{ ok: true, value }});
  }} catch (e) {{
    await send({{ ok: false, error: String((e && e.message) || e), stack: (e && e.stack) ? String(e.stack) : null }});
  }}
}})();"#
    )
}

fn reply(status: StatusCode, body: Value) -> Response {
    (status, Json(body)).into_response()
}

async fn eval_route(AxState(ctx): AxState<Ctx>, headers: HeaderMap, code: String) -> Response {
    if let Err(status) = check_request(&headers) {
        return reply(status, json!({ "ok": false, "error": "refused" }));
    }
    let Some(window) = ctx.app.get_webview_window("main") else {
        return reply(
            StatusCode::OK,
            json!({ "ok": false, "error": "no main window" }),
        );
    };
    let id = uuid::Uuid::new_v4().simple().to_string();
    let (tx, rx) = oneshot::channel();
    ctx.pending.lock().insert(id.clone(), tx);
    if let Err(e) = window.eval(wrap(&id, &code)) {
        ctx.pending.lock().remove(&id);
        return reply(
            StatusCode::OK,
            json!({ "ok": false, "error": format!("eval failed: {e}") }),
        );
    }
    let answer = match tokio::time::timeout(EVAL_TIMEOUT, rx).await {
        Ok(Ok(answer)) => answer,
        _ => {
            ctx.pending.lock().remove(&id);
            return reply(
                StatusCode::OK,
                json!({ "ok": false, "error": "no answer within 15 s (syntax error, or a page that never settles)" }),
            );
        }
    };
    // `value` is the page's JSON text: embedded as JSON, not as a string.
    let value = answer
        .get("value")
        .and_then(Value::as_str)
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or(Value::Null);
    if answer.get("ok") == Some(&Value::Bool(true)) {
        reply(StatusCode::OK, json!({ "ok": true, "value": value }))
    } else {
        reply(
            StatusCode::OK,
            json!({ "ok": false, "error": answer.get("error"), "stack": answer.get("stack") }),
        )
    }
}

async fn windows_route(AxState(ctx): AxState<Ctx>, headers: HeaderMap) -> Response {
    if let Err(status) = check_request(&headers) {
        return reply(status, json!({ "ok": false, "error": "refused" }));
    }
    let labels: Vec<String> = ctx.app.webview_windows().into_keys().collect();
    let numbers = window_numbers(&ctx.app, &labels).await;
    let windows: Vec<Value> = labels
        .iter()
        .map(|label| json!({ "label": label, "windowNumber": numbers.get(label) }))
        .collect();
    reply(
        StatusCode::OK,
        json!({ "ok": true, "pid": std::process::id(), "windows": windows }),
    )
}

#[cfg(not(target_os = "macos"))]
async fn window_numbers(_app: &AppHandle, _labels: &[String]) -> HashMap<String, i64> {
    HashMap::new()
}

/// `NSWindow.windowNumber` of each window, the id `screencapture -l` wants.
/// Read on the main thread, where AppKit objects are touched.
#[cfg(target_os = "macos")]
async fn window_numbers(app: &AppHandle, labels: &[String]) -> HashMap<String, i64> {
    use std::ffi::{c_char, c_void};
    extern "C" {
        fn objc_msgSend();
        fn sel_registerName(name: *const c_char) -> *const c_void;
    }
    let (tx, rx) = oneshot::channel();
    let handle = app.clone();
    let labels = labels.to_vec();
    let sent = app.run_on_main_thread(move || {
        let mut numbers = HashMap::new();
        for label in labels {
            let Some(window) = handle.get_webview_window(&label) else {
                continue;
            };
            let Ok(ns_window) = window.ns_window() else {
                continue;
            };
            // SAFETY: `ns_window` is a live NSWindow (we are on the main
            // thread, the window is owned by `window`); `windowNumber` takes
            // no argument and returns an NSInteger.
            let number = unsafe {
                let send: unsafe extern "C" fn(*mut c_void, *const c_void) -> isize =
                    std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
                send(ns_window, sel_registerName(c"windowNumber".as_ptr()))
            };
            numbers.insert(label, number as i64);
        }
        let _ = tx.send(numbers);
    });
    if sent.is_err() {
        return HashMap::new();
    }
    tokio::time::timeout(Duration::from_secs(3), rx)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(*k, v.parse().unwrap());
        }
        h
    }

    /// curl from the machine passes; a page (Origin, Sec-Fetch-*) or a
    /// rebinding host (a name that resolves to 127.0.0.1) does not.
    #[test]
    fn only_a_local_client_with_our_own_host_gets_in() {
        for host in ["127.0.0.1:47690", "localhost:47690", "LocalHost:47690"] {
            assert!(check_request(&headers(&[("host", host)])).is_ok(), "{host}");
        }
        for host in [
            "127.0.0.1",
            "127.0.0.1:47600",
            "localhost.evil.com:47690",
            "127.0.0.1:47690.evil.com",
            "evil.com:47690",
            "[::1]:47690",
        ] {
            assert!(
                check_request(&headers(&[("host", host)])).is_err(),
                "{host}"
            );
        }
        assert!(check_request(&HeaderMap::new()).is_err(), "no Host");
        let own = ("host", "127.0.0.1:47690");
        assert!(check_request(&headers(&[own, ("origin", "https://evil.com")])).is_err());
        assert!(check_request(&headers(&[own, ("origin", "null")])).is_err());
        assert!(check_request(&headers(&[own, ("sec-fetch-site", "cross-site")])).is_err());
    }

    #[test]
    fn tells_an_expression_from_statements() {
        for expr in [
            "[...a].map(b => { const t = b.x; return t })",
            "f('a;b')",
            "document.title",
            "1 + 1;",
            "  await fetch('x')  ",
            "[...a].map(f)",
        ] {
            assert!(!is_body(expr), "{expr}");
        }
        for body in [
            "const a = 1; return a",
            "return 1",
            "if (x) { y() }",
            "a(); b()",
            "let x = 2\nreturn x",
            "document.body.click()\nreturn 1",
        ] {
            assert!(is_body(body), "{body}");
        }
    }

    #[test]
    fn the_injected_script_answers_under_its_own_id() {
        let expr = wrap("abc", "document.title // note");
        assert!(expr.contains("id: 'abc'"));
        // The code ends on its own line: a trailing comment cannot eat the `)`.
        assert!(expr.contains("(\ndocument.title // note\n)"));
        assert!(wrap("abc", "return 1").contains("{\nreturn 1\n}"));
    }
}
