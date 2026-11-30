// The metering proxy (issue #7; SECURITY.md §9.10 as amended by D-104 and D-113; spike S02).
// Claude Code sessions set ANTHROPIC_BASE_URL to this server and send `x-sbrain-session: <session token>`
// (ANTHROPIC_CUSTOM_HEADERS). Auth (the owner's subscription token) passes through unchanged.
//
// Per request: endpoint allowlist → session → halt (503) → session budget (402) → plan-window shedding (402) →
// forward, relaying bytes as they arrive → read usage from a decompressed copy → settle the ledger and record the
// plan-window headers. No content is logged or stored.

import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { PassThrough, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { Logger } from '../core/log.js';
import { watchSentinel } from '../halt/watch.js';
import { parsePlanHeaders, shedReason, SseUsageParser, weightedTokens, type AnthropicUsage, type PlanWindow, type ShedPolicy } from './usage.js';

export interface Scope {
  sessionId: string;
  priority: 'owner' | 'event';
  budgetTokens: number;
}

export interface Settlement {
  sessionId: string;
  provider: 'anthropic';
  model: string | null;
  tokens: number;
  usage: AnthropicUsage;
  incomplete: boolean;
  status: number;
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
   * are refused by `store.halted()` (503), which also reads the sentinel.
   */
  haltSentinel?: string;
}

const ENDPOINT_RE = /^\/v1\/messages(\/count_tokens)?(\?beta=true)?$/;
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
    if (req.method !== 'POST' || !ENDPOINT_RE.test(url)) {
      log?.warn('endpoint_refused', { method: req.method ?? '', path: url.split('?')[0]?.slice(0, 80) ?? '' });
      req.resume();
      return apiError(res, 404, 'not_found_error', 'endpoint not allowed');
    }
    const key = req.headers[SESSION_HEADER];
    const scope = typeof key === 'string' ? await opts.store.resolve(key) : null;
    if (!scope) {
      req.resume();
      return apiError(res, 401, 'authentication_error', 'unknown session');
    }
    if (await opts.store.halted()) {
      req.resume();
      return apiError(res, 503, 'overloaded_error', 'halted');
    }
    if ((await opts.store.spent(scope.sessionId)) >= scope.budgetTokens) {
      req.resume();
      log?.info('budget_exhausted', { session: scope.sessionId });
      return apiError(res, 402, 'sbrain_budget_exceeded', 'session budget exhausted');
    }
    const shed = shedReason(scope.priority, await opts.store.planWindows(), opts.shed);
    if (shed !== null) {
      req.resume();
      log?.info('plan_shed', { session: scope.sessionId, reason: shed });
      return apiError(res, 402, 'sbrain_plan_shed', shed);
    }

    const body = await readBody(req, maxBody);
    if (body === null) return apiError(res, 413, 'request_too_large', 'body too large');
    await forward(req, res, scope, body);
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
        if (!res.headersSent) apiError(res, 503, 'overloaded_error', 'halted');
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
