// Measurement (D-438): the /quick fast path end to end on the owner's local signed-in Claude Code (E2E_REAL_CLAUDE=1,
// E2E_CLAUDE_WRAPPER: a script that drops the lane token and the proxy URL so the binary uses its own login). The web
// server, the gate's MCP endpoint and the real pool with every tool, in a worktree of the synthetic project of the
// context evaluation (test/support/context-eval.ts), driven as the page drives them: POST /quick/warm, then for each
// question POST /quick/ask read as an event stream, the time from the request (the tap) to the first words, the steps
// and the answer, then POST /quick/timing. Prints one line per question and writes them to E2E_OUT. Synthetic data only.

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPairingCode } from '../src/cockpit/web/auth.js';
import { createWebServer } from '../src/cockpit/web/server.js';
import { killAll } from '../src/core/children.js';
import { planACredentials } from '../src/core/lanes.js';
import { gateRegistry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { createMcpServer, MCP_PATH } from '../src/gate/mcp.js';
import { createWarmSpawn } from '../src/harness/warm.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { createQuickPool, quickTimings, type QuickPool } from '../src/orch/quick.js';
import { defaultModels } from '../src/runner/models.js';
import { seedContextEval, type Seeded } from './support/context-eval.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const WRAPPER = process.env['E2E_CLAUDE_WRAPPER'] ?? '';
const OUT = process.env['E2E_OUT'] ?? '';

describe.skipIf(!TEST_DB_URL || !process.env['E2E_REAL_CLAUDE'])('the /quick fast path on the real claude (measurement)', () => {
  let db: FreshDb;
  let s: Seeded;
  let pool: QuickPool;
  const servers: Server[] = [];
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-e2e-page-')));
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'UTC', haltSentinel: join(root, 'halt', 'HALT'), now: () => new Date() };
  let port = 0;
  let cookie = '';
  let csrf = '';
  const results: Record<string, unknown>[] = [];

  const listen = async (srv: Server): Promise<number> => {
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    return (srv.address() as AddressInfo).port;
  };
  /** A POST as the page makes it; `onEvent` sees each server-sent event as it arrives. */
  const post = (path: string, body: unknown, o: { form?: boolean; onEvent?: (e: string, d: Record<string, unknown>) => void } = {})
    : Promise<{ status: number; headers: Record<string, unknown>; body: string }> => new Promise((resolve, reject) => {
    const data = o.form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body);
    const r = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { Cookie: `sb_dev=${cookie}`, Origin: `http://127.0.0.1:${port}`,
      'Content-Type': o.form ? 'application/x-www-form-urlencoded' : 'application/json', 'X-CSRF': csrf } }, (res) => {
      let b = '';
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        b += c;
        buf += c;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const blk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(blk)?.[1] ?? '';
          o.onEvent?.(ev, JSON.parse(/^data: (.*)$/m.exec(blk)?.[1] ?? '{}') as Record<string, unknown>);
        }
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    r.on('error', reject);
    r.end(data);
  });

  beforeAll(async () => {
    db = await freshDb();
    s = await seedContextEval(db.sql, root);
    const mcpPort = await listen(createMcpServer({ sql: db.sql, gate }));
    const picker = createLanePicker({ sql: db.sql, models: defaultModels(), lanes: { claude: [{ lane: 'claude-a', account: 'a' }], codex: [], gemini: null } });
    pool = createQuickPool({ sql: db.sql, gate, picker, knowledgeDir: s.knowledgeDir, mirrorsDir: s.mirrorsDir, worktreesDir: join(root, 'worktrees'),
      mcpUrl: `http://127.0.0.1:${mcpPort}${MCP_PATH}`,
      spawn: createWarmSpawn({ proxyUrl: 'http://127.0.0.1:1', credentials: planACredentials('sk-ant-oat01-unused'), command: [WRAPPER] }),
      log: { debug() {}, info() {}, warn: (m: string, x?: unknown) => console.warn('WARN', m, x ?? ''), error: (m: string, x?: unknown) => console.warn('ERR', m, x ?? '') } });
    port = await listen(createWebServer({ sql: db.sql, gate, now: () => new Date(), haltSentinel: gate.haltSentinel ?? '', killAll: () => 0,
      quick: { pool, lane: async () => ({ open: true }) } }));
    const { code } = await createPairingCode(db.sql, new Date());
    const paired = await new Promise<string>((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port, path: '/pair', method: 'POST', headers: { Origin: `http://127.0.0.1:${port}`,
        'Content-Type': 'application/x-www-form-urlencoded' } }, (res) => { res.resume(); resolve(String(res.headers['set-cookie'])); });
      r.on('error', reject);
      r.end(new URLSearchParams({ code, name: 'phone' }).toString());
    });
    cookie = /sb_dev=([A-Za-z0-9_-]{43})/.exec(paired)?.[1] ?? '';
    const [d] = await db.sql<{ csrf_token: string }[]>`SELECT csrf_token FROM web_devices`;
    csrf = d?.csrf_token ?? '';
  }, 120_000);

  afterAll(async () => {
    await pool?.close();
    killAll();
    for (const srv of servers) await new Promise<void>((r) => srv.close(() => r()));
    if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 1));
    await db?.drop();
    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  const warm = async (project: string, model: string): Promise<void> => {
    const t0 = Date.now();
    const r = await post('/quick/warm', { project, model });
    const row = { label: `warm ${project} ${model}`, ok: JSON.parse(r.body).ok as boolean, ms: Date.now() - t0 };
    console.log('E2E', JSON.stringify(row));
    results.push(row);
  };
  const ask = async (label: string, body: Record<string, unknown>, pauseMs = 8_000): Promise<Record<string, unknown>> => {
    const tap = performance.now();
    let first: number | null = null;
    const steps: { at: number; t: unknown }[] = [];
    let said = '';
    let done: Record<string, unknown> | null = null;
    let error: Record<string, unknown> | null = null;
    await post('/quick/ask', { ask_id: crypto.randomUUID(), ...body }, { onEvent: (e, d) => {
      const at = Math.round(performance.now() - tap);
      if (e === 'delta') {
        first ??= at;
        said += String(d['t'] ?? '');
      } else if (e === 'step') steps.push({ at, t: d['t'] });
      else if (e === 'done') done = { ...d, at };
      else if (e === 'error') error = d;
    } });
    const total = Math.round(performance.now() - tap);
    const d = done as Record<string, unknown> | null;
    if (d) await post('/quick/timing', { answer_id: d['answer_id'], tap_first_ms: first ?? total, tap_done_ms: total });
    const row = { label, body, ok: d !== null, answer_id: d?.['answer_id'] ?? null, tap_first_ms: first, tap_done_ms: total, steps, streamed: said,
      answer: d?.['text'] ?? null, error };
    console.log('E2E', JSON.stringify(row));
    results.push(row);
    await new Promise((r) => setTimeout(r, pauseMs)); // the next spare warms, as between two real questions
    return row;
  };

  it('answers from the context at once, checks what it lacks, on Opus then Fable', async () => {
    await warm('kestrel', 'opus');
    const q1 = await ask('Q1 in context (a message and a commitment)', { q: 'What does Bluefin Labs want, by when, and do I owe them anything?', project: 'kestrel', model: 'opus' }, 0);
    await ask('Q1b follow-up, same process', { follow_up: q1['answer_id'], q: 'shorter, one sentence', project: 'kestrel', model: 'opus' });
    await ask('Q2 in context (routed messages)', { q: 'Is staging back up?', project: 'kestrel', model: 'opus' });
    await ask('Q3 needs the code (only its path is in context)', { q: 'Which constants does the worker code define, and what are their values?', project: 'kestrel', model: 'opus' });
    await ask('Q4 nowhere', { q: 'What is the budget for the v3 launch party?', project: 'kestrel', model: 'opus' });
    await ask('Q5 tap on a message, no text', { event_id: s.ids['bluefin'], project: 'kestrel', model: 'opus' });
    await warm('kestrel', 'fable');
    await ask('Q6 Fable, in context', { q: 'How far did the load test go?', project: 'kestrel', model: 'fable' }, 0);
    console.log('E2E page timings', JSON.stringify(await quickTimings(db.sql)));
    expect(results.filter((r) => r['ok'] === true).length).toBeGreaterThanOrEqual(4);
  }, 900_000);
});
