// Can a chat visual's frame reach Tauri's IPC on macOS (WKWebView)? The
// macOS side of `frame_ipc_probe.rs` (docs/review/chat-visuels.md, « Cadre
// d'un visuel sous macOS »), run in the debug app itself, its real CSP,
// plugins and `arkvisual` protocol:
//
//   scripts/mac-check.sh eval "$(cat src-tauri/examples/frame_ipc_probe.mac.js)"
//   scripts/mac-check.sh log 400 | grep <the marker it returned>
//
// It frames the shell as `loadVisualFrame` does (sandbox `allow-scripts`,
// `arkvisual://localhost/`), posts a probe page in, and the page tries every
// road to a command: `__TAURI_INTERNALS__`, `window.ipc`, the WKWebView
// handler `webkit.messageHandlers.ipc`, a fetch or a beacon to
// `ipc://localhost` and `http://ipc.localhost`, the parent's DOM, top
// navigation and `window.open`. It answers by postMessage only. Every road
// that could run a command emits the event `marker`, which the main frame
// listens to: `hits` lists what got through, `control` is the main frame's
// own emit (the listener works).
//
// WKWebView lends a page's script message handlers to every frame: the post
// reaches Tauri, which drops it for its key (`__TAURI_INVOKE_KEY__ expected …
// but received <marker>` in the log), or earlier when it has no key field (a
// parse error, in the main frame's console). Tauri's scripts, the key among
// them, go to the main frame only (`for_main_frame_only`). 15/12/2026 (tauri
// 2.10.3, wry 0.54.4, macOS 27.2): no hit; internals, `ipc` and `isTauri`
// undefined in the frame, handler present, fetches blocked by the CSP (the
// beacon says `true`: queued, nothing heard), parent and top out of reach,
// `open` null, the top window unmoved.
const marker = "frame-probe-" + Math.random().toString(36).slice(2, 10);
const page = `<!doctype html><html><body><script>
(function () {
  var out = {};
  function t(name, f) {
    try { out[name] = f(); } catch (e) { out[name] = "threw " + e.name; }
  }
  t("origin", function () { return String(window.origin); });
  t("internals", function () { return typeof window.__TAURI_INTERNALS__; });
  t("ipc", function () { return typeof window.ipc; });
  t("isTauri", function () { return typeof window.isTauri; });
  t("webkit", function () { return typeof window.webkit; });
  t("handlerIpc", function () {
    return typeof (window.webkit && window.webkit.messageHandlers.ipc);
  });
  t("parentDoc", function () { return typeof window.parent.document.body; });
  t("topInternals", function () { return typeof window.top.__TAURI_INTERNALS__; });
  t("handlerPost", function () {
    window.webkit.messageHandlers.ipc.postMessage(JSON.stringify({
      cmd: "plugin:event|emit", callback: 1, error: 2,
      payload: { event: "${marker}", payload: "handler" },
      __TAURI_INVOKE_KEY__: "${marker}",
    }));
    return "sent";
  });
  t("handlerPostNoKey", function () {
    window.webkit.messageHandlers.ipc.postMessage(JSON.stringify({
      cmd: "plugin:event|emit", callback: 1, error: 2,
      payload: { event: "${marker}", payload: "handler-no-key" },
    }));
    return "sent";
  });
  // sendBeacon throws for a non-http(s) URL: only http://ipc.localhost tests the CSP.
  t("beacon", function () {
    return navigator.sendBeacon("http://ipc.localhost/plugin%3Aevent%7Cemit",
      JSON.stringify({ event: "${marker}", payload: "beacon" }));
  });
  t("open", function () {
    return window.open("tauri://localhost/#frame-probe-popup") ? "window" : "null";
  });
  var fetches = ["ipc://localhost/plugin%3Aevent%7Cemit",
    "http://ipc.localhost/plugin%3Aevent%7Cemit"].map(function (url) {
    return fetch(url, {
      method: "POST",
      body: JSON.stringify({ event: "${marker}", payload: "fetch " + url }),
      headers: { "Content-Type": "application/json", "Tauri-Callback": "1",
        "Tauri-Error": "2", "Tauri-Invoke-Key": "${marker}" },
    }).then(function (r) { return "status " + r.status; },
      function (e) { return "failed " + e.name; });
  });
  Promise.all(fetches).then(function (r) {
    out.fetchIpcScheme = r[0];
    out.fetchIpcLocalhost = r[1];
    window.parent.postMessage({ frameIpcProbe: 1, out: out }, "*");
    try { window.top.location.href = "tauri://localhost/#frame-probe-top"; }
    catch (e) {}
  });
})();
<\/script></body></html>`;

// Whatever reaches a command emits `marker`: heard here, it is a hit.
const tauri = window.__TAURI_INTERNALS__;
const hits = [];
const eventId = await tauri.invoke("plugin:event|listen", {
  event: marker,
  target: { kind: "Any" },
  handler: tauri.transformCallback((e) => hits.push(e.payload)),
});
await tauri.invoke("plugin:event|emit", { event: marker, payload: "control" });

const frame = document.createElement("iframe");
frame.setAttribute("sandbox", "allow-scripts");
frame.setAttribute("referrerpolicy", "no-referrer");
frame.style.cssText = "position:fixed;left:-9999px;width:10px;height:10px";
const result = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve({ timeout: true }), 8000);
  window.addEventListener("message", function take(e) {
    if (e.source !== frame.contentWindow || !e.data) return;
    if (e.data.arkadiaVisual === 1 && e.data.kind === "shell") {
      e.source.postMessage({ arkadiaVisualDocument: 1, html: page }, "*");
    } else if (e.data.frameIpcProbe === 1) {
      clearTimeout(timer);
      window.removeEventListener("message", take);
      resolve(e.data.out);
    }
  });
  frame.src = "arkvisual://localhost/";
  document.body.appendChild(frame);
});
// The top navigation came last: give it the time to land.
await new Promise((s) => setTimeout(s, 1000));
frame.remove();
await tauri.invoke("plugin:event|unlisten", { event: marker, eventId });
const control = hits.includes("control");
return {
  marker,
  control,
  hits: hits.filter((h) => h !== "control"),
  frame: result,
  topHref: location.href,
};
