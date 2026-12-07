// The metering proxy (issue #7; ACTIONS.md §9.10 as amended by D-104 and D-113; spike S02).
// Claude Code sessions set ANTHROPIC_BASE_URL to this server and send `x-sbrain-session: <session token>`
// (ANTHROPIC_CUSTOM_HEADERS). Auth (the owner's subscription token) passes through unchanged.
//
// Per request (any method and path, D-316): halt sentinel (403) → session → halt flag (403) → a plan window Anthropic
// reports as refusing on the session's lane (402 sbrain_plan_shed; no reserve of sbrain's below that, D-316) → forward
// to Anthropic, relaying bytes as they arrive → read usage from a decompressed copy → settle the ledger and record the
// plan-window headers. No content is logged or stored.
//
// Lanes (ROADMAP §16 step 4, plan L8, L11; D-290). `sessions.lane` (set when the session is opened, from the pick)
// says which lane's windows admit the call. The credential the call carries (sha256 of its bearer token or
// `x-api-key`, matched against the configured lanes) says which lane and account actually served it: the ledger row
// and the plan headers are filed there, and a mismatch with the session's lane is logged (information, not a
// control). A credential that is no configured lane is filed by fallback, and its plan headers are dropped (D-292). A
// call on the Console key (`claude-api`) is settled in micro-dollars (prices.ts), information only: no spend cap
// (D-316). The upstream is api.anthropic.com: an
// override that is neither an Anthropic host nor a loopback test mock is logged and ignored (D-243: a Claude credential
// only ever reaches Anthropic).
//
// Google route (D-118, Writer on Gemini): any method and path under `/google/` (e.g. `/google/v1beta/models/<model>:
// generateContent` or `:streamGenerateContent?alt=sse`), forwarded to generativelanguage.googleapis.com with the path
// and query (minus any `key`). Same session and halt checks (the plan windows are Anthropic's). The proxy injects the
// API key (`x-goog-api-key`); nothing the client sends reaches Google except the method, path, query, content type and
// body. The reply is relayed as it arrives; its `usageMetadata` (a JSON object, a JSON array of chunks, or SSE `data:`
// lines: the last one counts) is settled into the ledger (provider `google`, priced in micro-dollars, information only)
// before the client's response ends.

