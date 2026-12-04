// The metering proxy (issue #7; SECURITY.md §9.10 as amended by D-104 and D-113; spike S02).
// Claude Code sessions set ANTHROPIC_BASE_URL to this server and send `x-sbrain-session: <session token>`
// (ANTHROPIC_CUSTOM_HEADERS). Auth (the owner's subscription token) passes through unchanged.
//
// Per request: endpoint allowlist → halt sentinel (403) → session → halt flag (403) → session budget (402) →
// plan-window shedding (402) → forward, relaying bytes as they arrive → read usage from a decompressed copy → settle
// the ledger and record the plan-window headers. No content is logged or stored.
//
// Google route (D-118, Writer on Gemini): `POST /google/v1beta/models/<gemini model>:generateContent`, no query
// string. Same session, halt and budget checks (no plan shedding: the plan windows are Anthropic's). The proxy
// injects the API key (`x-goog-api-key`); nothing the client sends reaches Google except the body. The response is
// non-streaming JSON: it is buffered, `usageMetadata` is settled into the ledger (provider `google`), then relayed.

import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { PassThrough, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { Logger } from '../core/log.js';
import { sentinelPresent } from '../halt/sentinel.js';
import { watchSentinel } from '../halt/watch.js';
import {
  googleWeightedTokens, parsePlanHeaders, readGoogleUsage, shedReason, SseUsageParser, weightedTokens,
  type AnthropicUsage, type GoogleUsage, type PlanWindow, type ShedPolicy,
} from './usage.js';

export interface Scope {
  sessionId: string;
  priority: 'owner' | 'event';
  budgetTokens: number;
}

export type Settlement = {
  sessionId: string;
  model: string | null;
  tokens: number;
  incomplete: boolean;
  status: number;
} & ({ provider: 'anthropic'; usage: AnthropicUsage } | { provider: 'google'; usage: GoogleUsage });

export interface GoogleRouteOptions {
  /** The Gemini API key (credential `gemini-api-key`). Only this process holds it. */
  apiKey: string;
  upstream?: URL; // default https://generativelanguage.googleapis.com
  timeoutMs?: number; // default 120 s
}

export interface MeterStore {
  resolve(sessionKey: string): Promise<Scope | null>;
  spent(sessionId: string): Promise<number>;
  halted(): Promise<boolean>;
  planWindows(): Promise<PlanWindow[]>;
  settle(s: Settlement): Promise<void>;
  observePlan(windows: readonly PlanWindow[]): Promise<void>;
}

export interface ProxyOptions {
  store: MeterStore;
  upstream?: URL; // default https://api.anthropic.com
  shed?: ShedPolicy;
  log?: Logger;
  maxBodyBytes?: number;
  /**
   * Halt sentinel (src/halt/sentinel.ts). When it appears, every in-flight upstream call is aborted at once, so a
   * long thinking stream stops within 1 s instead of running to its end (SECURITY.md §9.8 step 3). New requests
   * are refused by `store.halted()` (403), which also reads the sentinel.
   */
  haltSentinel?: string;
  /** Enables the Google route; without it the route answers 404. */
  google?: GoogleRouteOptions;
}

const ENDPOINT_RE = /^\/v1\/messages(\/count_tokens)?(\?beta=true)?$/;
const GOOGLE_RE = /^\/google\/v1beta\/models\/(gemini-[a-z0-9][a-z0-9.-]{0,62}):generateContent$/;
const SESSION_HEADER = 'x-sbrain-session';
/** Never forwarded upstream: hop-by-hop, framing (regenerated) and our own. */
const DROP_REQ = new Set(['host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'content-length', SESSION_HEADER]);
const DROP_RES = new Set(['connection', 'keep-alive', 'transfer-encoding', 'trailer', 'upgrade']);

function apiError(res: ServerResponse, status: number, type: string, message: string): void {
  const body = JSON.stringify({ type: 'error', error: { type, message: `sbrain: ${message}` } });
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }).end(body);
}

function decoder(encoding: string | undefined): Transform {
  if (encoding === 'gzip') return createGunzip();
  if (encoding === 'br') return createBrotliDecompress();
  if (encoding === 'deflate') return createInflate();
  return new PassThrough();
}

export function createMeteringProxy(opts: ProxyOptions): Server {
  const upstream = opts.upstream ?? new URL('https://api.anthropic.com');
  const maxBody = opts.maxBodyBytes ?? 32 * 1024 * 1024;
  const log = opts.log;
  /** In-flight forwards: aborting one destroys the upstream request and the client response, then settles. */
  const inFlight = new Set<() => void>();

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      log?.error('proxy_error', { error: err instanceof Error ? err.name : 'unknown' });
      if (!res.headersSent) apiError(res, 502, 'api_error', 'proxy error');
      else res.destroy();
    });
  });
  if (opts.haltSentinel !== undefined) {
    const abortAll = (): void => {
      const n = inFlight.size;
      for (const abort of [...inFlight]) abort();
      if (n > 0) log?.warn('halt: in-flight upstream calls aborted', { count: n });
    };
    const watch = watchSentinel(opts.haltSentinel, abortAll, { whileHalted: abortAll });
    server.on('close', () => watch.stop());
  }
  return server;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '';
    const google = opts.google ? GOOGLE_RE.exec(url) : null;
    if (req.method !== 'POST' || (!ENDPOINT_RE.test(url) && !google)) {
      log?.warn('endpoint_refused', { method: req.method ?? '', path: url.split('?')[0]?.slice(0, 80) ?? '' });
      req.resume();
      return apiError(res, 404, 'not_found_error', 'endpoint not allowed');
    }
    const scope = await admit(req, res, google === null);
    if (!scope) return;
    const body = await readBody(req, maxBody);
    if (body === null) return apiError(res, 413, 'request_too_large', 'body too large');
    if (google && opts.google) return forwardGoogle(res, scope, google[1] ?? '', body, opts.google);
    await forward(req, res, scope, body);
  }

  /** Session → halt → budget → (Anthropic only) plan shedding. Answers the refusal itself and returns null. */
  async function admit(req: IncomingMessage, res: ServerResponse, planShed: boolean): Promise<Scope | null> {
    const refuse = (status: number, type: string, message: string): null => {
      req.resume();
      apiError(res, status, type, message);
      return null;
    };
    // The sentinel first, before any DB read: with the DB stopped a session lookup would hang, and a halted proxy must
    // refuse at once (S-halt drill, D-217). The flag is read after the session, by store.halted().
    if (opts.haltSentinel !== undefined && sentinelPresent(opts.haltSentinel)) return refuse(403, 'permission_error', 'halted');
    const key = req.headers[SESSION_HEADER];
    const scope = typeof key === 'string' ? await opts.store.resolve(key) : null;
    if (!scope) return refuse(401, 'authentication_error', 'unknown session');
    // 403, not 503: Claude Code retries 5xx and overloaded errors with backoff (8 requests in 90 s, never giving up,
    // in the 2026-11-30 probe), so a 503 would keep every step started during a halt alive until its timeout.
    // A 403 ends the run at once (D-148).
    if (await opts.store.halted()) return refuse(403, 'permission_error', 'halted');
    if ((await opts.store.spent(scope.sessionId)) >= scope.budgetTokens) {
      log?.info('budget_exhausted', { session: scope.sessionId });
      return refuse(402, 'sbrain_budget_exceeded', 'session budget exhausted');
    }
    if (planShed) {
      const shed = shedReason(scope.priority, await opts.store.planWindows(), opts.shed);
      if (shed !== null) {
        log?.info('plan_shed', { session: scope.sessionId, reason: shed });
        return refuse(402, 'sbrain_plan_shed', shed);
      }
    }
    return scope;
  }

  /** Google route: key injected here, response buffered, usage settled before the client sees the answer. */
  async function forwardGoogle(res: ServerResponse, scope: Scope, model: string, body: Buffer, g: GoogleRouteOptions): Promise<void> {
    const up = g.upstream ?? new URL('https://generativelanguage.googleapis.com');
    const basePath = up.pathname.replace(/\/$/, '');
    const send = up.protocol === 'https:' ? httpsRequest : httpRequest;
    let haltedMidway = false;
    const result = await new Promise<{ status: number; body: Buffer } | null>((resolve) => {
      const r = send({ protocol: up.protocol, hostname: up.hostname, port: up.port || undefined, method: 'POST',
        path: `${basePath}/v1beta/models/${model}:generateContent`, timeout: g.timeoutMs ?? 120_000,
        headers: { host: up.host, 'content-type': 'application/json', 'content-length': String(body.length),
          'accept-encoding': 'identity', 'x-goog-api-key': g.apiKey } }, (ur) => {
        const chunks: Buffer[] = [];
        ur.on('data', (c: Buffer) => chunks.push(c));
        ur.on('end', () => resolve({ status: ur.statusCode ?? 502, body: Buffer.concat(chunks) }));
        ur.on('error', () => resolve(null));
      });
      r.on('timeout', () => r.destroy());
      r.on('error', () => resolve(null));
      const abort = (): void => { // halt: drop the call now
        haltedMidway = true;
        r.destroy();
        resolve(null);
      };
      inFlight.add(abort);
      res.on('close', () => {
        inFlight.delete(abort);
        if (!res.writableFinished) r.destroy();
      });
      r.end(body);
    });
    if (result === null) {
      await settleQuietly({ sessionId: scope.sessionId, provider: 'google', model, tokens: 0, usage: readGoogleUsage({}), incomplete: true,
        status: haltedMidway ? 403 : 502 });
      if (res.headersSent || res.destroyed) return;
      return haltedMidway ? apiError(res, 403, 'permission_error', 'halted') : apiError(res, 502, 'api_error', 'upstream unreachable');
    }
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(result.body.toString('utf8')) as Record<string, unknown>;
    } catch {
      // settled as incomplete below
    }
    const usage = readGoogleUsage(parsed['usageMetadata']);
    await settleQuietly({ sessionId: scope.sessionId, provider: 'google',
      model: typeof parsed['modelVersion'] === 'string' ? parsed['modelVersion'] : model, tokens: googleWeightedTokens(usage), usage,
      incomplete: parsed['usageMetadata'] === undefined && result.status === 200, status: result.status });
    if (!res.destroyed) res.writeHead(result.status, { 'content-type': 'application/json', 'content-length': result.body.length }).end(result.body);
  }

  async function settleQuietly(s: Settlement): Promise<void> {
    try {
      await opts.store.settle(s);
    } catch {
      log?.error('settle_failed', { session: s.sessionId });
    }
  }

  function forward(req: IncomingMessage, res: ServerResponse, scope: Scope, body: Buffer): Promise<void> {
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !DROP_REQ.has(k)) headers[k] = v;
    headers['host'] = upstream.host;
    headers['content-length'] = String(body.length);
    const basePath = upstream.pathname.replace(/\/$/, '');
    const send = upstream.protocol === 'https:' ? httpsRequest : httpRequest;

    return new Promise<void>((resolve) => {
      const parser = new SseUsageParser();
      let settling: Promise<void> | null = null;
      let status = 0;
      // Settles exactly once. The client's response ends only after the ledger row is written, so the session's
      // next request always sees its up-to-date spend (no overdraw beyond the request in flight).
      const settle = (incomplete: boolean): Promise<void> => {
        settling ??= (async () => {
          const usage = parser.usage;
          try {
            await opts.store.settle({ sessionId: scope.sessionId, provider: 'anthropic', model: parser.model,
              tokens: weightedTokens(usage), usage, incomplete: incomplete || !parser.sawMessageDelta, status });
          } catch {
            log?.error('settle_failed', { session: scope.sessionId });
          }
          resolve();
        })();
        return settling;
      };

      const up = send({ protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || undefined,
        method: 'POST', path: basePath + (req.url ?? ''), headers }, (ur) => {
        status = ur.statusCode ?? 502;
        const plan = parsePlanHeaders(ur.headers as IncomingHttpHeaders);
        if (plan.length > 0) opts.store.observePlan(plan).catch(() => log?.error('plan_observe_failed', {}));
        const outHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(ur.headers)) if (v !== undefined && !DROP_RES.has(k)) outHeaders[k] = v;
        res.writeHead(status, outHeaders);
        res.flushHeaders();

        const copy = decoder(typeof ur.headers['content-encoding'] === 'string' ? ur.headers['content-encoding'] : undefined);
        copy.setEncoding('utf8');
        copy.on('data', (t: string) => parser.feed(t));
        copy.on('error', () => void settle(true).then(() => res.end())); // unreadable encoding: settle flagged
        copy.on('end', () => void settle(false).then(() => res.end()));
        ur.on('data', (c: Buffer) => {
          res.write(c); // relay as it arrives (pings included), or Claude Code's idle watchdog aborts
          copy.write(c);
        });
        ur.on('end', () => copy.end());
        ur.on('error', () => {
          res.destroy();
          void settle(true);
        });
      });
      const abort = (): void => {
        up.destroy();
        if (!res.headersSent) apiError(res, 403, 'permission_error', 'halted');
        else res.destroy();
        void settle(true);
      };
      inFlight.add(abort);
      res.on('close', () => inFlight.delete(abort));
      up.on('error', () => {
        if (!res.headersSent) apiError(res, 502, 'api_error', 'upstream unreachable');
        else if (!res.writableEnded) res.destroy();
        void settle(true);
      });
      // Client went away mid-stream: stop the upstream call and settle what we saw.
      res.on('close', () => {
        if (!res.writableFinished) {
          up.destroy();
          void settle(true);
        }
      });
      up.end(body);
    });
  }
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) over = true;
      else chunks.push(c);
    });
    req.on('end', () => resolve(over ? null : Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
