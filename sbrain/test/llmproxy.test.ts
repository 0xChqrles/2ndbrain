// Metering proxy tests (issue #7): a mock upstream that answers like the real API (gzip SSE, unified rate-limit
// headers, as recorded in spike S02) and an in-memory store. The Postgres store has its own block below.

import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { validSetting } from '../src/cli/settings.js';
import { credentialFingerprint } from '../src/core/lanes.js';
import type { Logger } from '../src/core/log.js';
import { anthropicUpstream, createMeteringProxy, type LaneAccount, type MeterStore, type Scope, type Settlement } from '../src/llmproxy/proxy.js';
import { claudeUsdMicros, geminiUsdMicros, laneBudgetsProblem, resolveLaneBudgets, spendCapReason, type ApiLane, type LaneSpend } from '../src/llmproxy/prices.js';
import { pgMeterStore } from '../src/llmproxy/store.js';
import { googleWeightedTokens, mergeUsage, parsePlanHeaders, readGoogleUsage, readUsage, parseShedPolicy, shedReason, SseUsageParser, weightedTokens, windowApplies, type PlanWindow } from '../src/llmproxy/usage.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession } from '../src/gate/gateway.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SSE = [
  'event: message_start',
  'data: {"type":"message_start","message":{"model":"claude-haiku-5-5","usage":{"input_tokens":2,"cache_creation_input_tokens":100,"cache_read_input_tokens":1000,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":100},"output_tokens":1}}}',
  '',
  'event: ping',
  'data: {"type":"ping"}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":2,"cache_creation_input_tokens":100,"cache_read_input_tokens":1000,"output_tokens":10,"output_tokens_details":{"thinking_tokens":3}}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
].join('\n');

// Resets far in the future (2100-01-01): planWindows drops a window whose reset has passed.
const PLAN_HEADERS = {
  'anthropic-ratelimit-unified-status': 'allowed',
  'anthropic-ratelimit-unified-representative-claim': 'seven_day',
  'anthropic-ratelimit-unified-reset': '4102444800',
  'anthropic-ratelimit-unified-7d-status': 'allowed',
  'anthropic-ratelimit-unified-7d-utilization': '0.14',
  'anthropic-ratelimit-unified-7d-reset': '4102444800',
};

describe('usage helpers', () => {
  it('parses split SSE chunks and merges cumulative usage by max', () => {
    const p = new SseUsageParser();
    for (let i = 0; i < SSE.length; i += 7) p.feed(SSE.slice(i, i + 7));
    expect(p.model).toBe('claude-haiku-5-5');
    expect(p.sawMessageDelta).toBe(true);
    expect(p.usage).toMatchObject({ input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_1h: 100, thinking_tokens: 3 });
    expect(mergeUsage(readUsage({ output_tokens: 5 }), readUsage({ output_tokens: 3 })).output_tokens).toBe(5);
    expect(readUsage({ input_tokens: -1, output_tokens: 'x' })).toMatchObject({ input_tokens: 0, output_tokens: 0 });
  });

  it('weights cache reads and writes', () => {
    expect(weightedTokens(readUsage({ input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100,
      cache_creation: { ephemeral_1h_input_tokens: 100 } }))).toBe(2 + 10 + 100 + 200);
  });

  it('reads the unified plan headers and sheds by priority', () => {
    const w = parsePlanHeaders(PLAN_HEADERS);
    expect(w).toEqual([
      { window: '7d', status: 'allowed', utilization: 0.14, resetsAt: new Date(4102444800_000), representative: true },
      { window: 'overall', status: 'allowed', utilization: null, resetsAt: new Date(4102444800_000), representative: false },
    ]);
    const at = (u: number): PlanWindow[] => [{ window: '5h', status: 'allowed', utilization: u, resetsAt: null, representative: true }];
    expect(shedReason('event', at(0.94))).toBeNull(); // D-207: no separate 80% limit for event-driven work
    expect(shedReason('event', at(0.95))).toBe('plan_5h_95pct');
    expect(shedReason('event', at(0.79), { event: 0.8, owner: 0.95 })).toBeNull();
    expect(shedReason('event', at(0.8), { event: 0.8, owner: 0.95 })).toBe('plan_5h_80pct');
    expect(shedReason('owner', at(0.9))).toBeNull();
    expect(parseShedPolicy('event=0.8')).toEqual({ event: 0.8, owner: 0.95, mission: 0.9 });
    expect(parseShedPolicy('owner=1,event=0.5')).toEqual({ event: 0.5, owner: 1, mission: 0.9 });
    expect(parseShedPolicy('mission=0.85')).toEqual({ event: 0.95, owner: 0.95, mission: 0.85 });
    expect(parseShedPolicy('event=80%')).toBeNull();
    expect(parseShedPolicy('missions=0.8')).toBeNull();
    expect(parseShedPolicy(undefined)).toEqual({ event: 0.95, owner: 0.95, mission: 0.9 });
    expect(shedReason('owner', [{ window: 'overall', status: 'rejected', utilization: null, resetsAt: null, representative: false }])).toBe('plan_overall_rejected');
  });

  it('reads model-scoped windows (widened names), skips the overage keys, and sheds a model only on its own window', () => {
    const w = parsePlanHeaders({ ...PLAN_HEADERS,
      'anthropic-ratelimit-unified-representative-claim': 'seven_day_fable',
      'anthropic-ratelimit-unified-7d_fable-status': 'rejected', 'anthropic-ratelimit-unified-7d_fable-utilization': '1',
      'anthropic-ratelimit-unified-overage-status': 'rejected', 'anthropic-ratelimit-unified-overage-reset': '4102444800',
      'anthropic-ratelimit-unified-fallback-percentage': '0.5' });
    expect(w.map((x) => [x.window, x.status, x.representative])).toEqual([
      ['7d', 'allowed', false], ['7d_fable', 'rejected', true], ['overall', 'allowed', false]]);
    expect(windowApplies('7d_fable', 'claude-opus-5-5')).toBe(false);
    expect(windowApplies('7d_fable', 'claude-fable-5-2')).toBe(true);
    expect(windowApplies('7d_fable', null)).toBe(true); // model unknown: every window applies
    expect(windowApplies('7d', 'claude-opus-5-5')).toBe(true);
    expect(shedReason('owner', w, undefined, 'claude-opus-5-5')).toBeNull();
    expect(shedReason('owner', w, undefined, 'claude-fable-5-2')).toBe('plan_7d_fable_rejected');
  });
});

