// The lane pick wired into the activations (ROADMAP §16 step 4, plan commit 6, L7, L9, L10, L12; D-293), against a live
// database with `plan_windows` rows written as the proxy would: runStep opens the session on the picked lane and
// records the run's lane, model and tokens; a ladder whose every lane is refused defers the job with no session and no run (or throws
// `exhausted` for the callers that say so); a tool-less step the lane refused falls over to the next lane inside its
// activation, an agent session never does; the Writer also falls over to Opus when Gemini failed to answer (plan W1);
// an owner turn keeps its thread's lane while it is eligible, never resumes an engine session across lanes, and tells the
// owner when every lane is refused; a paid API lane is never sticky; consult callees run on the pick and wait while every
// lane is refused; a replay cassette miss never falls over; no reserve and no spend cap (D-316). Runs only with
// SBRAIN_TEST_DATABASE_URL.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { JsonObject } from '../src/core/hash.js';
import type { Lane } from '../src/core/lanes.js';
import { loadModeCard } from '../src/core/modes.js';
import { m0Registry } from '../src/gate/actions.js';
import { consultRequest } from '../src/gate/consult.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { createLanePicker, type LanePicker } from '../src/llmproxy/picker.js';
import type { PoolLanes } from '../src/llmproxy/pool.js';
import { DeferJobError } from '../src/orch/jobs.js';
import { leadTurnStage, postTopicMessage, resumableOn } from '../src/orch/ownerturn.js';
import type { OwnerTurnInput, OwnerTurnPort, StepAuth } from '../src/orch/ports.js';
import { runStep, type StepRunSpec } from '../src/orch/support.js';
import { createCassetteEngine } from '../src/runner/cassette.js';
import { StepError } from '../src/runner/engine.js';
import { createLeadConsulter } from '../src/serve/consulter.js';
import { defaultModels } from '../src/runner/models.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));
const PLANS: PoolLanes = { claude: [{ lane: 'claude-a', account: 'a' }, { lane: 'claude-b', account: 'b' }], codex: [], gemini: null };
const ALL: PoolLanes = { claude: [...PLANS.claude, { lane: 'claude-api', account: 'default' }], codex: [], gemini: { account: 'default' } };
const HOUR = 3_600_000;