import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { PassThrough, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { claudeLaneAccount, credentialFingerprint, isClaudeLane, type ClaudeLane, type Lane } from '../core/lanes.js';
import type { Logger } from '../core/log.js';
import { sentinelPresent } from '../halt/sentinel.js';
import { watchSentinel } from '../halt/watch.js';
import { claudeUsdMicros, geminiUsdMicros, type ApiLane, type LaneSpend } from './prices.js';
import {
  googleWeightedTokens, parsePlanHeaders, readGoogleUsage, shedReason, SseUsageParser, weightedTokens, windowFamily,
  type AnthropicUsage, type GoogleUsage, type PlanWindow,
} from './usage.js';

export interface Scope {
  sessionId: string;
  priority: 'owner' | 'event';
  /** `sessions.lane`: the lane picked when the session was opened; null before the pool or when nothing picked. */
  lane: Lane | null;
}

/** Where a call is filed: a lane and its account label. */
export interface LaneAccount {
  lane: Lane;
  account: string;
}

/**
 * A Claude call's filing, and whether its plan headers may update that lane's `plan_windows`: only when the credential
 * is the lane's own (a fingerprint hit), or when no lane is configured (tests, the eval scratch proxy). Another
 * account's headers (an owner settings override) would otherwise overwrite a configured plan's windows (D-292).
 */
interface Filing extends LaneAccount {
  planHeaders: boolean;
}

export type Settlement = {
  sessionId: string;
  model: string | null;
  tokens: number;
  incomplete: boolean;
  status: number;
  /** The lane and account that served the call (its credential's, D-290). */
  lane: Lane;
  account: string;
  /** What the call cost in micro-dollars on an API lane (prices.ts); null on the plans. */
  usdMicros: number | null;
} & ({ provider: 'anthropic'; usage: AnthropicUsage } | { provider: 'google'; usage: GoogleUsage });

export interface GoogleRouteOptions {
  /** The Gemini API key (credential `gemini-api-key`). Only this process holds it. */
  apiKey: string;
  upstream?: URL; // default https://generativelanguage.googleapis.com
  timeoutMs?: number; // default 120 s
}

export interface MeterStore {
  resolve(sessionKey: string): Promise<Scope | null>;
  halted(): Promise<boolean>;
  /** The lane's live windows (not yet reset). */
  planWindows(at: LaneAccount): Promise<PlanWindow[]>;
  settle(s: Settlement): Promise<void>;
  observePlan(at: LaneAccount, windows: readonly PlanWindow[]): Promise<void>;
  /** An API lane's spend this UTC day and month (display only: headroom.ts). */
  spentUsd(lane: ApiLane): Promise<LaneSpend>;
}

/** The configured Claude lanes, for attribution (core/lanes.ts `laneFingerprints`, `defaultPlanLane`). */
export interface ProxyLanes {
  /** sha256 hex of a credential → its lane and account. */
  fingerprints?: ReadonlyMap<string, { lane: ClaudeLane; account: string }>;
  /** Where a call whose credential and session name no lane is filed; default plan A. */
  default?: { lane: ClaudeLane; account: string };
}

export interface ProxyOptions {
  store: MeterStore;
  /** Default https://api.anthropic.com; only an Anthropic host or a loopback test mock is accepted (`anthropicUpstream`). */
  upstream?: URL;
  log?: Logger;
  maxBodyBytes?: number;
  /**
   * Halt sentinel (src/halt/sentinel.ts). When it appears, every in-flight upstream call is aborted at once, so a
   * long thinking stream stops within 1 s instead of running to its end (ACTIONS.md §9.8 step 3). New requests
   * are refused by `store.halted()` (403), which also reads the sentinel.
   */
  haltSentinel?: string;
  /** Enables the Google route; without it the route answers 404. */
  google?: GoogleRouteOptions;
  lanes?: ProxyLanes;
}

const ANTHROPIC = new URL('https://api.anthropic.com');
const PLAN_A = { lane: 'claude-a', account: 'a' } as const;
const GEMINI = { lane: 'gemini-api', account: 'default' } as const;

/**
 * The upstream a proxy forwards Claude calls to: the override when it is an https Anthropic host, or a loopback
 * address (the tests' mock upstreams, never configured in production: serve and `sbrain llmproxy` pass none), else
 * api.anthropic.com with an error logged. Every Claude credential this proxy sees goes there (D-243).
 */
export function anthropicUpstream(override: URL | undefined, log?: Logger): URL {
  if (override === undefined) return ANTHROPIC;
  const h = override.hostname;
  const anthropic = override.protocol === 'https:' && (h === 'anthropic.com' || h.endsWith('.anthropic.com'));
  const loopback = h === 'localhost' || h === '[::1]' || /^127(\.\d{1,3}){3}$/.test(h);
  if (anthropic || ((override.protocol === 'http:' || override.protocol === 'https:') && loopback)) return override;
  log?.error('upstream_refused', { host: h.slice(0, 80), using: ANTHROPIC.host });
  return ANTHROPIC;
}

/** The credential a Claude call carries: `x-api-key` (the Console key) first, else the bearer token (a plan). */
function credentialOf(h: IncomingHttpHeaders): { secret: string; api: boolean } | null {
  const key = h['x-api-key'];
  if (typeof key === 'string' && key !== '') return { secret: key, api: true };
  const m = typeof h.authorization === 'string' ? /^Bearer\s+(\S+)\s*$/i.exec(h.authorization) : null;
  return m?.[1] ? { secret: m[1], api: false } : null;
}

/** The request's model, for model-scoped windows and the price of a call; null when the body does not say. */
function bodyModel(body: Buffer): string | null {
  try {
    const m = (JSON.parse(body.toString('utf8')) as Record<string, unknown>)['model'];
    return typeof m === 'string' ? m : null;
  } catch {
    return null;
  }
}

const GOOGLE_PREFIX = '/google/';
/** The model a Google path names (`.../models/<model>:<method>`), null when it names none. */
const GOOGLE_MODEL_RE = /\/models\/([^/:?]{1,128})/;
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
  const log = opts.log;
  const upstream = anthropicUpstream(opts.upstream, log);
  const maxBody = opts.maxBodyBytes ?? 32 * 1024 * 1024;
  const fingerprints = opts.lanes?.fingerprints ?? new Map<string, { lane: ClaudeLane; account: string }>();
  const defaultLane: LaneAccount = opts.lanes?.default ?? PLAN_A;
  /** Sessions and models already logged once (lane mismatch, unknown credential, unpriced model); bounded. */
  const noted = new Set<string>();
  const noteOnce = (key: string, f: () => void): void => {
    if (noted.has(key)) return;
    if (noted.size >= 10_000) noted.clear();
    noted.add(key);
    f();
  };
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
    const google = url.startsWith(GOOGLE_PREFIX);
    if (google && !opts.google) {
      req.resume();
      return apiError(res, 404, 'not_found_error', 'no Gemini key configured');
    }
    const scope = await admit(req, res);
    if (!scope) return;
    const body = await readBody(req, maxBody);
    if (body === null) return apiError(res, 413, 'request_too_large', 'body too large');
    if (google && opts.google) return forwardGoogle(req, res, scope, url.slice(GOOGLE_PREFIX.length - 1), body, opts.google);
    const filing = attribute(req.headers, scope);
    const model = await planShed(res, scope, filing, body);
    if (model === false) return;
    await forward(req, res, scope, body, filing, model);
  }

  /**
   * The lane and account that serve a Claude call: its credential's, by fingerprint; for a credential that is no
   * configured lane, the Console lane when it is an `x-api-key`, else the session's plan lane, else the default plan.
   * Such a call's ledger row is filed there, but its plan headers are dropped (they are another account's).
   */
  function attribute(headers: IncomingHttpHeaders, scope: Scope): Filing {
    const cred = credentialOf(headers);
    const hit = cred ? fingerprints.get(credentialFingerprint(cred.secret)) : undefined;
    if (hit) {
      if (scope.lane !== null && scope.lane !== hit.lane) {
        noteOnce(`mismatch:${scope.sessionId}`, () => log?.warn('lane_mismatch', { session: scope.sessionId, session_lane: scope.lane, credential_lane: hit.lane }));
      }
      return { lane: hit.lane, account: hit.account, planHeaders: true };
    }
    const planHeaders = fingerprints.size === 0;
    if (!planHeaders) {
      noteOnce(`unknown:${scope.sessionId}`, () => log?.warn('credential_not_a_lane', { session: scope.sessionId, api_key: cred?.api ?? false }));
    }
    if (cred?.api) return { lane: 'claude-api', account: claudeLaneAccount('claude-api'), planHeaders };
    // a bearer token is a plan's, never billed in dollars, whatever lane the session names
    if (isClaudeLane(scope.lane) && scope.lane !== 'claude-api') return { lane: scope.lane, account: claudeLaneAccount(scope.lane), planHeaders };
    return { ...defaultLane, planHeaders };
  }

  /**
   * A window Anthropic reports as refusing on the session's own lane (its credential's lane when the session names
   * none): refuses with 402 and returns false, or returns the request's model when a model-scoped window needed it
   * (else null). No reserve below the vendor's limit (D-316).
   */
  async function planShed(res: ServerResponse, scope: Scope, filing: LaneAccount, body: Buffer): Promise<string | null | false> {
    const at = isClaudeLane(scope.lane) ? { lane: scope.lane, account: claudeLaneAccount(scope.lane) } : { lane: filing.lane, account: filing.account };
    const windows = await opts.store.planWindows(at);
    const model = windows.some((w) => windowFamily(w.window) !== null) || filing.lane === 'claude-api' ? bodyModel(body) : null;
    const shed = shedReason(windows, model);
    if (shed === null) return model;
    log?.info('plan_shed', { session: scope.sessionId, lane: at.lane, reason: shed });
    apiError(res, 402, 'sbrain_plan_shed', shed);
    return false;
  }

  /** Session → halt. Answers the refusal itself and returns null. The refused-window check follows, once the body is read. */
  async function admit(req: IncomingMessage, res: ServerResponse): Promise<Scope | null> {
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
    return scope;
  }

  /**
   * Google route: key injected here, the reply relayed as it arrives, usage settled before the client's response ends.
   * `path` starts with `/` (the part after `/google`).
   */
  function forwardGoogle(req: IncomingMessage, res: ServerResponse, scope: Scope, path: string, body: Buffer,
    g: GoogleRouteOptions): Promise<void> {
    const up = g.upstream ?? new URL('https://generativelanguage.googleapis.com');
    const basePath = up.pathname.replace(/\/$/, '');
    const send = up.protocol === 'https:' ? httpsRequest : httpRequest;
    const target = new URL(path, 'http://x');
    target.searchParams.delete('key'); // the key is ours to inject
    const model = GOOGLE_MODEL_RE.exec(target.pathname)?.[1] ?? null;
    const headers: Record<string, string> = { host: up.host, 'accept-encoding': 'identity', 'x-goog-api-key': g.apiKey };
    if (typeof req.headers['content-type'] === 'string') headers['content-type'] = req.headers['content-type'];
    if (body.length > 0 || (req.method !== 'GET' && req.method !== 'HEAD')) headers['content-length'] = String(body.length);
    return new Promise<void>((resolve) => {
      const chunks: string[] = [];
      let bytes = 0;
      let status = 0;
      let settling: Promise<void> | null = null;
      const settle = (incomplete: boolean, haltedMidway = false): Promise<void> => {
        settling ??= (async () => {
          const usageRaw = incomplete ? undefined : lastGoogleUsage(chunks.join(''));
          const usage = readGoogleUsage(usageRaw?.usage);
          const served = usageRaw?.model ?? model;
          const cost = geminiUsdMicros(served, usage);
          if (usageRaw && !cost.known) noteOnce(`price:${served ?? ''}`, () => log?.warn('model_not_priced', { model: served ?? '' }));
          await settleQuietly({ sessionId: scope.sessionId, provider: 'google', model: served, tokens: googleWeightedTokens(usage), usage,
            incomplete: incomplete || (usageRaw === undefined && status === 200), status: haltedMidway ? 403 : status || 502, ...GEMINI,
            usdMicros: incomplete ? 0 : cost.micros });
          resolve();
        })();
        return settling;
      };
      const r = send({ protocol: up.protocol, hostname: up.hostname, port: up.port || undefined, method: req.method ?? 'POST',
        path: `${basePath}${target.pathname}${target.search}`, timeout: g.timeoutMs ?? 120_000, headers }, (ur) => {
        status = ur.statusCode ?? 502;
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(ur.headers)) if (v !== undefined && !DROP_RES.has(k)) out[k] = v;
        res.writeHead(status, out);
        res.flushHeaders();
        ur.setEncoding('utf8');
        ur.on('data', (t: string) => {
          res.write(t);
          bytes += t.length;
          if (bytes <= maxBody) chunks.push(t);
        });
        ur.on('end', () => void settle(false).then(() => res.end()));
        ur.on('error', () => {
          res.destroy();
          void settle(true);
        });
      });
      r.on('timeout', () => r.destroy());
      r.on('error', () => {
        if (!res.headersSent) apiError(res, 502, 'api_error', 'upstream unreachable');
        else if (!res.writableEnded) res.destroy();
        void settle(true);
      });
      const abort = (): void => { // halt: drop the call now
        r.destroy();
        if (!res.headersSent) apiError(res, 403, 'permission_error', 'halted');
        else res.destroy();
        void settle(true, true);
      };
      inFlight.add(abort);
      res.on('close', () => {
        inFlight.delete(abort);
        if (!res.writableFinished) {
          r.destroy();
          void settle(true);
        }
      });
      r.end(body);
    });
  }

  async function settleQuietly(s: Settlement): Promise<void> {
    try {
      await opts.store.settle(s);
    } catch {
      log?.error('settle_failed', { session: s.sessionId });
    }
  }

  function forward(req: IncomingMessage, res: ServerResponse, scope: Scope, body: Buffer, filing: Filing,
    requestModel: string | null): Promise<void> {
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !DROP_REQ.has(k)) headers[k] = v;
    headers['host'] = upstream.host;
    if (body.length > 0 || (req.method !== 'GET' && req.method !== 'HEAD')) headers['content-length'] = String(body.length);
    const basePath = upstream.pathname.replace(/\/$/, '');
    const send = upstream.protocol === 'https:' ? httpsRequest : httpRequest;

    return new Promise<void>((resolve) => {
      const parser = new SseUsageParser();
      /** A non-streaming reply (`application/json`): its decoded body, read once it has ended (bounded). */
      let json: string[] | null = null;
      let jsonBytes = 0;
      let settling: Promise<void> | null = null;
      let status = 0;
      // Settles exactly once. The client's response ends only after the ledger row is written, so the session's
      // next request always sees its up-to-date spend (no overdraw beyond the request in flight).
      const settle = (incomplete: boolean): Promise<void> => {
        settling ??= (async () => {
          if (json !== null && !incomplete) parser.feedMessage(json.join(''));
          const usage = parser.usage;
          let usdMicros: number | null = null;
          if (filing.lane === 'claude-api') {
            const model = parser.model ?? requestModel;
            const cost = claudeUsdMicros(model, usage);
            usdMicros = cost.micros;
            if (!cost.known) noteOnce(`price:${model ?? ''}`, () => log?.warn('model_not_priced', { model: model ?? '' }));
          }
          try {
            await opts.store.settle({ sessionId: scope.sessionId, provider: 'anthropic', model: parser.model,
              tokens: weightedTokens(usage), usage, incomplete: incomplete || !parser.sawMessageDelta, status,
              lane: filing.lane, account: filing.account, usdMicros });
          } catch {
            log?.error('settle_failed', { session: scope.sessionId });
          }
          resolve();
        })();
        return settling;
      };

      const up = send({ protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || undefined,
        method: req.method ?? 'POST', path: basePath + (req.url ?? ''), headers }, (ur) => {
        status = ur.statusCode ?? 502;
        const plan = parsePlanHeaders(ur.headers as IncomingHttpHeaders);
        if (plan.length > 0 && filing.planHeaders) {
          opts.store.observePlan({ lane: filing.lane, account: filing.account }, plan).catch(() => log?.error('plan_observe_failed', {}));
        }
        const outHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(ur.headers)) if (v !== undefined && !DROP_RES.has(k)) outHeaders[k] = v;
        res.writeHead(status, outHeaders);
        res.flushHeaders();

        const copy = decoder(typeof ur.headers['content-encoding'] === 'string' ? ur.headers['content-encoding'] : undefined);
        copy.setEncoding('utf8');
        const ctype = typeof ur.headers['content-type'] === 'string' ? ur.headers['content-type'] : '';
        if (/^application\/json\b/i.test(ctype)) json = [];
        copy.on('data', (t: string) => {
          if (json === null) return parser.feed(t);
          jsonBytes += t.length;
          if (jsonBytes <= maxBody) json.push(t);
          else json.length = 0; // too large to read: settled with what it says (nothing), flagged incomplete
        });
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

/**
 * The usage of a Google reply: its `usageMetadata` and `modelVersion`, from a JSON object, a JSON array of stream chunks
 * or SSE `data:` lines (the last chunk carrying usage counts: Gemini's counts are cumulative). Undefined when none.
 */
function lastGoogleUsage(text: string): { usage: unknown; model: string | null } | undefined {
  const objs: unknown[] = [];
  try {
    const v = JSON.parse(text) as unknown;
    if (Array.isArray(v)) objs.push(...(v as unknown[]));
    else objs.push(v);
  } catch {
    for (const line of text.split('\n')) {
      const m = /^data:\s*(.+?)\s*$/.exec(line);
      if (!m?.[1]) continue;
      try {
        objs.push(JSON.parse(m[1]));
      } catch {
        // not JSON: skipped
      }
    }
  }
  let out: { usage: unknown; model: string | null } | undefined;
  for (const o of objs) {
    if (o === null || typeof o !== 'object') continue;
    const rec = o as Record<string, unknown>;
    if (rec['usageMetadata'] !== undefined) {
      out = { usage: rec['usageMetadata'], model: typeof rec['modelVersion'] === 'string' ? rec['modelVersion'] : (out?.model ?? null) };
    }
  }
  return out;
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