describe('API lane prices and caps', () => {
  const u = (o: Record<string, unknown>) => readUsage(o);
  it('prices a call from its usage and the table, unknown models at the dearest rate', () => {
    // Opus 5.5: $4 in, $20 out, $0.20 cache read, cache writes 1.25x (5 min) and 2x (1 h) of input [R:models §1.1]
    expect(claudeUsdMicros('claude-opus-5-5', u({ input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 10_000,
      cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 100 } })))
      .toEqual({ micros: 4000 + 10_000 + 2000 + (100 + 100) * 4 * 1.25 + 100 * 4 * 2, known: true });
    expect(claudeUsdMicros('claude-opus-5-5-20261101', u({ output_tokens: 1 }))).toEqual({ micros: 20, known: true });
    expect(claudeUsdMicros('claude-fable-5-2', u({ input_tokens: 1, output_tokens: 1 }))).toEqual({ micros: 48, known: true });
    expect(claudeUsdMicros('claude-sonnet-5-5', u({ input_tokens: 10, output_tokens: 10 }))).toEqual({ micros: 120, known: true });
    // Haiku 5.5 steps up above a 100K-token prompt (cache reads count in the prompt)
    expect(claudeUsdMicros('claude-haiku-5-5', u({ input_tokens: 1000, output_tokens: 100 }))).toEqual({ micros: 150, known: true });
    expect(claudeUsdMicros('claude-haiku-5-5', u({ input_tokens: 1000, cache_read_input_tokens: 100_000, output_tokens: 100 })))
      .toEqual({ micros: 500 + 5000 + 250, known: true });
    expect(claudeUsdMicros('claude-opus-9', u({ input_tokens: 1, output_tokens: 1 }))).toEqual({ micros: 48, known: false });
    expect(claudeUsdMicros(null, u({}))).toEqual({ micros: 0, known: false });
  });

  it('prices a Gemini call from its usageMetadata, unknown models at Carbon\'s rate', () => {
    const g = (o: Record<string, unknown>) => readGoogleUsage(o);
    // 3.5 Flash-Lite: $0.30 in, $2.50 out, $0.03 cached [R:models §1.3]; thinking billed as output; cached is part of the prompt
    expect(geminiUsdMicros('gemini-3.5-flash-lite', g({ promptTokenCount: 1200, cachedContentTokenCount: 1000, candidatesTokenCount: 30,
      thoughtsTokenCount: 50 }))).toEqual({ micros: Math.ceil(200 * 0.3 + 1000 * 0.03 + 80 * 2.5), known: true });
    expect(geminiUsdMicros('gemini-4-hydrogen-001', g({ promptTokenCount: 10, candidatesTokenCount: 10 }))).toEqual({ micros: 90, known: true });
    expect(geminiUsdMicros('gemini-4-carbon', g({ promptTokenCount: 1, candidatesTokenCount: 1 }))).toEqual({ micros: 24, known: true });
    // 3.5 Flash (not Flash-Lite) is not in the table: Carbon's price, so the cap can only trip early
    expect(geminiUsdMicros('gemini-3.5-flash', g({ promptTokenCount: 1, candidatesTokenCount: 1 }))).toEqual({ micros: 24, known: false });
    expect(geminiUsdMicros('gemini-3.5-flash', g({ promptTokenCount: 10, cachedContentTokenCount: 50 }))).toEqual({ micros: 2, known: false }); // cached capped at prompt
  });

  it('resolves the owner caps over the defaults and refuses at the cap', () => {
    expect(resolveLaneBudgets(null)).toEqual({ 'claude-api': { dayUsd: null, monthUsd: null }, 'gemini-api': { dayUsd: 2, monthUsd: 20 } });
    expect(resolveLaneBudgets({ 'claude-api': { month: 100 } })['claude-api']).toEqual({ dayUsd: 10, monthUsd: 100 }); // day = month / 10
    expect(resolveLaneBudgets({ 'claude-api': { month: 100, day: 30 } })['claude-api']).toEqual({ dayUsd: 30, monthUsd: 100 });
    expect(resolveLaneBudgets({ 'gemini-api': { day: null } })['gemini-api']).toEqual({ dayUsd: null, monthUsd: 20 });
    expect(resolveLaneBudgets({ 'claude-api': { month: -1 } })['claude-api']).toEqual({ dayUsd: null, monthUsd: null }); // malformed: defaults
    expect(laneBudgetsProblem({ 'claude-api': { day: 5, month: null } })).toBeNull();
    expect(laneBudgetsProblem({ 'claude-b': { day: 5 } })).not.toBeNull();
    expect(laneBudgetsProblem({ 'claude-api': { week: 5 } })).not.toBeNull();
    expect(laneBudgetsProblem([1])).not.toBeNull();
    expect(validSetting('lane_budgets', { 'claude-api': { month: 100 }, 'gemini-api': { day: 2, month: 20 } })).toBeNull(); // `sbrain settings set`
    expect(validSetting('lane_budgets', { 'claude-api': { month: '100' } })).toMatch(/^an object like/);
    expect(spendCapReason({ dayUsd: 10, monthUsd: 100 }, { dayMicros: 9_999_999, monthMicros: 50_000_000 })).toBeNull();
    expect(spendCapReason({ dayUsd: 10, monthUsd: 100 }, { dayMicros: 10_000_000, monthMicros: 50_000_000 })).toBe('spend_cap_day_10usd');
    expect(spendCapReason({ dayUsd: null, monthUsd: 100 }, { dayMicros: 1e9, monthMicros: 100_000_000 })).toBe('spend_cap_month_100usd');
  });

  it('accepts only an Anthropic host or a loopback test mock as the upstream', () => {
    const errors: string[] = [];
    const log = { debug() {}, info() {}, warn() {}, error: (m: string) => errors.push(m) } satisfies Logger;
    expect(anthropicUpstream(undefined).href).toBe('https://api.anthropic.com/');
    expect(anthropicUpstream(new URL('https://api.anthropic.com'), log).host).toBe('api.anthropic.com');
    expect(anthropicUpstream(new URL('http://127.0.0.1:9'), log).host).toBe('127.0.0.1:9');
    expect(anthropicUpstream(new URL('http://localhost:9'), log).host).toBe('localhost:9');
    expect(errors).toEqual([]);
    expect(anthropicUpstream(new URL('https://llm.example.com'), log).host).toBe('api.anthropic.com');
    expect(anthropicUpstream(new URL('http://api.anthropic.com'), log).host).toBe('api.anthropic.com'); // plain http refused too
    expect(anthropicUpstream(new URL('https://api.anthropic.com.example.net'), log).host).toBe('api.anthropic.com');
    expect(errors).toEqual(['upstream_refused', 'upstream_refused', 'upstream_refused']);
  });
});

