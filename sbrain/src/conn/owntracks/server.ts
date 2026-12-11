// The OwnTracks listener (D-385): an HTTP endpoint in `sbrain serve` the owner's phone posts its location messages to,
// over the tailnet (the VPS has no public endpoint). `SBRAIN_OWNTRACKS_LISTEN=<host>:<port>` turns it on (unset: off);
// the password is the credential `owntracks`.
//
//   POST /owntracks   HTTP Basic: any user name, the credential's password (authenticating the owner is one of the four
//                     things AGENTS.md keeps; nothing else: no rate limit, no allowlist, no size cap). The user and
//                     device come from `?u=&d=`, else `X-Limit-U` / `X-Limit-D`, else the message's `topic`
//                     (`owntracks/<user>/<device>`), else the Basic user name. The body is one OwnTracks message (or an
//                     array of them); a body that is not JSON is stored as `{"_type":"unparsed","text":…}`.
//   200 []            once every message is committed (OwnTracks reads the answer as a JSON array of messages for it).
//   401               no or a wrong password.
//   503               halted (the halt sentinel, read on every request without the DB), no active owntracks source for
//                     the post, or the store failed: the phone keeps its queue and posts again.
//
// The listener binds in the background and retries every 5 s while the address is not there (the tailnet address
// appears when tailscaled is up, maybe after serve started); serve never waits for it.

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { sentinelPresent } from '../../halt/sentinel.js';
import { OwnTracksNoSourceError, storeOwnTracks, type OwnTracksPost, type OwnTracksStoreResult } from './ingest.js';

export const OWNTRACKS_PATH = '/owntracks';
/** The credential holding the password the phone sends (`/etc/sbrain/creds/owntracks`). */
export const OWNTRACKS_CREDENTIAL = 'owntracks';
const RETRY_MS = 5_000;

/** `SBRAIN_OWNTRACKS_LISTEN`: `<host>:<port>` (`[<ipv6>]:<port>`); unset or empty: off. Throws on anything else. */
export function owntracksListenFromEnv(env: NodeJS.ProcessEnv): { host: string; port: number } | null {
  const v = env['SBRAIN_OWNTRACKS_LISTEN']?.trim() ?? '';
  if (v === '') return null;
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([^:\s[\]]+)):(\d{1,5})$/.exec(v);
  const port = Number(m?.[3]);
  if (!m || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('SBRAIN_OWNTRACKS_LISTEN must be <host>:<port>, e.g. <tailnet ip>:8795');
  }
  return { host: m[1] ?? m[2] ?? '', port };
}

/** True when the request's Basic credentials carry this password (compared in constant time). */
export function basicAuthOk(header: string | undefined, password: string): boolean {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? '');
  if (!m || password === '') return false;
  const decoded = Buffer.from(m[1] ?? '', 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i < 0) return false;
  const h = (s: string): Buffer => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(decoded.slice(i + 1)), h(password));
}

function basicUser(header: string | undefined): string | null {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? '');
  if (!m) return null;
  const decoded = Buffer.from(m[1] ?? '', 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  return i > 0 ? decoded.slice(0, i) : null;
}

/** The messages of a body: an object is one, an array its objects; anything else (or no JSON) one `unparsed`. */
export function messagesOf(body: string): Record<string, unknown>[] {
  if (body.trim() === '') return [];
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return [{ _type: 'unparsed', text: body.toWellFormed() }];
  }
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (isObj(json)) return [json];
  if (Array.isArray(json) && json.every(isObj)) return json;
  return [{ _type: 'unparsed', text: body.toWellFormed() }];
}

const header = (req: IncomingMessage, name: string): string | null => {
  const v = req.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  return s !== undefined && s.trim() !== '' ? s.trim() : null;
};

/** The user and device a post names (see the header). */
export function whoPosted(req: IncomingMessage, url: URL, messages: readonly Record<string, unknown>[]): { user: string | null; device: string | null } {
  const topic = messages.map((m) => (typeof m['topic'] === 'string' ? /^owntracks\/([^/]+)\/([^/]+)/.exec(m['topic']) : null))
    .find((t) => t !== null) ?? null;
  const user = url.searchParams.get('u') || header(req, 'x-limit-u') || topic?.[1] || basicUser(req.headers.authorization);
  const device = url.searchParams.get('d') || header(req, 'x-limit-d') || topic?.[2] || null;
  return { user: user ?? null, device };
}

