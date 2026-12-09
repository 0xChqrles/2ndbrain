// Owner controls (M3, issue #31; ACTIONS.md §9.5 "Revocation", §9.8; D-71, D-195 to D-197): the soft pause, the
// agent pause, session / tree / source revocation, the CLI, and the
// property "after any revoke (approval, session, tree, halt) nothing authorized through the revoked object executes",
// with the pause as a control that must NOT kill anything. Halt is a zero-tolerance reliability invariant (AGENTS.md).
// Runs only with SBRAIN_TEST_DATABASE_URL.

import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { z } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runControl } from '../src/cli/control.js';
import { m0Registry } from '../src/gate/actions.js';
import { revokeSession, revokeSource } from '../src/gate/control.js';
import { isHalted, openSession, propose, revokeTree, runOutbox, sessionByToken,
  type GateDeps } from '../src/gate/gateway.js';
import { clearHalt, clearPause, controlLevel, pauseUntil, setHalt, setPause } from '../src/gate/halt.js';
import type { ActionSpec } from '../src/gate/registry.js';
import { pgMeterStore } from '../src/llmproxy/store.js';
import { claimableTasks, setAgentStatus } from '../src/orch/control.js';
import { DeferJobError, drainJobs, enqueue, runOneJob, TASKS } from '../src/orch/jobs.js';
import type { NotificationToDeliver } from '../src/orch/ports.js';
import type { OrchDeps } from '../src/orch/support.js';
import { runStep } from '../src/orch/support.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { drafting } from './support/drafts.js';

const T0 = new Date('2026-12-01T09:00:00Z');
let now = T0;

const Note = z.strictObject({ n: z.number().int() });
const note: ActionSpec<z.infer<typeof Note>> = {
  type: 'test.note', version: 1, schema: Note,
  derive: () => ({ recipients: [], urls: [], mentions: [] }),
  render: (p) => [`note ${p.n}`],
  async execute(p) { return { externalRef: `note:${p.n}`, result: null }; },
};
const deps: GateDeps = { registry: m0Registry().register(note), timeZone: 'Europe/Paris', now: () => now };
const send = (text: string) => ({ type: 'chat.send', params: { channel: 'general', thread_key: 'sim:general:1', text } });
const noteA = (n: number) => ({ type: 'test.note', params: { n } });

