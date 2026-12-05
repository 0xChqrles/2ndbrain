// Metering proxy tests (issue #7): a mock upstream that answers like the real API (gzip SSE, unified rate-limit
// headers, as recorded in spike S02) and an in-memory store. The Postgres store has its own block below.

import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMeteringProxy, type MeterStore, type Scope, type Settlement } from '../src/llmproxy/proxy.js';
import { pgMeterStore } from '../src/llmproxy/store.js';
import { googleWeightedTokens, mergeUsage, parsePlanHeaders, readGoogleUsage, readUsage, parseShedPolicy, shedReason, SseUsageParser, weightedTokens, type PlanWindow } from '../src/llmproxy/usage.js';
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

const PLAN_HEADERS = {
  'anthropic-ratelimit-unified-status': 'allowed',
  'anthropic-ratelimit-unified-representative-claim': 'seven_day',
  'anthropic-ratelimit-unified-reset': '1796594400',
  'anthropic-ratelimit-unified-7d-status': 'allowed',
  'anthropic-ratelimit-unified-7d-utilization': '0.14',
  'anthropic-ratelimit-unified-7d-reset': '1796594400',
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
      { window: '7d', status: 'allowed', utilization: 0.14, resetsAt: new Date(1796594400_000), representative: true },
      { window: 'overall', status: 'allowed', utilization: null, resetsAt: new Date(1796594400_000), representative: false },
    ]);
    const at = (u: number): PlanWindow[] => [{ window: '5h', status: 'allowed', utilization: u, resetsAt: null, representative: true }];
    expect(shedReason('event', at(0.94))).toBeNull(); // D-207: no separate 80% limit for event-driven work
    expect(shedReason('event', at(0.95))).toBe('plan_5h_95pct');
    expect(shedReason('event', at(0.79), { event: 0.8, owner: 0.95 })).toBeNull();
    expect(shedReason('event', at(0.8), { event: 0.8, owner: 0.95 })).toBe('plan_5h_80pct');
    expect(shedReason('owner', at(0.9))).toBeNull();
    expect(parseShedPolicy('event=0.8')).toEqual({ event: 0.8, owner: 0.95 });
    expect(parseShedPolicy('owner=1,event=0.5')).toEqual({ event: 0.5, owner: 1 });
    expect(parseShedPolicy('event=80%')).toBeNull();
    expect(parseShedPolicy(undefined)).toEqual({ event: 0.95, owner: 0.95 });
    expect(shedReason('owner', [{ window: 'overall', status: 'rejected', utilization: null, resetsAt: null, representative: false }])).toBe('plan_overall_rejected');
  });
});