export interface OwnTracksHandlerOptions {
  password: string;
  haltSentinel: string;
  /** Stores one post durably (storeOwnTracks on the pool; tests give their own). */
  store: (post: OwnTracksPost) => Promise<OwnTracksStoreResult>;
  log: Logger;
  now?: () => Date;
}

function reply(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...extra });
  res.end(text);
}

export function owntracksHandler(o: OwnTracksHandlerOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const now = o.now ?? (() => new Date());
  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://owntracks.invalid');
    if (url.pathname !== OWNTRACKS_PATH) return reply(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return reply(res, 405, { error: 'POST only' }, { allow: 'POST' });
    if (!basicAuthOk(req.headers.authorization, o.password)) {
      req.resume();
      return reply(res, 401, { error: 'authentication required' }, { 'www-authenticate': 'Basic realm="sbrain"' });
    }
    if (sentinelPresent(o.haltSentinel)) {
      req.resume();
      return reply(res, 503, { error: 'halted' }, { 'retry-after': '60' });
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('error', () => undefined);
    req.on('end', () => {
      const messages = messagesOf(Buffer.concat(chunks).toString('utf8'));
      if (messages.length === 0) return reply(res, 200, []);
      // A halt that came while the body was read: nothing is stored, the phone posts it again.
      if (sentinelPresent(o.haltSentinel)) return reply(res, 503, { error: 'halted' }, { 'retry-after': '60' });
      const { user, device } = whoPosted(req, url, messages);
      Promise.resolve().then(() => o.store({ user, device, messages, receivedAt: now() })).then((r) => {
        reply(res, 200, []);
        if (r.stored > 0) o.log.info('owntracks post stored', { source: r.source, stored: r.stored, duplicates: r.duplicates });
      }, (err: unknown) => {
        const noSource = err instanceof OwnTracksNoSourceError;
        o.log[noSource ? 'warn' : 'error']('owntracks post not stored', { error: err instanceof Error ? err.message.slice(0, 200) : 'Error' });
        reply(res, 503, { error: noSource ? (err as Error).message : 'not stored' }, { 'retry-after': '60' });
      });
    });
  };
}

export interface OwnTracksListener {
  /** Resolves with the bound port once listening (the first bind that succeeds). */
  listening: Promise<number>;
  /** The bound address, null until then. */
  address(): AddressInfo | null;
  stop(): Promise<void>;
}

/** Starts the listener on `host:port` (port 0: an ephemeral one), binding in the background until it succeeds. */
export function startOwnTracks(o: { host: string; port: number; password: string; haltSentinel: string; log: Logger;
  sql?: Sql; store?: OwnTracksHandlerOptions['store']; now?: () => Date; retryMs?: number }): OwnTracksListener {
  const sql = o.sql;
  const store = o.store ?? (sql ? (post: OwnTracksPost) => storeOwnTracks(sql, post) : null);
  if (store === null) throw new Error('startOwnTracks: no sql and no store');
  const server: Server = createServer(owntracksHandler({ password: o.password, haltSentinel: o.haltSentinel, store, log: o.log,
    ...(o.now ? { now: o.now } : {}) }));
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let lastError: string | null = null;
  let resolve!: (port: number) => void;
  const listening = new Promise<number>((r) => { resolve = r; });
  const attempt = (): void => {
    if (stopped) return;
    const onError = (err: NodeJS.ErrnoException): void => {
      if (stopped) return;
      if (err.code !== lastError) o.log.warn('owntracks listener cannot bind yet; retrying every 5 s', { host: o.host, port: o.port, error: err.code ?? err.name });
      lastError = err.code ?? err.name;
      timer = setTimeout(attempt, o.retryMs ?? RETRY_MS);
      timer.unref();
    };
    server.once('error', onError);
    server.listen(o.port, o.host, () => {
      server.off('error', onError);
      const a = server.address() as AddressInfo;
      o.log.info('owntracks listening', { url: `http://${a.family === 'IPv6' ? `[${a.address}]` : a.address}:${a.port}${OWNTRACKS_PATH}` });
      resolve(a.port);
    });
  };
  attempt();
  return {
    listening,
    address: () => (server.listening ? server.address() as AddressInfo : null),
    stop: () => new Promise<void>((done) => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (!server.listening) return done();
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}