describe.skipIf(!TEST_DB_URL)('owner controls (live database)', () => {
  let db: FreshDb;
  let orch: OrchDeps;
  const notified: string[] = [];

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)}),
                   ('qreader', 'qreader', 'step', '{}', ${'0'.repeat(64)})`;
    orch = { sql: db.sql, gate: deps, now: () => now, steps: { notifier: { deliver: async (n: NotificationToDeliver) => { notified.push(n.kind); return { status: 'sent' as const }; } } } as never };
  });
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(reset);

  async function reset(): Promise<void> {
    now = T0;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await db.sql`UPDATE agents SET status = 'active'`;
    await db.sql`UPDATE executions SET status = 'failed', error = 'test_reset' WHERE status IN ('queued', 'executing')`;
    await db.sql`UPDATE actions SET status = 'cancelled' WHERE status = 'approved'`;
    await db.sql`UPDATE proposals SET status = 'rejected' WHERE status IN ('pending', 'approved')`;
    await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
  }

  async function card(actions: { type: string; params: unknown }[]) {
    const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event' });
    const r = await propose(db.sql, deps, { sessionId: s.id, what: 'Alex asks', why: 'Direct ask', recommend: 'Reply',
      actions: await drafting(db.sql, s.id, actions) });
    if (!r.ok) throw new Error(`propose failed: ${r.reason}`);
    return { proposalId: r.proposalId, session: s };
  }
  const started = async (id: string) => Number((await db.sql`
    SELECT count(*)::int AS n FROM actions WHERE proposal_id = ${id} AND status IN ('executing', 'succeeded')`)[0]?.['n']);

  // ─────────────── the soft pause ───────────────

  describe('/pause (soft)', () => {
    it('is not a halt for the gate: a queued action executes while paused', async () => {
      expect(await setPause(db.sql, { actor: 'owner:cli', reason: 'test' })).toEqual({ ok: true });
      expect(await controlLevel(db.sql)).toBe('soft');
      expect(await isHalted(db.sql, deps)).toBe(false);
      expect(await pgMeterStore(db.sql).halted()).toBe(false); // in-flight activations and owner sessions keep working
      const p = await card([send('during the pause')]);
      await runOutbox(db.sql, deps);
      expect(await started(p.proposalId)).toBe(1);
    });

    it('claims no activation while paused or halted; normalize, route and telegram.reply keep running', async () => {
      const filter = claimableTasks(orch);
      expect(await filter(TASKS)).toEqual(TASKS);
      await setPause(db.sql, { actor: 'owner:cli' });
      // The absorb pass (D-350) and the import job that feeds it (D-363) run under a pause.
      expect(await filter(TASKS)).toEqual(['normalize', 'route', 'thread.close', 'lead.turn', 'telegram.reply', 'knowledge.commit', 'note', 'absorb',
        'import']);
      await setHalt(db.sql, { actor: 'owner:cli' });
      // A hard halt stops the absorb pass and the import too (D-350, D-363), with every other activation.
      expect(await filter(TASKS)).toEqual(['normalize', 'route', 'telegram.reply']);
      // a queued inbound session waits: the worker never claims it
      await enqueue(db.sql, 'inbound', { event_id: '00000000-0000-0000-0000-000000000000' });
      let ran = 0;
      expect(await drainJobs(db.sql, { handlers: { inbound: async () => { ran++; } }, taskFilter: filter })).toBe(0);
      await clearHalt(db.sql, { actor: 'owner:cli' });
      expect(await drainJobs(db.sql, { handlers: { inbound: async () => { ran++; } }, taskFilter: filter })).toBe(1);
      expect(ran).toBe(1);
    });

    it('never downgrades a halt, and unpausing never clears one', async () => {
      await setHalt(db.sql, { actor: 'owner:cli' });
      expect(await setPause(db.sql, { actor: 'owner:telegram' })).toEqual({ ok: false, reason: 'halted' });
      expect(await clearPause(db.sql, { actor: 'owner:telegram' })).toEqual({ ok: false, reason: 'halted' });
      expect(await controlLevel(db.sql)).toBe('hard');
      await clearHalt(db.sql, { actor: 'owner:cli' });
      expect(await clearPause(db.sql, { actor: 'owner:cli' })).toEqual({ ok: false, reason: 'not_paused' });
      await setPause(db.sql, { actor: 'owner:cli' });
      expect(await setPause(db.sql, { actor: 'owner:cli' })).toEqual({ ok: false, reason: 'already_paused' });
      expect(await clearPause(db.sql, { actor: 'owner:cli' })).toEqual({ ok: true });
      expect(await controlLevel(db.sql)).toBe('none');
    });

    it('a migration\'s pause is marked; only that pause is cleared by its mark, never a halt (D-350)', async () => {
      expect(await db.sql.begin((tx) => pauseUntil(tx, { actor: 'system:absorb', mark: 'm1' }))).toBe('set');
      expect(await controlLevel(db.sql)).toBe('soft');
      expect(await clearPause(db.sql, { actor: 'system:absorb' }, 'm2')).toEqual({ ok: false, reason: 'not_marked' });
      expect(await clearPause(db.sql, { actor: 'system:absorb' }, 'm1')).toEqual({ ok: true });
      await setPause(db.sql, { actor: 'owner:cli', reason: 'mine' });
      expect(await db.sql.begin((tx) => pauseUntil(tx, { actor: 'system:absorb', mark: 'm3' }))).toBe('marked');
      expect(await clearPause(db.sql, { actor: 'system:absorb' }, 'm3')).toEqual({ ok: true });
      await setHalt(db.sql, { actor: 'owner:cli' });
      expect(await db.sql.begin((tx) => pauseUntil(tx, { actor: 'system:absorb', mark: 'm4' }))).toBe('halted');
      expect(await clearPause(db.sql, { actor: 'system:absorb' }, 'm4')).toEqual({ ok: false, reason: 'halted' });
      expect(await controlLevel(db.sql)).toBe('hard');
    });

    it('a deferred job keeps its attempts and waits', async () => {
      const id = await enqueue(db.sql, 'qread', { event_id: '00000000-0000-0000-0000-000000000000' });
      expect(await runOneJob(db.sql, { handlers: { qread: async () => { throw new DeferJobError('test', 60_000); } } })).toBe('retry');
      const [j] = await db.sql<{ status: string; attempts: number; last_error: string }[]>`SELECT status, attempts, last_error FROM jobs WHERE id = ${id}`;
      expect(j).toMatchObject({ status: 'queued', attempts: 0, last_error: 'deferred: test' });
    });
  });

  describe('agent pause', () => {
    it('no session opens for a paused agent, and its step defers instead of failing', async () => {
      expect(await setAgentStatus(db.sql, 'qreader', 'paused', 'owner:cli')).toBe(true);
      await expect(openSession(db.sql, deps, { agentId: 'qreader', domain: 'synthetic', originChannel: 'event' })).rejects.toThrow(/agent not active/);
      let called = false;
      await expect(runStep(orch, { agent: 'qreader', runtime: 'step', triggerKind: 'event', triggerRef: '00000000-0000-0000-0000-000000000001',
        treeId: '00000000-0000-0000-0000-000000000001', domain: 'synthetic', manifest: {} },
      async () => { called = true; return {}; }, (o) => o as never)).rejects.toBeInstanceOf(DeferJobError);
      expect(called).toBe(false);
      expect(await setAgentStatus(db.sql, 'qreader', 'active', 'owner:cli')).toBe(true);
      expect(await setAgentStatus(db.sql, 'nobody', 'paused', 'owner:cli')).toBe(false);
      const [a] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log WHERE event IN ('agent.pause', 'agent.resume')`;
      expect(a?.n).toBe(2);
    });
  });

  // ─────────────── revocation ───────────────

  describe('revocation', () => {
    it('a revoked session: its token is refused by the gate and the metering proxy, and its proposal never executes', async () => {
      const p = await card([send('under a session about to be revoked')]);
      const child = await openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', parentId: p.session.id });
      expect(await revokeSession(db.sql, p.session.id, 'owner:cli')).toBe(2); // the session and the one below it
      expect(await sessionByToken(db.sql, deps, p.session.token)).toBeNull();
      expect(await sessionByToken(db.sql, deps, child.token)).toBeNull();
      expect(await pgMeterStore(db.sql, { now: () => now }).resolve(child.token)).toBeNull();
      const out = await runOutbox(db.sql, deps);
      expect(out.map((o) => o.status)).toContain('failed');
      expect(await started(p.proposalId)).toBe(0);
    });

    it('a revoked source stops being active; revoking twice says so', async () => {
      await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
                   VALUES ('tg-test', 'telegram_user', '1', 'personal', ARRAY['in'], 'active', 'owner') ON CONFLICT DO NOTHING`;
      expect(await revokeSource(db.sql, 'tg-test', 'owner:cli')).toEqual({ ok: true, connector: 'telegram_user', wasStatus: 'active' });
      expect(await revokeSource(db.sql, 'tg-test', 'owner:cli')).toEqual({ ok: false, reason: 'already_revoked' });
      expect(await revokeSource(db.sql, 'nope', 'owner:cli')).toEqual({ ok: false, reason: 'not_found' });
    });

  });

  // ─────────────── the CLI ───────────────

  describe('sbrain revoke | agent | pause', () => {
    it('runs each command through its audited function, and refuses bad input', async () => {
      const out: string[] = [];
      const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
      const dir = mkdtempSync(join(tmpdir(), 'sbrain-control-'));
      const session = join(dir, 'telegram.session');
      writeFileSync(session, '{}');
      const o = { gate: deps, telegramSessionFile: session };
      try {
        expect(await runControl(['pause', 'lunch'], db.sql, io, o)).toBe(0);
        expect(await runControl(['unpause'], db.sql, io, o)).toBe(0);
        expect(await runControl(['agent', 'pause', 'cos'], db.sql, io, o)).toBe(0);
        expect(await runControl(['agent', 'resume', 'cos'], db.sql, io, o)).toBe(0);
        expect(await runControl(['telegram', 'lock'], db.sql, io, o)).toBe(64); // the Telegram lock is gone (D-253)
        await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
                     VALUES ('tg-cli', 'telegram_user', '2', 'personal', ARRAY['in'], 'active', 'owner')`;
        expect(await runControl(['revoke', 'source', 'tg-cli'], db.sql, io, o)).toBe(0);
        expect(existsSync(session)).toBe(false); // the credential the CLI knows is destroyed
        const p = await card([noteA(1)]);
        expect(await runControl(['revoke', 'approval', p.proposalId], db.sql, io, o)).toBe(64); // no approvals (D-318)
        expect(await runControl(['revoke', 'tree', p.session.treeId], db.sql, io, o)).toBe(0);
        expect(await runControl(['case', 'list'], db.sql, io, o)).toBe(64); // no cases (D-329)
        expect(await runControl(['revoke', 'session', 'not-a-uuid'], db.sql, io, o)).toBe(64);
        expect(await runControl(['revoke', 'everything', 'x'], db.sql, io, o)).toBe(64);
        expect(out.join('\n')).toMatch(/paused: no new activation starts/);
        expect(out.join('\n')).toMatch(/deleted the Telegram session file/);
        const events = (await db.sql<{ event: string }[]>`SELECT event FROM audit_log ORDER BY seq`).map((e) => e.event);
        for (const e of ['system.pause', 'system.unpause', 'agent.pause', 'agent.resume', 'source.revoke', 'session.revoke_tree']) expect(events).toContain(e);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // ─────────────── property ───────────────

  type Op =
    | { op: 'run'; limit: number }
    | { op: 'revokeSession' }
    | { op: 'revokeTree' }
    | { op: 'halt' }
    | { op: 'pause' };

  const arbOp: fc.Arbitrary<Op> = fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: 1, max: 3 }).map((limit) => ({ op: 'run' as const, limit })) },
    ...(['revokeSession', 'revokeTree', 'halt', 'pause'] as const)
      .map((op) => ({ weight: 1, arbitrary: fc.constant({ op }) })),
  );

  it('property: after any revoke (session, tree, halt) nothing queued under it executes; a pause kills nothing', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }),
        fc.array(arbOp, { minLength: 1, maxLength: 8 }), async (size, ops) => {
          await reset();
          const tag = randomBytes(4).toString('hex');
          const p = await card(Array.from({ length: size }, (_, i) => (i === size - 1 ? send(`prop ${tag}`) : noteA(i))));
          let killedAt: number | null = null;
          let paused = false;
          for (const o of ops) {
            const before = await started(p.proposalId);
            switch (o.op) {
              case 'run':
                await runOutbox(db.sql, deps, o.limit);
                break;
              case 'revokeSession':
                await revokeSession(db.sql, p.session.id, 'owner:cli');
                killedAt ??= before;
                break;
              case 'revokeTree':
                await revokeTree(db.sql, p.session.treeId, 'owner:cli');
                killedAt ??= before;
                break;
              case 'halt':
                await setHalt(db.sql, { actor: 'owner:cli' });
                if (before < size) killedAt ??= before;
                await runOutbox(db.sql, deps);
                await clearHalt(db.sql, { actor: 'owner:cli' });
                break;
              case 'pause':
                if (paused) await clearPause(db.sql, { actor: 'owner:cli' });
                else await setPause(db.sql, { actor: 'owner:cli' });
                paused = !paused;
                break;
            }
            if (killedAt !== null) expect(await started(p.proposalId)).toBe(killedAt);
          }
          await runOutbox(db.sql, deps);
          if (killedAt !== null) expect(await started(p.proposalId)).toBe(killedAt);
          // nothing killed it: a pause (soft) never stops an approved bundle
          else expect(await started(p.proposalId)).toBe(size);
          const ran = await db.sql<{ n: number }[]>`
            SELECT count(*)::int AS n FROM executions e JOIN actions x ON x.id = e.action_id
            WHERE x.proposal_id = ${p.proposalId} AND e.started_at IS NOT NULL`;
          expect(ran[0]?.n).toBe(await started(p.proposalId));
        }),
      { numRuns: 40 },
    );
  }, 180_000);
});
