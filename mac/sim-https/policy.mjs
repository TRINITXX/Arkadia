// Which requests the https relay lets through to serve-sim (proxy.mjs).
//
// Its certificate is trusted on the Mac, so any https page open in Safari
// could reach https://localhost:3201 (Safari has no Private Network Access):
// watch the simulator's screen over the WebSocket, tap it, call serve-sim's
// API (host actions are open to loopback clients, and every client of the
// relay is loopback to serve-sim). Only serve-sim's own page may talk to it.
// Another site may only load that page (the Mac page frames it), on one
// device at most (`?device=<UDID>`), never call anything, and only the Mac
// page may frame it (`frame-ancestors`: a site framing it unseen would turn
// the user's clicks into taps). Browsers say
// where a request comes from (`Sec-Fetch-Site`, `Origin`; Safari since 16.4,
// the Mac runs macOS 27); a client that says nothing is no browser page
// (curl, a script on the Mac), and could reach serve-sim on its own port.

/** The only page that may frame serve-sim's: pc1's Mac page. */
export const FRAME_ANCESTORS = "frame-ancestors 'self' https://pc1.tailc880c9.ts.net";

/** serve-sim's page another site may load: the bare page, or the page on
 *  one simulator (`?device=` and its UDID, 8-4-4-4-12 hexadecimal digits),
 *  nothing more in the address. */
const FRAMED_PAGE =
  /^\/(?:\?device=[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})?$/;

/** Hop-by-hop headers: they describe one connection, never passed on. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Hides serve-sim's « serve-sim » wordmark (a link to its repository, two
 *  copies) so the device-name pill fits between the side buttons on a narrow
 *  panel: `visibility`, not `display`, keeps the layout. The page sends no
 *  Content-Security-Policy, so an inline style applies. The same CSS lives in
 *  `src-tauri/src/artifact_view.rs` (`HIDE_WORDMARK`, the native window of
 *  pc1): keep them alike. */
export const WORDMARK_STYLE =
  '<style>a[href="https://github.com/EvanBacon/serve-sim"] { visibility: hidden !important; }</style>';

/** `html` with the wordmark hidden: the style goes before the first
 *  `</head>`; a page without one is left as it is. */
export function hideWordmark(html) {
  const at = html.search(/<\/head>/i);
  return at === -1 ? html : html.slice(0, at) + WORDMARK_STYLE + html.slice(at);
}

/** Whether an answer is serve-sim's page, readable as it is: HTML, in UTF-8,
 *  not compressed. */
export function isRewritablePage(headers) {
  const type = String(headers['content-type'] ?? '');
  if (!/^text\/html\b/i.test(type) || /charset\s*=\s*(?!"?utf-?8)/i.test(type)) return false;
  const encoding = headers['content-encoding'];
  return encoding === undefined || encoding === 'identity';
}

/** The request as the relay sends it to serve-sim: end to end, and asking for
 *  no compression, so the page can be rewritten on its way back. */
export function upstreamHeaders(headers) {
  return { ...endToEnd(headers), 'accept-encoding': 'identity' };
}

/** `headers` (Node's, lower-case) without the hop-by-hop ones. */
export function endToEnd(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(name) && value !== undefined) out[name] = value;
  }
  return out;
}

/** serve-sim's answer as the relay sends it: framed by the Mac page only. */
export function answerHeaders(headers) {
  const out = endToEnd(headers);
  const csp = out['content-security-policy'];
  out['content-security-policy'] =
    csp === undefined ? FRAME_ANCESTORS : [csp, FRAME_ANCESTORS].flat();
  return out;
}

/** serve-sim's page through the relay, under each name of the loopback. */
export function selfOrigins(port) {
  return new Set([
    `https://localhost:${port}`,
    `https://127.0.0.1:${port}`,
    `https://[::1]:${port}`,
  ]);
}

/**
 * Whether the relay passes a request on. `headers` are Node's (lower-case
 * names); `upgrade` is a WebSocket handshake.
 */
export function allowed({ method, url, headers }, upgrade, port) {
  const origin = headers.origin;
  const self = selfOrigins(port);
  // A WebSocket handshake always carries its page's origin.
  if (upgrade) return origin === undefined || self.has(origin);
  const site = headers['sec-fetch-site'];
  if (site === 'same-origin' || site === 'none') return true;
  if (site !== undefined) {
    // Another site (or another name of the loopback): loading serve-sim's
    // page, bare or on one device, nothing else, no other query.
    return headers['sec-fetch-mode'] === 'navigate' && method === 'GET' && FRAMED_PAGE.test(url);
  }
  // No Fetch Metadata: no browser page, or one that names its origin.
  return origin === undefined || self.has(origin);
}