class MemStore implements MeterStore {
  scopes = new Map<string, Scope>();
  ledger: Settlement[] = [];
  /** Plan A's windows (the default lane's), what the single-lane tests read and write. */
  plan: PlanWindow[] = [];
  /** Other lanes' windows, by `<lane>/<account>`. */
  lanes = new Map<string, PlanWindow[]>();
  budgets: unknown = null;
  usd: Partial<Record<ApiLane, LaneSpend>> = {};
  isHalted = false;
  async resolve(k: string) { return this.scopes.get(k) ?? null; }
  async spent(id: string) { return this.ledger.filter((l) => l.sessionId === id).reduce((a, l) => a + l.tokens, 0); }
  async halted() { return this.isHalted; }
  async planWindows(at: LaneAccount) { return at.lane === 'claude-a' ? this.plan : (this.lanes.get(`${at.lane}/${at.account}`) ?? []); }
  async settle(s: Settlement) { this.ledger.push(s); }
  async observePlan(at: LaneAccount, w: readonly PlanWindow[]) {
    if (at.lane === 'claude-a') this.plan = [...w];
    else this.lanes.set(`${at.lane}/${at.account}`, [...w]);
  }
  async laneBudgets() { return this.budgets; }
  async spentUsd(lane: ApiLane) { return this.usd[lane] ?? { dayMicros: 0, monthMicros: 0 }; }
}

interface Seen { path: string; headers: Record<string, unknown>; body: string }

function post(port: number, path: string, headers: Record<string, string>, body = '{"model":"claude-haiku-5-5","stream":true}') {
  return new Promise<{ status: number; body: Buffer; headers: Record<string, unknown> }>((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, method: 'POST', path, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
    });
    r.on('error', reject);
    r.end(body);
  });
}

