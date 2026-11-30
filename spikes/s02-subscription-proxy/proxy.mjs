// S02 recording proxy (issue #1). Two listeners, both logging to out/requests.jsonl:
//   • :8790  reverse proxy for ANTHROPIC_BASE_URL → https://api.anthropic.com. Logs method, path, header names
//            (values only for a safe allowlist; Authorization is reduced to its scheme and token prefix), response
//            status, every rate-limit header, and the usage fields of the SSE stream (message_start / message_delta).
//   • :8791  HTTP CONNECT proxy, set as HTTPS_PROXY, so any *direct* connection the CLI makes (bypassing the base
//            URL) shows up as a host:port line. It tunnels without decrypting.
// No request or response bodies are stored: the spike measures shapes and signals, not content.

import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { PassThrough } from 'node:stream';
import { appendFileSync, mkdirSync } from 'node:fs';

const OUT = new URL('./out/', import.meta.url);
mkdirSync(OUT, { recursive: true });
const LOG = new URL('requests.jsonl', OUT);
const UPSTREAM = 'api.anthropic.com';
const SAFE_REQ = new Set(['anthropic-beta', 'anthropic-version', 'user-agent', 'x-app', 'content-type', 'x-sbrain-session',
  'anthropic-dangerous-direct-browser-access', 'x-stainless-retry-count', 'x-stainless-timeout']);
const log = (o) => appendFileSync(LOG, `${JSON.stringify({ t: new Date().toISOString(), ...o })}\n`);

function reqHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h)) {
    if (k === 'authorization') out[k] = String(v).replace(/^(Bearer )(.{0,14}).*$/, '$1$2…');
    else if (k === 'x-api-key') out[k] = `${String(v).slice(0, 10)}…`;
    else out[k] = SAFE_REQ.has(k) ? v : '<present>';
  }
  return out;
}

const reverse = createServer((req, res) => {
  const started = Date.now();
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    let model = null, stream = null, maxTokens = null;
    try { const j = JSON.parse(body.toString('utf8')); model = j.model ?? null; stream = j.stream ?? null; maxTokens = j.max_tokens ?? null; } catch {}
    // Strip our own session header before forwarding (the real proxy will do the same).
    const headers = { ...req.headers, host: UPSTREAM };
    delete headers['x-sbrain-session'];
    delete headers['content-length'];
    headers['content-length'] = String(body.length);
    const path = req.url.replace(/^\/s\/[A-Za-z0-9_-]+/, ''); // optional /s/<session> base-URL prefix
    const up = httpsRequest({ host: UPSTREAM, port: 443, method: req.method, path, headers }, (ur) => {
      const rl = Object.fromEntries(Object.entries(ur.headers).filter(([k]) => /ratelimit|retry-after|request-id|anthropic-organization/i.test(k)));
      res.writeHead(ur.statusCode ?? 502, ur.headers);
      const usage = [];
      let buf = '';
      // Forward the raw bytes unchanged; parse a decompressed copy.
      const enc = String(ur.headers['content-encoding'] ?? '');
      const copy = enc === 'gzip' ? createGunzip() : enc === 'br' ? createBrotliDecompress() : enc === 'deflate' ? createInflate() : new PassThrough();
      ur.on('data', (c) => { res.write(c); copy.write(c); });
      ur.on('end', () => copy.end());
      copy.on('error', () => {});
      copy.on('data', (c) => {
        buf += c.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          try {
            const ev = JSON.parse(line.slice(5));
            if (ev.type === 'message_start') usage.push({ ev: 'message_start', model: ev.message?.model, usage: ev.message?.usage });
            else if (ev.type === 'message_delta') usage.push({ ev: 'message_delta', usage: ev.usage, stop: ev.delta?.stop_reason });
            else if (ev.type === 'error') usage.push({ ev: 'error', error: ev.error?.type });
          } catch {}
        }
      });
      copy.on('end', () => {
        res.end();
        let nonStream = null;
        if (!usage.length) { try { const j = JSON.parse(buf); nonStream = { usage: j.usage, error: j.error?.type, msg: j.error?.message?.slice(0, 160) }; } catch {} }
        log({ kind: 'reverse', method: req.method, url: req.url, forwarded_path: path, req_headers: reqHeaders(req.headers),
          model, stream, max_tokens: maxTokens, status: ur.statusCode, ratelimit: rl, usage, non_stream: nonStream, ms: Date.now() - started });
      });
    });
    up.on('error', (e) => { log({ kind: 'reverse_error', url: req.url, error: String(e) }); res.writeHead(502).end(); });
    up.end(body);
  });
});
reverse.listen(8790, '127.0.0.1');

const tunnel = createServer((req, res) => {
  // Plain-HTTP proxying (absolute-URI requests): log and refuse.
  log({ kind: 'plain_proxy', method: req.method, url: req.url });
  res.writeHead(403).end();
});
tunnel.on('connect', (req, socket, head) => {
  const [host, port] = String(req.url).split(':');
  log({ kind: 'direct', target: req.url });
  const up = connect(Number(port) || 443, host, () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});
tunnel.listen(8791, '127.0.0.1');
void httpRequest; // (kept for parity with S01's host)
console.error('s02 proxy: reverse :8790, CONNECT :8791');
