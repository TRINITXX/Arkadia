// node --test mac/sim-https/policy.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  allowed,
  answerHeaders,
  FRAME_ANCESTORS,
  hideWordmark,
  isRewritablePage,
  upstreamHeaders,
  WORDMARK_STYLE,
} from './policy.mjs';

const PORT = 3201;
const req = (headers, url = '/', method = 'GET') => ({ method, url, headers });

test("serve-sim's own page talks to it", () => {
  const same = { 'sec-fetch-site': 'same-origin', origin: 'https://localhost:3201' };
  assert.ok(allowed(req(same, '/api/event-log?device=x', 'POST'), false, PORT));
  assert.ok(allowed(req({ origin: 'https://localhost:3201' }, '/helper/x/ws'), true, PORT));
});

test('the Mac page frames serve-sim, and its probe gets an answer, refused', () => {
  const frame = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };
  assert.ok(allowed(req(frame, '/'), false, PORT));
  const probe = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', origin: 'https://pc1.tailc880c9.ts.net' };
  assert.ok(!allowed(req(probe, '/'), false, PORT));
});

test('another site calls nothing', () => {
  const evil = 'https://evil.example';
  // The WebSocket: the screen live, and taps.
  assert.ok(!allowed(req({ origin: evil }, '/helper/x/ws'), true, PORT));
  // A POST that needs no preflight.
  assert.ok(!allowed(req({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', origin: evil }, '/grid/api/shutdown', 'POST'), false, PORT));
  // A frame or a tab opened on anything but the page itself.
  const nav = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' };
  assert.ok(!allowed(req(nav, '/grid/api/shutdown'), false, PORT));
  assert.ok(!allowed(req(nav, '/', 'POST'), false, PORT));
  // An older browser: no Sec-Fetch, only Origin.
  assert.ok(!allowed(req({ origin: evil }, '/api/diagnostics', 'POST'), false, PORT));
});

test('a client that is no page (curl, a script on the Mac) passes', () => {
  assert.ok(allowed(req({}, '/api/diagnostics'), false, PORT));
  assert.ok(allowed(req({}, '/helper/x/ws'), true, PORT));
});

test("another site gets serve-sim's page at most, on one device by its UDID", () => {
  const nav = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' };
  const duo = '79BD3AD2-9911-4935-B7F0-61DCD4D1C1DF';
  assert.ok(allowed(req(nav, `/?device=${duo}`), false, PORT));
  assert.ok(allowed(req(nav, `/?device=${duo.toLowerCase()}`), false, PORT));
  for (const url of [
    '/?device=x',
    '/?device=',
    `/?device=${duo}&exec=1`,
    `/?device=${duo}#x`,
    `/?device=${duo}%0A`,
    `/?device=${duo}0`,
    `/?device=${duo.slice(1)}`,
    `/?device=${duo.replace(/-/g, '')}`,
    `/?device=${duo.replace('7', 'G')}`,
    `/?x=1&device=${duo}`,
    `/?Device=${duo}`,
    `//?device=${duo}`,
    `/grid?device=${duo}`,
    `/api?device=${duo}`,
  ]) {
    assert.ok(!allowed(req(nav, url), false, PORT), url);
  }
  assert.ok(!allowed(req(nav, `/?device=${duo}`, 'POST'), false, PORT));
  // A probe or a call on that page stays refused.
  const call = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' };
  assert.ok(!allowed(req(call, `/?device=${duo}`), false, PORT));
  assert.ok(!allowed(req(nav, '/', 'HEAD'), false, PORT));
  const sameSite = { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', origin: 'https://localhost:8443' };
  assert.ok(!allowed(req(sameSite, '/api/diagnostics'), false, PORT));
  assert.ok(!allowed(req({ origin: 'null' }, '/helper/x/ws'), true, PORT));
});

test('a page typed in the address bar, and the loopback under each name', () => {
  assert.ok(allowed(req({ 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' }, '/grid'), false, PORT));
  assert.ok(allowed(req({ origin: 'https://127.0.0.1:3201' }, '/helper/x/ws'), true, PORT));
  assert.ok(allowed(req({ origin: 'https://[::1]:3201' }, '/helper/x/ws'), true, PORT));
});

test('only the Mac page may frame the answer, and connection headers stay behind', () => {
  const out = answerHeaders({ 'content-type': 'text/html', connection: 'close', 'keep-alive': 'timeout=5' });
  assert.equal(out['content-security-policy'], FRAME_ANCESTORS);
  assert.equal(out['content-type'], 'text/html');
  assert.equal(out.connection, undefined);
  assert.equal(out['keep-alive'], undefined);
  const kept = answerHeaders({ 'content-security-policy': "default-src 'self'" });
  assert.deepEqual(kept['content-security-policy'], ["default-src 'self'", FRAME_ANCESTORS]);
});

test('the wordmark is hidden by a style before </head>, once', () => {
  const page = '<html><head><title>x</title></head><body><a href="https://github.com/EvanBacon/serve-sim">serve-sim</a></body></html>';
  const out = hideWordmark(page);
  assert.equal(out, page.replace('</head>', `${WORDMARK_STYLE}</head>`));
  assert.match(WORDMARK_STYLE, /visibility: hidden !important/);
  assert.equal(hideWordmark('<HTML><HEAD></HEAD></HTML>'), `<HTML><HEAD>${WORDMARK_STYLE}</HEAD></HTML>`);
  // No head: left as it is.
  assert.equal(hideWordmark('{"a":1}'), '{"a":1}');
});

test('only an uncompressed UTF-8 page is rewritten', () => {
  assert.ok(isRewritablePage({ 'content-type': 'text/html; charset=utf-8' }));
  assert.ok(isRewritablePage({ 'content-type': 'text/html' }));
  assert.ok(isRewritablePage({ 'content-type': 'text/html', 'content-encoding': 'identity' }));
  assert.ok(!isRewritablePage({ 'content-type': 'text/html', 'content-encoding': 'gzip' }));
  assert.ok(!isRewritablePage({ 'content-type': 'text/html; charset=iso-8859-1' }));
  assert.ok(!isRewritablePage({ 'content-type': 'multipart/x-mixed-replace; boundary=x' }));
  assert.ok(!isRewritablePage({ 'content-type': 'application/javascript' }));
  assert.ok(!isRewritablePage({}));
});

test('serve-sim is asked for no compression', () => {
  const out = upstreamHeaders({ 'accept-encoding': 'gzip, br', connection: 'keep-alive', host: 'localhost:3201' });
  assert.deepEqual(out, { 'accept-encoding': 'identity', host: 'localhost:3201' });
});