describe('metering proxy', () => {
  let upstream: Server;
  let proxy: Server;
  let port = 0;
  const seen: Seen[] = [];
  const store = new MemStore();

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({ path: req.url ?? '', headers: { ...req.headers }, body: Buffer.concat(chunks).toString() });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip', ...PLAN_HEADERS });
        res.end(gzipSync(SSE));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const up = upstream.address() as AddressInfo;
    proxy = createMeteringProxy({ store, upstream: new URL(`http://127.0.0.1:${up.port}`) });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    port = (proxy.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => upstream.close(r));
  });
  beforeEach(() => {
    seen.length = 0;
    store.ledger = [];
    store.plan = [];
    store.isHalted = false;
    store.scopes.set('k-event', { sessionId: 's-event', priority: 'event', budgetTokens: 10_000, lane: null });
    store.scopes.set('k-owner', { sessionId: 's-owner', priority: 'owner', budgetTokens: 10_000, lane: null });
  });

  it('passes auth through, strips the session header, relays bytes and settles usage', async () => {
    const r = await post(port, '/v1/messages?beta=true', { authorization: 'Bearer sk-ant-oat01-test', 'x-sbrain-session': 'k-event', 'anthropic-beta': 'x' });
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBe('gzip'); // original bytes, untouched
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers['authorization']).toBe('Bearer sk-ant-oat01-test');
    expect(seen[0]?.headers['x-sbrain-session']).toBeUndefined();
    expect(seen[0]?.path).toBe('/v1/messages?beta=true');
    expect(store.ledger).toEqual([expect.objectContaining({ sessionId: 's-event', model: 'claude-haiku-5-5', tokens: 312, incomplete: false, status: 200,
      lane: 'claude-a', account: 'a', usdMicros: null })]); // no lanes configured: the default plan, no dollars
    expect(store.plan.map((w) => w.window)).toEqual(['7d', 'overall']);
  });

  it('refuses unknown endpoints, unknown sessions, halt, spent budgets and shed priorities without calling upstream', async () => {
    const auth = { authorization: 'Bearer t' };
    expect((await post(port, '/v1/models', { ...auth, 'x-sbrain-session': 'k-event' })).status).toBe(404);
    expect((await post(port, '/v1/messages?beta=true&x=1', { ...auth, 'x-sbrain-session': 'k-event' })).status).toBe(404);
    expect((await post(port, '/v1/messages', auth)).status).toBe(401);
    expect((await post(port, '/v1/messages', { ...auth, 'x-sbrain-session': 'nope' })).status).toBe(401);
    store.isHalted = true;
    expect((await post(port, '/v1/messages', { ...auth, 'x-sbrain-session': 'k-event' })).status).toBe(403); // halted: non-retryable for Claude Code
    store.isHalted = false;
    store.ledger.push({ sessionId: 's-event', provider: 'anthropic', model: null, tokens: 10_000, usage: readUsage({}), incomplete: false, status: 200,
      lane: 'claude-a', account: 'a', usdMicros: null });
    const spent = await post(port, '/v1/messages', { ...auth, 'x-sbrain-session': 'k-event' });
    expect(spent.status).toBe(402);
    expect(JSON.parse(spent.body.toString()).error.type).toBe('sbrain_budget_exceeded');
    store.plan = [{ window: '5h', status: 'allowed', utilization: 0.85, resetsAt: null, representative: true }];
    const shed = await post(port, '/v1/messages', { ...auth, 'x-sbrain-session': 'k-owner' });
    expect(shed.status).toBe(200); // owner-triggered work continues at 85%
    store.scopes.set('k-event2', { sessionId: 's-event2', priority: 'event', budgetTokens: 10_000, lane: null });
    store.plan = [{ window: '5h', status: 'allowed', utilization: 0.96, resetsAt: null, representative: true }];
    const shedEvent = await post(port, '/v1/messages', { ...auth, 'x-sbrain-session': 'k-event2' });
    expect(shedEvent.status).toBe(402);
    expect(JSON.parse(shedEvent.body.toString()).error.type).toBe('sbrain_plan_shed');
    expect(seen).toHaveLength(1); // only the owner request reached upstream
  });
});