describe.skipIf(!TEST_DB_URL)('the lane pick in the activations (live database)', () => {
  let db: FreshDb;
  let n = 0;
  const scratch = mkdtempSync(join(tmpdir(), 'sbrain-lanes-wire-'));
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris' };
  const ref = (): string => `00000000-0000-7000-8000-${String(++n).padStart(12, '0')}`;
  const picker = (lanes: PoolLanes = PLANS): LanePicker => createLanePicker({ sql: db.sql, lanes, models: defaultModels() });
  /** A plan's 5h window, as the proxy files it from the response headers. */
  const window = async (lane: Lane, account: string, utilization: number, resetsInMs = 2 * HOUR, status = 'allowed'): Promise<void> => {
    await db.sql`
      INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at)
      VALUES (${lane}, ${account}, 'anthropic', '5h', ${status}, ${utilization}, ${new Date(Date.now() + resetsInMs)})
      ON CONFLICT (lane, account, window_name) DO UPDATE SET utilization = EXCLUDED.utilization, resets_at = EXCLUDED.resets_at,
        status = EXCLUDED.status`;
  };
  /** A plan Anthropic refuses (its window `rejected`) until `resetsInMs` from now. */
  const refuse = (lane: Lane, account: string, resetsInMs = 2 * HOUR): Promise<void> => window(lane, account, 1, resetsInMs, 'rejected');
  const step = (o: Partial<StepRunSpec> = {}): StepRunSpec => {
    const r = ref();
    return { agent: 'qreader', runtime: 'step', triggerKind: 'event', triggerRef: r, treeId: r, caseId: null, domain: 'synthetic', manifest: {}, pick: { route: 'qreader' }, ...o };
  };
  const usage = { model: 'claude-opus-5-5', inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0, thinkingTokens: 3 };
  const runOf = async (spec: StepRunSpec) => (await db.sql<{ status: string; engine: string | null; model: string | null;
    tokens: Record<string, number> | null; error: string | null; lane: string | null }[]>`
      SELECT r.status, r.engine, r.model, r.tokens, r.error, s.lane FROM runs r JOIN sessions s ON s.id = r.session_id
      WHERE r.trigger_ref = ${spec.triggerRef} ORDER BY r.started_at`);

  beforeAll(async () => {
    db = await freshDb();
    const def = db.sql.json({ default_mode: 'quick', scope: 'perso' });
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('qreader', 'step', 'step', '{}', ${'0'.repeat(64)}), ('writer', 'step', 'step', '{}', ${'0'.repeat(64)}),
      ('mission', 'mission', 'agent', '{}', ${'0'.repeat(64)}), ('lead:perso', 'lead', 'agent', ${def}, ${'0'.repeat(64)}),
      ('cos', 'cos', 'agent', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => {
    rmSync(scratch, { recursive: true, force: true });
    await db.drop();
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM plan_windows`;
    await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
  });

  it('opens the session on the plan in use and records the run\'s lane, model and tokens (plan L4, L12)', async () => {
    await window('claude-a', 'a', 0.5);
    await window('claude-b', 'b', 0.2);
    const spec = step();
    const seen: StepAuth[] = [];
    const out = await runStep({ sql: db.sql, gate, picker: picker() }, spec, async (auth) => {
      seen.push(auth);
      auth.onUsage?.(usage);
      auth.onUsage?.({ ...usage, inputTokens: 1, outputTokens: 1, thinkingTokens: 0 });
      return { ok: true };
    }, (o) => o as { ok: boolean });
    expect(out).toEqual({ ok: true });
    expect(seen[0]).toMatchObject({ lane: 'claude-a', target: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' } });
    expect(await runOf(spec)).toEqual([{ status: 'ok', engine: 'claude-a', model: 'claude-opus-5-5', lane: 'claude-a', error: null,
      tokens: { input: 101, output: 21, cache_read: 10, cache_write: 0, thinking: 3 } }]);
  });

  it('no reserve: a plan at 0.99 keeps event work; one Anthropic refuses hands it to the other plan (D-316)', async () => {
    await window('claude-a', 'a', 0.99);
    await window('claude-b', 'b', 0.2);
    const full = step();
    await runStep({ sql: db.sql, gate, picker: picker() }, full, async () => ({}), (o) => o as JsonObject);
    expect((await runOf(full))[0]).toMatchObject({ engine: 'claude-a', lane: 'claude-a' });
    await refuse('claude-a', 'a');
    await window('claude-b', 'b', 0.2);
    const spec = step();
    await runStep({ sql: db.sql, gate, picker: picker() }, spec, async () => ({}), (o) => o as JsonObject);
    expect((await runOf(spec))[0]).toMatchObject({ engine: 'claude-b', lane: 'claude-b' });
  });

  it('a ladder whose every lane is refused defers the job until the first reopening, with no session and no run (not an attempt, L10)', async () => {
    await refuse('claude-a', 'a', 3 * HOUR);
    await refuse('claude-b', 'b', 1 * HOUR);
    const spec = step();
    let called = false;
    const err = await runStep({ sql: db.sql, gate, picker: picker() }, spec, async () => { called = true; return {}; }, (o) => o as JsonObject)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeferJobError);
    expect((err as DeferJobError).delayMs).toBeGreaterThan(HOUR - 60_000);
    expect((err as DeferJobError).delayMs).toBeLessThanOrEqual(HOUR);
    expect(called).toBe(false);
    expect(await db.sql`SELECT 1 FROM runs WHERE trigger_ref = ${spec.triggerRef}`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM sessions WHERE tree_id = ${spec.treeId}`).toHaveLength(0);
    // A caller that has a fallback gets StepError `exhausted` with the reopening instead.
    const thrown = step({ agent: 'writer', pick: { route: 'qreader', onExhausted: 'throw' } });
    await expect(runStep({ sql: db.sql, gate, picker: picker() }, thrown, async () => ({}), (o) => o as JsonObject))
      .rejects.toMatchObject({ code: 'exhausted', until: expect.any(Date) });
  });

  it('a tool-less step the lane refused runs again on the next lane, in the same run (L10); an agent session does not', async () => {
    await window('claude-a', 'a', 0.6);
    await window('claude-b', 'b', 0.1);
    const spec = step();
    const lanes: (Lane | undefined)[] = [];
    await runStep({ sql: db.sql, gate, picker: picker() }, spec, async (auth) => {
      lanes.push(auth.lane);
      if (auth.lane === 'claude-a') throw new StepError('shed', 'claude: lane refused (HTTP 402)', 402);
      return { done: true };
    }, (o) => o as JsonObject);
    expect(lanes).toEqual(['claude-a', 'claude-b']);
    expect(await runOf(spec)).toEqual([expect.objectContaining({ status: 'ok', engine: 'claude-b', lane: 'claude-b' })]);

    // Both refuse: no lane left, the job is deferred (the run is failed: a step's re-run is harmless).
    const both = step();
    await expect(runStep({ sql: db.sql, gate, picker: picker() }, both, async () => { throw new StepError('shed', 'x', 402); }, (o) => o as JsonObject))
      .rejects.toBeInstanceOf(DeferJobError);
    expect(await runOf(both)).toEqual([expect.objectContaining({ status: 'failed', engine: 'claude-b' })]);

    // An agent session that was shed is not run again inside its activation (D-281, D-282).
    const agent = step({ agent: 'mission', runtime: 'agent', triggerKind: 'mission', pick: { route: 'lead', only: ['claude-plans'] } });
    let calls = 0;
    await expect(runStep({ sql: db.sql, gate, picker: picker() }, agent, async () => { calls++; throw new StepError('shed', 'x', 402); },
      (o) => o as JsonObject)).rejects.toMatchObject({ code: 'shed' });
    expect(calls).toBe(1);
  });

  it('the Writer\'s ladder: Gemini (no spend cap, D-316), then Opus on a plan without a Gemini key (L6)', async () => {
    await window('claude-a', 'a', 0.1);
    const w = step({ agent: 'writer', pick: { route: 'writer', onExhausted: 'throw' } });
    const seen: StepAuth[] = [];
    await db.sql`INSERT INTO ledger (provider, kind, tokens, lane, account, usd_micros) VALUES ('google', 'settle', 1, 'gemini-api', 'default', 1000000000)`;
    await runStep({ sql: db.sql, gate, picker: picker(ALL) }, w, async (a) => { seen.push(a); return {}; }, (o) => o as JsonObject);
    expect(seen[0]).toMatchObject({ lane: 'gemini-api', target: { provider: 'google', model: 'gemini-4-hydrogen' } }); // $1000 spent today
    const w2 = step({ agent: 'writer', pick: { route: 'writer', onExhausted: 'throw' } });
    await runStep({ sql: db.sql, gate, picker: picker({ ...ALL, gemini: null }) }, w2, async (a) => { seen.push(a); return {}; }, (o) => o as JsonObject);
    expect(seen[1]).toMatchObject({ lane: 'claude-a', target: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' } });
  });

  it('a Writer whose Gemini lane refused (a 429 twice is `shed`) runs again on Opus on a plan, in the same run (L6)', async () => {
    await window('claude-a', 'a', 0.1);
    await window('claude-b', 'b', 0.05);
    const w = step({ agent: 'writer', pick: { route: 'writer', onExhausted: 'throw' } });
    const seen: StepAuth[] = [];
    await runStep({ sql: db.sql, gate, picker: picker(ALL) }, w, async (a) => {
      seen.push(a);
      if (a.lane === 'gemini-api') throw new StepError('shed', 'gemini: lane refused (HTTP 429, RESOURCE_EXHAUSTED)', 429);
      return { v: 1, text: 'drafted' };
    }, (o) => o as JsonObject);
    expect(seen.map((a) => [a.lane, a.target?.model])).toEqual([['gemini-api', 'gemini-4-hydrogen'], ['claude-a', 'claude-opus-5-5']]);
    expect(await runOf(w)).toEqual([expect.objectContaining({ status: 'ok', engine: 'claude-a', lane: 'claude-a' })]);
  });

  it('a Writer whose Gemini lane failed to answer runs again on Opus in the same run; Opus failing too, the failure stands (W1)', async () => {
    await window('claude-a', 'a', 0.1);
    await window('claude-b', 'b', 0.05);
    const writer = (): StepRunSpec => step({ agent: 'writer', pick: { route: 'writer', onExhausted: 'throw', fallOverOnFailure: true } });
    // Google down (a 503 after the engine's own retry), a timeout, invalid output twice, an engine error: each falls over.
    for (const failure of [new StepError('upstream', 'gemini: HTTP 503 UNAVAILABLE', 503), new StepError('timeout', 'gemini: timed out'),
      new StepError('invalid_output', 'writer: output invalid after retry'), new StepError('engine', 'invalid model id')]) {
      const w = writer();
      const seen: StepAuth[] = [];
      const out = await runStep({ sql: db.sql, gate, picker: picker(ALL) }, w, async (a) => {
        seen.push(a);
        if (a.lane === 'gemini-api') throw failure;
        a.onUsage?.(usage);
        return { v: 1, text: 'drafted' };
      }, (o) => o as JsonObject);
      expect(out, failure.code).toEqual({ v: 1, text: 'drafted' });
      expect(seen.map((a) => [a.lane, a.target?.model]), failure.code).toEqual([['gemini-api', 'gemini-4-hydrogen'], ['claude-a', 'claude-opus-5-5']]);
      expect(await runOf(w), failure.code).toEqual([expect.objectContaining({ status: 'ok', engine: 'claude-a', lane: 'claude-a', model: 'claude-opus-5-5' })]);
    }
    // Opus fails too: plan B is the same vendor, so it is not tried; the Opus failure is thrown (not `exhausted`), the
    // run is failed on claude-a, and orch's card carries the CoS's plain draft.
    const both = writer();
    const lanes: (Lane | undefined)[] = [];
    await expect(runStep({ sql: db.sql, gate, picker: picker(ALL) }, both, async (a) => {
      lanes.push(a.lane);
      throw a.lane === 'gemini-api' ? new StepError('upstream', 'gemini: HTTP 500 INTERNAL', 500) : new StepError('engine', 'claude: exit 1, no JSON result');
    }, (o) => o as JsonObject)).rejects.toMatchObject({ code: 'engine', message: 'claude: exit 1, no JSON result' });
    expect(lanes).toEqual(['gemini-api', 'claude-a']);
    expect(await runOf(both)).toEqual([expect.objectContaining({ status: 'failed', engine: 'claude-a' })]);
    // Not a lane failure: the draft check's refusal, a halt. One call, no fallover.
    for (const stop of [new StepError('draft_rejected', 'writer: draft check failed twice'), new StepError('halted', 'gemini: halted', 403)]) {
      const w = writer();
      let calls = 0;
      await expect(runStep({ sql: db.sql, gate, picker: picker(ALL) }, w, async () => { calls++; throw stop; }, (o) => o as JsonObject))
        .rejects.toMatchObject({ code: stop.code });
      expect(calls, `${stop.code} ${stop.status}`).toBe(1);
    }
    // A step whose pick does not ask for it (every route but the Writer) does not fall over on a failure.
    const q = step();
    let qcalls = 0;
    await expect(runStep({ sql: db.sql, gate, picker: picker(ALL) }, q, async () => { qcalls++; throw new StepError('upstream', 'x', 500); },
      (o) => o as JsonObject)).rejects.toMatchObject({ code: 'upstream' });
    expect(qcalls).toBe(1);
  });

  it('a replay cassette miss under a picker stays `cassette_miss` and never falls over (D-74)', async () => {
    await window('claude-a', 'a', 0.3);
    await window('claude-b', 'b', 0.1);
    const replay = createCassetteEngine({ dir: join(scratch, 'no-cassettes'), mode: 'replay' });
    const spec = step();
    let calls = 0;
    await expect(runStep({ sql: db.sql, gate, picker: picker() }, spec, async (auth) => {
      calls++;
      return (await replay.run({ agent: 'qreader', route: 'qreader', system: 'Be brief.', input: { x: 1 },
        output: z.object({ text: z.string() }) }, auth)).output;
    }, (o) => o as JsonObject)).rejects.toMatchObject({ code: 'cassette_miss' });
    expect(calls).toBe(1);
    expect(await runOf(spec)).toEqual([expect.objectContaining({ status: 'failed', engine: 'claude-a' })]);
  });

  it('an agent\'s consult_request callee runs on the lead ladder\'s pick, its session moved there; with every lane refused it waits', async () => {
    await refuse('claude-a', 'a');
    await window('claude-b', 'b', 0.2);
    const ran: string[] = [];
    const consulter = createLeadConsulter({ sql: db.sql, gate, now: () => new Date(), mcpUrl: 'http://127.0.0.1:9/mcp',
      mirrorsDir: join(scratch, 'mirrors'), worktreesDir: join(scratch, 'worktrees'), knowledgeDir: join(scratch, 'knowledge'),
      dataDir: join(scratch, 'data'), systemDir: SYSTEM_DIR, picker: picker(ALL),
      // No MCP server listens at mcpUrl: the fixture Lead stops at its first request. Its delay is read once per run,
      // before any request, so it counts the callee runs that started.
      engine: { kind: 'fixture', delayMs: () => { ran.push('run'); return 0; },
        reply: { answer: 'Booked.', verdict: 'feasible', confidence: 0.9, risks: [], citations: [] } } });
    const ask = async (mode: 'quick' | 'thorough', lane?: Lane) => {
      const r = ref();
      const from = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', treeId: r,
        ttlSeconds: 600 });
      const req = await consultRequest(db.sql, gate, { fromSessionId: from.id, toAgent: 'lead:perso', caseId: null,
        request: { v: 1, question: 'Is the dentist booked?', why: 'test', want: 'feasibility', mode, context_refs: [] },
        ...(lane ? { lane } : {}) });
      if (!req.ok) throw new Error(req.reason);
      return req;
    };
    const settled = async (sessionId: string) => {
      for (let i = 0; i < 200; i++) {
        const [s] = await db.sql<{ lane: string | null; closed: boolean }[]>`
          SELECT lane, closed_at IS NOT NULL AS closed FROM sessions WHERE id = ${sessionId}`;
        if (s?.closed) return s.lane;
        await new Promise((res) => setTimeout(res, 25));
      }
      throw new Error('the callee never ended');
    };
    // The orch path names the lane on the callee session itself (consultRequest's `lane`).
    const named = await ask('quick', 'claude-b');
    expect((await db.sql`SELECT lane FROM sessions WHERE id = ${named.callee.sessionId}`)[0]).toEqual({ lane: 'claude-b' });
    // An agent's own consult: the consulter picks (plan A refused: plan B) and moves the session before the run.
    const quick = await ask('quick');
    consulter.runCallee({ messageId: quick.messageId, caseId: null, request: { v: 1, question: 'Is the dentist booked?', why: 'test',
      want: 'feasibility', mode: 'quick', context_refs: [] }, deadline: quick.deadline, callee: quick.callee });
    expect(await settled(quick.callee.sessionId)).toBe('claude-b');
    expect(ran).toHaveLength(1);
    // A thorough consult walks lead_thorough; both plans refused: the API lane takes it.
    await refuse('claude-b', 'b');
    const thorough = await ask('thorough');
    consulter.runCallee({ messageId: thorough.messageId, caseId: null, request: { v: 1, question: 'Plan the move?', why: 'test',
      want: 'feasibility', mode: 'thorough', context_refs: [] }, deadline: thorough.deadline, callee: thorough.callee });
    expect(await settled(thorough.callee.sessionId)).toBe('claude-api');
    expect(ran).toHaveLength(2);
    // Every lane refused (plans only, both refused): the callee waits, picking again, and runs once plan B serves again.
    const plansOnly = createLeadConsulter({ sql: db.sql, gate, now: () => new Date(), mcpUrl: 'http://127.0.0.1:9/mcp',
      mirrorsDir: join(scratch, 'mirrors'), worktreesDir: join(scratch, 'worktrees'), knowledgeDir: join(scratch, 'knowledge'),
      dataDir: join(scratch, 'data'), systemDir: SYSTEM_DIR, picker: picker(PLANS), calleeRepickMs: 30,
      engine: { kind: 'fixture', delayMs: () => { ran.push('run'); return 0; },
        reply: { answer: 'Booked.', verdict: 'feasible', confidence: 0.9, risks: [], citations: [] } } });
    const waits = await ask('quick');
    plansOnly.runCallee({ messageId: waits.messageId, caseId: null, request: { v: 1, question: 'Anything?', why: 'test',
      want: 'feasibility', mode: 'quick', context_refs: [] }, deadline: waits.deadline, callee: waits.callee });
    await new Promise((res) => setTimeout(res, 200));
    expect(ran).toHaveLength(2); // still waiting
    await window('claude-b', 'b', 0.3);
    expect(await settled(waits.callee.sessionId)).toBe('claude-b');
    expect(ran).toHaveLength(3);
  });

  it('without a picker nothing is picked: the session names no lane, as before the pool', async () => {
    await window('claude-a', 'a', 0.99);
    const spec = step();
    const seen: StepAuth[] = [];
    await runStep({ sql: db.sql, gate }, spec, async (a) => { seen.push(a); return {}; }, (o) => o as JsonObject);
    expect(seen[0]?.lane).toBeUndefined();
    expect(await runOf(spec)).toEqual([expect.objectContaining({ status: 'ok', engine: null, model: null, lane: null, tokens: null })]);
  });

  describe('owner turns (L7, L9)', () => {
    const calls: OwnerTurnInput[] = [];
    let nextSession = 1;
    const port: OwnerTurnPort = {
      loadMode: (m) => loadModeCard(m, SYSTEM_DIR),
      async turn(i) {
        calls.push(i);
        return { text: 'Done.', engineSessionId: `0193a5c4-0000-7000-8000-${String(nextSession++).padStart(12, '0')}`,
          usage: { model: 'claude-opus-5-5', inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } };
      },
    };
    const target = { chat_id: -100, topic_id: null, message_id: 1 };
    const say = async (text: string, lanes: PoolLanes = PLANS): Promise<{ threadId: string; messageId: string }> => {
      await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
      const m = await postTopicMessage(db.sql, gate, { agentId: 'lead:perso', text, now: new Date(), telegram: target });
      if (!m.ok) throw new Error(m.reason);
      await leadTurnStage({ sql: db.sql, gate, ownerTurn: port, picker: picker(lanes) }, m.threadId, m.messageId, target);
      return m;
    };
    const thread = async (id: string) => (await db.sql<{ engine_session_id: string | null; engine_lane: string | null }[]>`
      SELECT engine_session_id, engine_lane FROM threads WHERE id = ${id}`)[0];

    it('pins the thread to its lane, re-seeds on another lane instead of resuming across lanes, keeps the pin while it has room', async () => {
      await window('claude-a', 'a', 0.5);
      await window('claude-b', 'b', 0.2);
      const first = await say('Book the dentist');
      expect(calls.at(-1)).toMatchObject({ lane: 'claude-a', engineSessionId: null });
      const s1 = (await thread(first.threadId))?.engine_session_id;
      expect(await thread(first.threadId)).toEqual({ engine_session_id: s1, engine_lane: 'claude-a' });
      expect(await db.sql`SELECT engine, model, tokens FROM runs WHERE trigger_ref = ${first.messageId}`)
        .toEqual([{ engine: 'claude-a', model: 'claude-opus-5-5', tokens: { input: 7, output: 3, cache_read: 0, cache_write: 0, thinking: 0 } }]);

      // Plan A refused by Anthropic: plan B, and a fresh session seeded with the conversation (never a resume there).
      await refuse('claude-a', 'a');
      const second = await say('And the vet');
      expect(second.threadId).toBe(first.threadId);
      expect(calls.at(-1)).toMatchObject({ lane: 'claude-b', engineSessionId: null });
      const s2 = (await thread(first.threadId))?.engine_session_id;
      expect(s2).not.toBe(s1);
      expect((await thread(first.threadId))?.engine_lane).toBe('claude-b');

      // Plan A served again and the plan in use by utilization, but the thread keeps plan B while B is eligible.
      await window('claude-a', 'a', 0.6);
      await window('claude-b', 'b', 0.3);
      await say('Thanks');
      expect(calls.at(-1)).toMatchObject({ lane: 'claude-b', engineSessionId: s2 });
    });

    it('with every lane refused the owner is told, and nothing runs; with the API lane configured it takes the turn', async () => {
      await refuse('claude-a', 'a');
      await refuse('claude-b', 'b');
      const before = calls.length;
      const m = await say('Plan my week');
      expect(calls.length).toBe(before);
      const [reply] = await db.sql<{ text: string }[]>`SELECT text FROM messages WHERE thread_id = ${m.threadId} ORDER BY seq DESC LIMIT 1`;
      expect(reply?.text).toMatch(/^Anthropic refuses every configured Claude lane right now .* Nothing ran; send it again then\.$/);
      expect(await db.sql`SELECT 1 FROM runs WHERE trigger_ref = ${m.messageId}`).toHaveLength(0);
      expect(await db.sql`SELECT 1 FROM jobs WHERE task = 'telegram.reply' AND payload->>'message_id' = ${m.messageId}`).toHaveLength(1);

      await say('Plan my week, please', ALL);
      expect(calls.at(-1)).toMatchObject({ lane: 'claude-api', engineSessionId: null });
      expect((await thread(m.threadId))?.engine_lane).toBe('claude-api');

      // The plans are served again: the paid lane is not sticky (overflow only, L6, L7), the next turn goes back to a
      // plan on a fresh session seeded with the conversation, and the thread moves there.
      await window('claude-a', 'a', 0.5);
      await window('claude-b', 'b', 0.2);
      await say('And book the gym', ALL);
      expect(calls.at(-1)).toMatchObject({ lane: 'claude-a', engineSessionId: null });
      expect((await thread(m.threadId))?.engine_lane).toBe('claude-a');
    });

    it('a thread from before the pool lived on plan A', () => {
      expect(resumableOn(null, 'claude-a')).toBe(true);
      expect(resumableOn(null, 'claude-b')).toBe(false);
      expect(resumableOn('claude-b', 'claude-b')).toBe(true);
      expect(resumableOn('claude-b', undefined)).toBe(true);
    });
  });
});
