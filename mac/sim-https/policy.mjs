// Which requests the https relay lets through to serve-sim (proxy.mjs).
//
// Its certificate is trusted on the Mac, so any https page open in Safari
// could reach https://localhost:3201 (Safari has no Private Network Access):
// watch the simulator's screen over the WebSocket, tap it, call serve-sim's
// API (host actions are open to loopback clients, and every client of the
// relay is loopback to serve-sim). Only serve-sim's own page may talk to it.
// Another site may only load that page (the Mac page frames it), never call
// anything, and only the Mac page may frame it (`frame-ancestors`: a site
// framing it unseen would turn the user's clicks into taps). Browsers say
// where a request comes from (`Sec-Fetch-Site`, `Origin`; Safari since 16.4,
// the Mac runs macOS 27); a client that says nothing is no browser page
// (curl, a script on the Mac), and could reach serve-sim on its own port.

/** The only page that may frame serve-sim's: pc1's Mac page. */
export const FRAME_ANCESTORS = "frame-ancestors 'self' https://pc1.tailc880c9.ts.net";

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
    // bare page, nothing else, not even its page with a query.
    return headers['sec-fetch-mode'] === 'navigate' && method === 'GET' && url === '/';
  }
  // No Fetch Metadata: no browser page, or one that names its origin.
  return origin === undefined || self.has(origin);
}