// Lanes (D-290): the session's lane admits and sheds, the credential's lane is where the call is filed.
describe('metering proxy: lanes', () => {
  const TA = 'sk-ant-oat01-plan-a';
  const TB = 'sk-ant-oat01-plan-b';
  const KEY = 'sk-ant-api03-console';
  let upstream: Server;
  let proxy: Server;
  let port = 0;
  const seen: Seen[] = [];
  const store = new MemStore();
  const logged: [string, Record<string, unknown>][] = [];
  const log: Logger = { debug() {}, info() {}, warn: (m, f) => logged.push([m, { ...f }]), error: (m, f) => logged.push([m, { ...f }]) };
  const at = (u: number, status = 'allowed', window = '7d'): PlanWindow[] => [{ window, status, utilization: u, resetsAt: null, representative: true }];
  const body = (model: string) => JSON.stringify({ model, stream: true });

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        seen.push({ path: req.url ?? '', headers: { ...req.headers }, body: text });
        if ((JSON.parse(text) as { stream?: boolean }).stream === false) { // a non-streaming reply (Claude Code's fallback)
          res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
          res.end(gzipSync(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
            content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000 } })));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip', ...PLAN_HEADERS });
        res.end(gzipSync(SSE));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const fingerprints = new Map([
      [credentialFingerprint(TA), { lane: 'claude-a' as const, account: 'a' }],
      [credentialFingerprint(TB), { lane: 'claude-b' as const, account: 'b' }],
      [credentialFingerprint(KEY), { lane: 'claude-api' as const, account: 'default' }],
    ]);
    proxy = createMeteringProxy({ store, log, upstream: new URL(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`),
      lanes: { fingerprints, default: { lane: 'claude-a', account: 'a' } } });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    port = (proxy.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => upstream.close(r));
  });
  beforeEach(() => {
    seen.length = 0;
    logged.length = 0;
    store.ledger = [];
    store.plan = [];
    store.lanes.clear();
    store.budgets = null;
    store.usd = {};
    for (const lane of [null, 'claude-a', 'claude-b', 'claude-api'] as const) {
      for (const priority of ['event', 'owner'] as const) {
        store.scopes.set(`k-${priority}-${lane ?? 'none'}`, { sessionId: `s-${priority}-${lane ?? 'none'}`, priority, budgetTokens: 1e9, lane });
      }
    }
  });

  it('files the call and its plan headers under the credential\'s lane, and logs a mismatch with the session\'s once', async () => {
    const r = await post(port, '/v1/messages?beta=true', { authorization: `Bearer ${TB}`, 'x-sbrain-session': 'k-event-none' });
    expect(r.status).toBe(200);
    expect(store.ledger).toEqual([expect.objectContaining({ lane: 'claude-b', account: 'b', usdMicros: null })]);
    expect(store.lanes.get('claude-b/b')?.map((w) => w.window)).toEqual(['7d', 'overall']);
    expect(store.plan).toEqual([]); // plan A's windows untouched
    expect(logged).toEqual([]); // the session named no lane: nothing to compare
    // a session opened on plan A whose child runs on plan B's token: filed where it was served, logged once
    for (let i = 0; i < 2; i++) {
      expect((await post(port, '/v1/messages', { authorization: `Bearer ${TB}`, 'x-sbrain-session': 'k-event-claude-a' })).status).toBe(200);
    }
    expect(store.ledger.slice(1).map((l) => l.lane)).toEqual(['claude-b', 'claude-b']);
    expect(logged).toEqual([['lane_mismatch', { session: 's-event-claude-a', session_lane: 'claude-a', credential_lane: 'claude-b' }]]);
    // a credential that is no configured lane (an owner settings override): filed under the session's lane, logged
    logged.length = 0;
    expect((await post(port, '/v1/messages', { authorization: 'Bearer sk-ant-oat01-other', 'x-sbrain-session': 'k-owner-claude-b' })).status).toBe(200);
    expect(store.ledger.at(-1)).toMatchObject({ lane: 'claude-b', account: 'b' });
    expect(logged).toEqual([['credential_not_a_lane', { session: 's-owner-claude-b', api_key: false }]]);
    // ... but its plan headers are another account's: plan B's windows are left as they were (D-292)
    const planB = [{ window: '7d', status: 'allowed', utilization: 0.5, resetsAt: null, representative: true }];
    store.lanes.set('claude-b/b', planB);
    expect((await post(port, '/v1/messages', { authorization: 'Bearer sk-ant-oat01-other', 'x-sbrain-session': 'k-event-claude-b' })).status).toBe(200);
    expect(store.lanes.get('claude-b/b')).toBe(planB);
    expect(store.plan).toEqual([]);
    // an unknown bearer is a plan's even when the session names the Console lane: never billed in dollars
    expect((await post(port, '/v1/messages', { authorization: 'Bearer sk-ant-oat01-other', 'x-sbrain-session': 'k-owner-claude-api' })).status).toBe(200);
    expect(store.ledger.at(-1)).toMatchObject({ lane: 'claude-a', account: 'a', usdMicros: null });
  });

  it('sheds a session on its own lane\'s windows only', async () => {
    store.plan = at(0.99); // plan A spent
    store.lanes.set('claude-b/b', at(0.3));
    const auth = (t: string) => ({ authorization: `Bearer ${t}` });
    expect((await post(port, '/v1/messages', { ...auth(TB), 'x-sbrain-session': 'k-event-claude-b' })).status).toBe(200);
    const shedA = await post(port, '/v1/messages', { ...auth(TA), 'x-sbrain-session': 'k-event-claude-a' });
    expect(shedA.status).toBe(402);
    expect(JSON.parse(shedA.body.toString()).error).toMatchObject({ type: 'sbrain_plan_shed', message: 'sbrain: plan_7d_99pct' });
    // no session lane: the credential's lane decides (plan B here, plan A's windows do not matter)
    expect((await post(port, '/v1/messages', { ...auth(TB), 'x-sbrain-session': 'k-event-none' })).status).toBe(200);
    expect((await post(port, '/v1/messages', { ...auth(TA), 'x-sbrain-session': 'k-owner-none' })).status).toBe(402);
    store.lanes.set('claude-b/b', at(0.96));
    expect((await post(port, '/v1/messages', { ...auth(TB), 'x-sbrain-session': 'k-event-claude-b' })).status).toBe(402);
    expect(seen).toHaveLength(2);
  });

  it('sheds a model only on its own model-scoped window', async () => {
    store.lanes.set('claude-b/b', [...at(0.3), ...at(1, 'rejected', '7d_fable')]);
    const h = { authorization: `Bearer ${TB}`, 'x-sbrain-session': 'k-owner-claude-b' };
    const fable = await post(port, '/v1/messages', h, body('claude-fable-5-2'));
    expect(fable.status).toBe(402);
    expect(JSON.parse(fable.body.toString()).error.message).toBe('sbrain: plan_7d_fable_rejected');
    expect((await post(port, '/v1/messages', h, body('claude-opus-5-5'))).status).toBe(200);
  });

  it('settles Console-key calls in micro-dollars and refuses them at the owner\'s cap before the upstream call', async () => {
    const h = { 'x-api-key': KEY, 'x-sbrain-session': 'k-owner-claude-api' };
    expect((await post(port, '/v1/messages', h)).status).toBe(200);
    expect(seen[0]?.headers['x-api-key']).toBe(KEY); // passed through to Anthropic untouched
    // the mock's usage on Haiku 5.5: 2 in × 0.10 + 10 out × 0.50 + 1000 cache reads × 0.01 + 100 1-h writes × 0.20
    expect(store.ledger).toEqual([expect.objectContaining({ lane: 'claude-api', account: 'default', usdMicros: 36, model: 'claude-haiku-5-5' })]);
    store.budgets = { 'claude-api': { month: 100 } }; // day = $10
    store.usd = { 'claude-api': { dayMicros: 9_999_999, monthMicros: 9_999_999 } };
    expect((await post(port, '/v1/messages', h)).status).toBe(200);
    store.usd = { 'claude-api': { dayMicros: 10_000_000, monthMicros: 10_000_000 } };
    const capped = await post(port, '/v1/messages', h);
    expect(capped.status).toBe(402);
    expect(JSON.parse(capped.body.toString()).error).toMatchObject({ type: 'sbrain_spend_cap', message: 'sbrain: spend_cap_day_10usd' });
    // an unknown x-api-key is still billed in dollars: filed (and capped) as claude-api
    const other = await post(port, '/v1/messages', { 'x-api-key': 'sk-ant-api03-other', 'x-sbrain-session': 'k-owner-none' });
    expect(other.status).toBe(402);
    // the plans are never capped in dollars
    expect((await post(port, '/v1/messages', { authorization: `Bearer ${TA}`, 'x-sbrain-session': 'k-owner-claude-a' })).status).toBe(200);
    expect(seen).toHaveLength(3);
    expect(store.ledger.map((l) => l.usdMicros)).toEqual([36, 36, null]);
  });

  it('settles a non-streaming JSON reply from its body: tokens, model and dollars', async () => {
    const r = await post(port, '/v1/messages', { 'x-api-key': KEY, 'x-sbrain-session': 'k-owner-claude-api' },
      JSON.stringify({ model: 'claude-opus-5-5', stream: false }));
    expect(r.status).toBe(200);
    expect(JSON.parse(gunzipSync(r.body).toString()).type).toBe('message'); // relayed untouched, still gzipped
    // Opus 5.5: 100 in × 4 + 50 out × 20 + 1000 cache reads × 0.20
    expect(store.ledger).toEqual([expect.objectContaining({ lane: 'claude-api', model: 'claude-opus-5-5', usdMicros: 400 + 1000 + 200,
      tokens: 100 + 50 + 100, incomplete: false })]);
    // the same on a plan: weighted tokens, no dollars
    await post(port, '/v1/messages', { authorization: `Bearer ${TA}`, 'x-sbrain-session': 'k-owner-claude-a' }, JSON.stringify({ model: 'claude-opus-5-5', stream: false }));
    expect(store.ledger.at(-1)).toMatchObject({ lane: 'claude-a', tokens: 250, usdMicros: null, incomplete: false });
  });
});

// Google route (D-118): a mock generateContent upstream; the proxy injects the key and settles usageMetadata.
describe('metering proxy: Google route', () => {
  let upstream: Server;
  let proxy: Server;
  let bare: Server;
  let port = 0;
  let barePort = 0;
  const seen: Seen[] = [];
  const store = new MemStore();
  let reply: { status: number; body: unknown } = { status: 200, body: {} };
  const GEN = {
    candidates: [{ content: { role: 'model', parts: [{ text: '{"text":"hi"}' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1200, cachedContentTokenCount: 1000, candidatesTokenCount: 30, thoughtsTokenCount: 50, totalTokenCount: 1280 },
    modelVersion: 'gemini-3.5-flash',
  };
  const PATH = '/google/v1beta/models/gemini-3.5-flash:generateContent';

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({ path: req.url ?? '', headers: { ...req.headers }, body: Buffer.concat(chunks).toString() });
        res.writeHead(reply.status, { 'content-type': 'application/json', 'x-upstream-secret-header': 'x' }).end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const up = new URL(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`);
    proxy = createMeteringProxy({ store, upstream: up, google: { apiKey: 'AIza-test-key', upstream: up } });
    bare = createMeteringProxy({ store, upstream: up });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => bare.listen(0, '127.0.0.1', r));
    port = (proxy.address() as AddressInfo).port;
    barePort = (bare.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => bare.close(r));
    await new Promise((r) => upstream.close(r));
  });
  beforeEach(() => {
    seen.length = 0;
    store.ledger = [];
    store.isHalted = false;
    store.plan = [{ window: '7d', status: 'allowed', utilization: 0.9, resetsAt: null, representative: true }]; // Anthropic's, irrelevant here
    store.scopes.set('k-event', { sessionId: 's-event', priority: 'event', budgetTokens: 10_000, lane: null });
    store.usd = {};
    reply = { status: 200, body: GEN };
  });

  it('injects the key, forwards only the body, relays the answer and settles provider google', async () => {
    const body = '{"contents":[{"role":"user","parts":[{"text":"x"}]}]}';
    const r = await post(port, PATH, { 'x-sbrain-session': 'k-event', 'x-goog-api-key': 'client-key', authorization: 'Bearer client' }, body);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body.toString())).toEqual(GEN);
    expect(r.headers['x-upstream-secret-header']).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe('/v1beta/models/gemini-3.5-flash:generateContent');
    expect(seen[0]?.headers['x-goog-api-key']).toBe('AIza-test-key');
    expect(seen[0]?.headers['authorization']).toBeUndefined();
    expect(seen[0]?.headers['x-sbrain-session']).toBeUndefined();
    expect(seen[0]?.body).toBe(body);
    // 200 uncached prompt + 0.1 × 1000 cached + 30 output + 50 thinking
    expect(store.ledger).toEqual([expect.objectContaining({ sessionId: 's-event', provider: 'google', model: 'gemini-3.5-flash', tokens: 380,
      incomplete: false, status: 200, usage: { prompt_tokens: 1200, candidates_tokens: 30, thoughts_tokens: 50, cached_tokens: 1000, total_tokens: 1280 },
      lane: 'gemini-api', account: 'default', usdMicros: 200 * 4 + 1000 * 0.2 + 80 * 20 })]); // 3.5 Flash is unpriced: Carbon's rate
  });

  it('refuses query strings, other models and methods, unknown sessions, halt and spent budgets without calling Google', async () => {
    const s = { 'x-sbrain-session': 'k-event' };
    expect((await post(port, `${PATH}?key=abc`, s)).status).toBe(404);
    expect((await post(port, '/google/v1beta/models/gemini-3.5-flash:streamGenerateContent', s)).status).toBe(404);
    expect((await post(port, '/google/v1beta/models/imagen-4:generateContent', s)).status).toBe(404);
    expect((await post(port, '/google/v1beta/files', s)).status).toBe(404);
    expect((await post(port, PATH, {})).status).toBe(401);
    expect((await post(barePort, PATH, s)).status).toBe(404); // no key configured: the route doesn't exist
    store.isHalted = true;
    expect((await post(port, PATH, s)).status).toBe(403);
    store.isHalted = false;
    store.ledger.push({ sessionId: 's-event', provider: 'google', model: null, tokens: 10_000, usage: readGoogleUsage({}), incomplete: false, status: 200,
      lane: 'gemini-api', account: 'default', usdMicros: null });
    const spent = await post(port, PATH, s);
    expect(spent.status).toBe(402);
    expect(JSON.parse(spent.body.toString()).error.type).toBe('sbrain_budget_exceeded');
    // gemini-api's default cap ($2 a day, plan L11) is checked before the call
    store.ledger = [];
    store.usd = { 'gemini-api': { dayMicros: 2_000_000, monthMicros: 2_000_000 } };
    const capped = await post(port, PATH, s);
    expect(capped.status).toBe(402);
    expect(JSON.parse(capped.body.toString()).error.type).toBe('sbrain_spend_cap');
    expect(seen).toHaveLength(0);
  });

  it('is not shed by Anthropic plan windows, and relays upstream errors with their status', async () => {
    store.plan = [{ window: '5h', status: 'rejected', utilization: 1, resetsAt: null, representative: true }];
    reply = { status: 429, body: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota' } } };
    const r = await post(port, PATH, { 'x-sbrain-session': 'k-event' });
    expect(r.status).toBe(429);
    expect(JSON.parse(r.body.toString()).error.status).toBe('RESOURCE_EXHAUSTED');
    expect(store.ledger).toEqual([expect.objectContaining({ provider: 'google', tokens: 0, status: 429, incomplete: false })]);
    expect(googleWeightedTokens(readGoogleUsage({ promptTokenCount: 10, cachedContentTokenCount: 50 }))).toBe(1); // cached capped at prompt
  });
});

