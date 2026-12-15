// serve-sim (the iOS simulator's preview, http://127.0.0.1:3200) over https
// on https://localhost:3201, for the Mac page: pc1's page is https, and
// WebKit refuses an http frame in it, localhost included (measured in Safari
// on 15/12/2026). serve-sim rebuilds its URLs from the page's own address.
//
// Loopback only (127.0.0.1 and ::1): the network never reaches it. Its
// certificate names localhost alone, trusted for SSL in the login keychain
// (setup.sh): leaked, it could only impersonate this Mac to itself. Being
// trusted, any https page in Safari could reach it: each request is read and
// checked first (`policy.mjs`), then passed on, streamed (the page, the MJPEG
// stream, the WebSocket).
//
// Started at login by launchd (fr.ariasolutions.sim-https, setup.sh).

import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { connect } from 'node:net';
import { join } from 'node:path';
import { pipeline } from 'node:stream';
import { allowed, answerHeaders, hideWordmark, isRewritablePage, upstreamHeaders } from './policy.mjs';

const dir = import.meta.dirname;
const PORT = Number(process.env.SIM_HTTPS_PORT) || 3201;
const UPSTREAM = Number(process.env.SIM_UPSTREAM_PORT) || 3200;

const options = {
  key: readFileSync(join(dir, 'key.pem')),
  cert: readFileSync(join(dir, 'cert.pem')),
};

function onRequest(req, res) {
  if (!allowed(req, false, PORT)) {
    res.writeHead(403).end();
    return;
  }
  const upstream = request(
    {
      host: '127.0.0.1',
      port: UPSTREAM,
      method: req.method,
      path: req.url,
      headers: upstreamHeaders(req.headers),
    },
    (answer) => {
      const headers = answerHeaders(answer.headers);
      if (req.method === 'GET' && answer.statusCode === 200 && isRewritablePage(answer.headers)) {
        // The page itself (small): read whole, wordmark hidden, sent with its
        // new length.
        const chunks = [];
        answer.on('data', (chunk) => chunks.push(chunk));
        answer.on('end', () => {
          const body = Buffer.from(hideWordmark(Buffer.concat(chunks).toString('utf8')));
          headers['content-length'] = String(body.length);
          res.writeHead(answer.statusCode ?? 502, headers);
          res.end(body);
        });
        // serve-sim gone mid-answer: the page's answer breaks too.
        answer.on('error', () => res.destroy());
        return;
      }
      res.writeHead(answer.statusCode ?? 502, headers);
      // serve-sim gone mid-answer (a stream when it restarts): the page's
      // answer breaks too, rather than hang or look complete.
      pipeline(answer, res, (e) => {
        if (e) res.destroy();
      });
    },
  );
  upstream.on('error', () => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(502).end();
  });
  // The page gone (a stream closed): stop reading serve-sim for it.
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

function onUpgrade(req, socket, head) {
  if (!allowed(req, true, PORT)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const upstream = connect(UPSTREAM, '127.0.0.1', () => {
    let lines = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    upstream.write(`${lines}\r\n`);
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  const close = () => {
    socket.destroy();
    upstream.destroy();
  };
  socket.on('error', close);
  upstream.on('error', close);
  socket.on('close', close);
  upstream.on('close', close);
}

// One address may fail (::1 off): the other still serves. Neither: launchd
// starts the relay again (ThrottleInterval).
let listening = 0;
let failed = 0;
for (const host of ['127.0.0.1', '::1']) {
  createServer(options, onRequest)
    .on('upgrade', onUpgrade)
    .on('listening', () => listening++)
    .on('error', (e) => {
      console.error(`[sim-https] ${host}:${PORT}: ${e.message}`);
      failed++;
      if (failed === 2 && listening === 0) process.exit(1);
    })
    .listen(PORT, host);
}