class MemStore implements MeterStore {
  scopes = new Map<string, Scope>();
  ledger: Settlement[] = [];
  plan: PlanWindow[] = [];
  isHalted = false;
  async resolve(k: string) { return this.scopes.get(k) ?? null; }
  async spent(id: string) { return this.ledger.filter((l) => l.sessionId === id).reduce((a, l) => a + l.tokens, 0); }
  async halted() { return this.isHalted; }
  async planWindows() { return this.plan; }
  async settle(s: Settlement) { this.ledger.push(s); }
  async observePlan(w: readonly PlanWindow[]) { this.plan = [...w]; }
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
    store.scopes.set('k-event', { sessionId: 's-event', priority: 'event', budgetTokens: 10_000 });
    store.scopes.set('k-owner', { sessionId: 's-owner', priority: 'owner', budgetTokens: 10_000 });
  });

  it('passes auth through, strips the session header, relays bytes and settles usage', async () => {
    const r = await post(port, '/v1/messages?beta=true', { authorization: 'Bearer sk-ant-oat01-test', 'x-sbrain-session': 'k-event', 'anthropic-beta': 'x' });
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBe('gzip'); // original bytes, untouched
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers['authorization']).toBe('Bearer sk-ant-oat01-test');
    expect(seen[0]?.headers['x-sbrain-session']).toBeUndefined();
    expect(seen[0]?.path).toBe('/v1/messages?beta=true');
    expect(store.ledger).toEqual([expect.objectContaining({ sessionId: 's-event', model: 'claude-haiku-5-5', tokens: 312, incomplete: false, status: 200 })]);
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
    store.ledger.push({ sessionId: 's-event', provider: 'anthropic', model: null, tokens: 10_000, usage: readUsage({}), incomplete: false, status: 200 });
    const spent = await post(port, '/v1/messages', { ...auth, 'x-sbrain-session': 'k-event' });
    expect(spent.status).toBe(402);
    expect(JSON.parse(spent.body.toString()).error.type).toBe('sbrain_budget_exceeded');
    store.plan = [{ window: '5h', status: 'allowed', utilization: 0.85, resetsAt: null, representative: true }];
    const shed = await post(port, '/v1/messages', { ...auth, 'x-sbrain-session': 'k-owner' });
    expect(shed.status).toBe(200); // owner-triggered work continues at 85%
    store.scopes.set('k-event2', { sessionId: 's-event2', priority: 'event', budgetTokens: 10_000 });
    store.plan = [{ window: '5h', status: 'allowed', utilization: 0.96, resetsAt: null, representative: true }];
    const shedEvent = await post(port, '/v1/messages', { ...auth, 'x-sbrain-session': 'k-event2' });
    expect(shedEvent.status).toBe(402);
    expect(JSON.parse(shedEvent.body.toString()).error.type).toBe('sbrain_plan_shed');
    expect(seen).toHaveLength(1); // only the owner request reached upstream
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
    store.scopes.set('k-event', { sessionId: 's-event', priority: 'event', budgetTokens: 10_000 });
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
      incomplete: false, status: 200, usage: { prompt_tokens: 1200, candidates_tokens: 30, thoughts_tokens: 50, cached_tokens: 1000, total_tokens: 1280 } })]);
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
    store.ledger.push({ sessionId: 's-event', provider: 'google', model: null, tokens: 10_000, usage: readGoogleUsage({}), incomplete: false, status: 200 });
    const spent = await post(port, PATH, s);
    expect(spent.status).toBe(402);
    expect(JSON.parse(spent.body.toString()).error.type).toBe('sbrain_budget_exceeded');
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

  it('resolves a session token, accumulates spend and keeps the latest plan window', async () => {
    const s = await openSession(db.sql, { registry: m0Registry(), timeZone: 'UTC' },
      { agentId: 'pl:runtime', domain: 'personal', originChannel: 'telegram', ttlSeconds: 600, budgetTokens: 5000, priority: 'owner' });
    const store = pgMeterStore(db.sql);
    expect(await store.resolve(s.token)).toEqual({ sessionId: s.id, priority: 'owner', budgetTokens: 5000 });
    expect(await store.resolve('x'.repeat(43))).toBeNull();
    await store.settle({ sessionId: s.id, provider: 'anthropic', model: 'm', tokens: 120, usage: readUsage({ output_tokens: 3 }), incomplete: false, status: 200 });
    await store.settle({ sessionId: s.id, provider: 'anthropic', model: 'm', tokens: 30, usage: readUsage({}), incomplete: true, status: 200 });
    expect(await store.spent(s.id)).toBe(150);
    expect(await store.halted()).toBe(false);
    await store.observePlan(parsePlanHeaders(PLAN_HEADERS));
    await store.observePlan([{ window: '7d', status: 'allowed', utilization: 0.2, resetsAt: new Date(1796594400_000), representative: true }]);
    const w = await store.planWindows();
    expect(w.find((x) => x.window === '7d')?.utilization).toBeCloseTo(0.2);
    // With no lane named, everything is filed under plan A (D-287); another lane's windows never shed plan A.
    const rows = await db.sql<{ lane: string; account: string; provider: string }[]>`
      SELECT DISTINCT lane, account, provider FROM plan_windows`;
    expect(rows).toEqual([{ lane: 'claude-a', account: 'a', provider: 'anthropic' }]);
    await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization)
      VALUES ('claude-b', 'b', 'anthropic', 'overall', 'rejected', 1), ('codex', 'main', 'openai', '5h', 'rejected', 1)`;
    expect((await store.planWindows()).map((x) => x.window).sort()).toEqual(w.map((x) => x.window).sort());
    await store.settle({ sessionId: s.id, provider: 'google', model: 'g', tokens: 5, usage: readGoogleUsage({}), incomplete: false, status: 200 });
    expect(await db.sql`SELECT provider, lane, account, usd_micros FROM ledger WHERE session_id = ${s.id} ORDER BY id`).toEqual([
      { provider: 'anthropic', lane: 'claude-a', account: 'a', usd_micros: null },
      { provider: 'anthropic', lane: 'claude-a', account: 'a', usd_micros: null },
      { provider: 'google', lane: 'gemini-api', account: 'default', usd_micros: null }]);
    // serve names the instance's default plan lane until commit 4's attribution (D-289): a plan-B-only instance files
    // its calls and windows as plan B and sheds on plan B's windows, never plan A's.
    const b = pgMeterStore(db.sql, { claudeLane: { lane: 'claude-b', account: 'b' } });
    await b.settle({ sessionId: s.id, provider: 'anthropic', model: 'm', tokens: 7, usage: readUsage({}), incomplete: false, status: 200 });
    await b.observePlan([{ window: '5h', status: 'allowed', utilization: 0.4, resetsAt: new Date(Date.now() + 3600_000), representative: false }]);
    expect((await b.planWindows()).map((x) => [x.window, x.status]).sort()).toEqual([['5h', 'allowed'], ['overall', 'rejected']]);
    expect(await db.sql`SELECT lane, account FROM ledger WHERE session_id = ${s.id} AND tokens = 7`).toEqual([{ lane: 'claude-b', account: 'b' }]);
    expect((await store.planWindows()).map((x) => x.window).sort()).toEqual(w.map((x) => x.window).sort());
    // Lane names are a closed set (the lane_name domain).
    await expect(db.sql`INSERT INTO plan_windows (lane, account, provider, window_name) VALUES ('claude_a', 'a', 'anthropic', '5h')`)
      .rejects.toMatchObject({ code: '23514' });
  });
});