describe.skipIf(!TEST_DB_URL)('metering store (live database)', () => {
  let db: FreshDb;
  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('pl:runtime', 'project_lead', 'agent', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => db.drop());

  it('resolves a session token and its lane, accumulates spend and keeps the latest plan window per lane', async () => {
    const s = await openSession(db.sql, { registry: m0Registry(), timeZone: 'UTC' },
      { agentId: 'pl:runtime', domain: 'personal', originChannel: 'telegram', ttlSeconds: 600, budgetTokens: 5000, priority: 'owner' });
    const store = pgMeterStore(db.sql);
    expect(await store.resolve(s.token)).toEqual({ sessionId: s.id, priority: 'owner', budgetTokens: 5000, lane: null });
    await db.sql`UPDATE sessions SET lane = 'claude-b' WHERE id = ${s.id}`; // the gate writes it from the pick (commit 6)
    expect(await store.resolve(s.token)).toMatchObject({ lane: 'claude-b' });
    expect(await store.resolve('x'.repeat(43))).toBeNull();
    const A = { lane: 'claude-a', account: 'a' } as const;
    const B = { lane: 'claude-b', account: 'b' } as const;
    await store.settle({ sessionId: s.id, provider: 'anthropic', model: 'm', tokens: 120, usage: readUsage({ output_tokens: 3 }), incomplete: false, status: 200, ...A, usdMicros: null });
    await store.settle({ sessionId: s.id, provider: 'anthropic', model: 'm', tokens: 30, usage: readUsage({}), incomplete: true, status: 200, ...B, usdMicros: null });
    expect(await store.spent(s.id)).toBe(150);
    expect(await store.halted()).toBe(false);
    await store.observePlan(A, parsePlanHeaders(PLAN_HEADERS));
    await store.observePlan(A, [{ window: '7d', status: 'allowed', utilization: 0.2, resetsAt: new Date(4102444800_000), representative: true }]);
    const w = await store.planWindows(A);
    expect(w.map((x) => x.window)).toEqual(['7d', 'overall']);
    expect(w.find((x) => x.window === '7d')?.utilization).toBeCloseTo(0.2);
    await store.observePlan(B, [{ window: '5h', status: 'allowed', utilization: 0.4, resetsAt: new Date(Date.now() + 3600_000), representative: false },
      { window: '7d', status: 'allowed', utilization: 0.5, resetsAt: new Date(Date.now() - 1000), representative: true }]); // already reset
    await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization)
      VALUES ('codex', 'main', 'openai', '5h', 'rejected', 1)`;
    expect((await store.planWindows(B)).map((x) => [x.window, x.utilization])).toEqual([['5h', expect.closeTo(0.4)]]);
    expect((await store.planWindows(A)).map((x) => x.window)).toEqual(['7d', 'overall']); // another lane's windows never shed plan A
    await store.settle({ sessionId: s.id, provider: 'google', model: 'g', tokens: 5, usage: readGoogleUsage({}), incomplete: false, status: 200,
      lane: 'gemini-api', account: 'default', usdMicros: null });
    // Console-key spend: this UTC day and month only
    await store.settle({ sessionId: s.id, provider: 'anthropic', model: 'claude-opus-5-5', tokens: 9, usage: readUsage({}), incomplete: false, status: 200,
      lane: 'claude-api', account: 'default', usdMicros: 1500 });
    await store.settle({ sessionId: s.id, provider: 'anthropic', model: 'claude-opus-5-5', tokens: 9, usage: readUsage({}), incomplete: false, status: 200,
      lane: 'claude-api', account: 'default', usdMicros: 700 });
    await db.sql`UPDATE ledger SET at = date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 hour'
      WHERE session_id = ${s.id} AND usd_micros = 700`; // last month: not counted
    expect(await store.spentUsd('claude-api')).toEqual({ dayMicros: 1500, monthMicros: 1500 });
    expect(await store.spentUsd('gemini-api')).toEqual({ dayMicros: 0, monthMicros: 0 });
    expect(await db.sql`SELECT provider, lane, account, usd_micros FROM ledger WHERE session_id = ${s.id} AND usd_micros IS NULL ORDER BY id`).toEqual([
      { provider: 'anthropic', lane: 'claude-a', account: 'a', usd_micros: null },
      { provider: 'anthropic', lane: 'claude-b', account: 'b', usd_micros: null },
      { provider: 'google', lane: 'gemini-api', account: 'default', usd_micros: null }]);
    expect(await store.laneBudgets()).toBeNull();
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('lane_budgets', ${db.sql.json({ 'claude-api': { month: 100 } })})`;
    expect(await store.laneBudgets()).toEqual({ 'claude-api': { month: 100 } });
    // Lane names are a closed set (the lane_name domain).
    await expect(db.sql`INSERT INTO plan_windows (lane, account, provider, window_name) VALUES ('claude_a', 'a', 'anthropic', '5h')`)
      .rejects.toMatchObject({ code: '23514' });
  });
});
