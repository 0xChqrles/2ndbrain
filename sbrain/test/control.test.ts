// Owner controls (M3, issue #31; SECURITY.md §9.5 "Revocation", §9.8; D-71, D-195 to D-198): the soft pause, the
// halt → paused → restart path of cases, the agent pause, session / tree / source revocation, the Telegram lock, the
// CLI, and the property "after any revoke (approval, session, tree, halt, Telegram lock) nothing authorized through
// the revoked object executes", with the pause as a control that must NOT kill anything.
// Zero-tolerance security invariants (AGENTS.md). Runs only with SBRAIN_TEST_DATABASE_URL.

import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { z } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runControl } from '../src/cli/control.js';
import { m0Registry } from '../src/gate/actions.js';
import { cancelCaseConsults, clearTelegramLock, revokeSession, revokeSource, setTelegramLock, telegramLocked } from '../src/gate/control.js';
import { approve, getCard, isHalted, openSession, propose, revokeApproval, revokeTree, runOutbox, sessionByToken,
  type GateDeps } from '../src/gate/gateway.js';
import { clearHalt, clearPause, controlLevel, setHalt, setPause } from '../src/gate/halt.js';
import type { ActionSpec } from '../src/gate/registry.js';
import { pgMeterStore } from '../src/llmproxy/store.js';
import { claimableTasks, closeCase, pausedCases, restartCase, setAgentStatus, syncControl } from '../src/orch/control.js';
import { DeferJobError, drainJobs, enqueue, runOneJob, TASKS } from '../src/orch/jobs.js';
import type { NotificationToDeliver } from '../src/orch/ports.js';
import type { OrchDeps } from '../src/orch/support.js';
import { runStep } from '../src/orch/support.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const T0 = new Date('2026-12-01T09:00:00Z');
let now = T0;

const Note = z.strictObject({ n: z.number().int() });
const note: ActionSpec<z.infer<typeof Note>> = {
  type: 'test.note', version: 1, tier: 'R1', schema: Note, determining: { n: 'determined' },
  derive: () => ({ recipients: [], newRecipient: false, urls: [], mentions: [] }),
  render: (p) => [`note ${p.n}`],
  async execute(p) { return { externalRef: `note:${p.n}`, result: null }; },
};
const deps: GateDeps = { registry: m0Registry().register(note), timeZone: 'Europe/Paris', now: () => now,
  roleActions: { cos: ['chat.send', 'commitment.record', 'test.note'] } };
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
    await db.sql`INSERT INTO known_recipients (recipient, via) VALUES ('chat:general', 'seed')`;
    orch = { sql: db.sql, gate: deps, now: () => now, steps: { notifier: { deliver: async (n: NotificationToDeliver) => { notified.push(n.kind); return { status: 'sent' as const }; } } } as never };
  });
  afterAll(async () => {
    const [r] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(r?.broken).toBeNull();
    await db.drop();
  });
  beforeEach(reset);

  async function reset(): Promise<void> {
    now = T0;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await db.sql`UPDATE system_flags SET value = '{"locked": false}' WHERE key = 'telegram_lock'`;
    await db.sql`UPDATE agents SET status = 'active'`;
    await db.sql`UPDATE executions SET status = 'failed', error = 'test_reset' WHERE status IN ('queued', 'executing')`;
    await db.sql`UPDATE actions SET status = 'cancelled' WHERE status IN ('awaiting_approval', 'approved')`;
    await db.sql`UPDATE proposals SET status = 'rejected' WHERE status IN ('pending', 'approved')`;
    await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
  }

  async function card(actions: { type: string; params: unknown }[]) {
    const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 3600, budgetTokens: 1 });
    const r = await propose(db.sql, deps, { sessionId: s.id, caseId: null, what: 'Alex asks', why: 'Direct ask', recommend: 'Reply', actions });
    if (!r.ok) throw new Error(`propose failed: ${r.reason}`);
    return { proposalId: r.proposalId, session: s };
  }
  const hash8 = async (id: string) => (await getCard(db.sql, deps, id))?.renderedHash.slice(0, 8) ?? '';
  const approveVia = async (id: string, channel: 'telegram' | 'cli') => approve(db.sql, deps, { proposalId: id, renderedHash: await hash8(id), channel });
  const started = async (id: string) => Number((await db.sql`
    SELECT count(*)::int AS n FROM actions WHERE proposal_id = ${id} AND status IN ('executing', 'succeeded')`)[0]?.['n']);

  async function mkCase(state: string, consult: 'none' | 'pending' | 'answered' = 'none'): Promise<string> {
    const [c] = await db.sql<{ id: string }[]>`
      INSERT INTO cases (domain, thread_key, ask_hash, state, consult_status)
      VALUES ('synthetic', ${`sim:t:${randomBytes(4).toString('hex')}`}, '\\x01', ${state}, ${consult}) RETURNING id`;
    return c!.id;
  }
  const caseState = async (id: string) => (await db.sql<{ state: string; revision: number }[]>`
    SELECT state, revision FROM cases WHERE id = ${id}`)[0];

  // ─────────────── the soft pause ───────────────

  describe('/pause (soft)', () => {
    it('is not a halt for the gate: a pending card is approved and executed while paused', async () => {
      expect(await setPause(db.sql, { actor: 'owner:cli', reason: 'test' })).toEqual({ ok: true });
      expect(await controlLevel(db.sql)).toBe('soft');
      expect(await isHalted(db.sql, deps)).toBe(false);
      expect(await pgMeterStore(db.sql).halted()).toBe(false); // in-flight activations and owner sessions keep working
      const p = await card([send('during the pause')]);
      expect(await approveVia(p.proposalId, 'telegram')).toMatchObject({ ok: true });
      await runOutbox(db.sql, deps);
      expect(await started(p.proposalId)).toBe(1);
    });

    it('claims no activation while paused or halted; normalize, route and notify keep running', async () => {
      const filter = claimableTasks(orch);
      expect(await filter(TASKS)).toEqual(TASKS);
      await setPause(db.sql, { actor: 'owner:cli' });
      expect(await filter(TASKS)).toEqual(['normalize', 'route', 'notify', 'thread.close', 'lead.turn']);
      await setHalt(db.sql, { actor: 'owner:cli' });
      expect(await filter(TASKS)).toEqual(['normalize', 'route', 'notify']);
      // a queued propose waits: the worker never claims it
      await enqueue(db.sql, 'propose', { case_id: '00000000-0000-0000-0000-000000000000', revision: 0, writer_fallback: false });
      let ran = 0;
      expect(await drainJobs(db.sql, { handlers: { propose: async () => { ran++; } }, taskFilter: filter })).toBe(0);
      await clearHalt(db.sql, { actor: 'owner:cli' });
      expect(await drainJobs(db.sql, { handlers: { propose: async () => { ran++; } }, taskFilter: filter })).toBe(1);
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

    it('a deferred job keeps its attempts and waits', async () => {
      const id = await enqueue(db.sql, 'qread', { event_id: '00000000-0000-0000-0000-000000000000' });
      expect(await runOneJob(db.sql, { handlers: { qread: async () => { throw new DeferJobError('test', 60_000); } } })).toBe('retry');
      const [j] = await db.sql<{ status: string; attempts: number; last_error: string }[]>`SELECT status, attempts, last_error FROM jobs WHERE id = ${id}`;
      expect(j).toMatchObject({ status: 'queued', attempts: 0, last_error: 'deferred: test' });
    });
  });

  // ─────────────── halt → paused → restart (S-halt) ───────────────

  describe('cases across a halt', () => {
    it('a halt parks pre-proposal cases; the resume pauses them with one card; restart and close', async () => {
      await db.sql`UPDATE cases SET state = 'closed_silent' WHERE state NOT IN ('done', 'closed_silent')`;
      notified.length = 0;
      const drafting = await mkCase('drafting');
      const consulting = await mkCase('awaiting_consult', 'pending');
      const proposed = await mkCase('proposed');
      await setHalt(db.sql, { actor: 'owner:telegram' });
      expect(await syncControl(orch)).toBe(2);
      expect(await caseState(drafting)).toMatchObject({ state: 'halted' });
      expect(await caseState(consulting)).toMatchObject({ state: 'halted' });
      expect(await caseState(proposed)).toMatchObject({ state: 'proposed' }); // a card waits for the owner, as it is
      expect(await restartCase(orch, drafting, 'owner:cli')).toEqual({ ok: false, reason: 'halted' });
      expect(await syncControl(orch)).toBe(0);

      await clearHalt(db.sql, { actor: 'owner:cli' });
      expect(await syncControl(orch)).toBe(2);
      expect(notified).toEqual(['paused_cases']);
      expect(await syncControl(orch)).toBe(0); // idempotent: no second card
      expect(notified).toEqual(['paused_cases']);
      expect((await pausedCases(db.sql)).map((c) => c.id)).toEqual([drafting, consulting]);

      // the consult never answered, but the case has no project: no consult applies, so the CoS drafts
      expect(await restartCase(orch, drafting, 'owner:cli')).toEqual({ ok: true, state: 'drafting', revision: 1 });
      const [job] = await db.sql<{ task: string; payload: unknown }[]>`
        SELECT task, payload FROM jobs WHERE job_key = ${`case:${drafting}:cos:1`} AND status = 'queued'`;
      expect(job).toEqual({ task: 'cos.case', payload: { case_id: drafting, revision: 1 } });
      expect(await restartCase(orch, drafting, 'owner:cli')).toEqual({ ok: false, reason: 'state:drafting' });
      expect(await closeCase(orch, consulting, 'owner:telegram')).toEqual({ ok: true, state: 'closed_silent', revision: 0 });
      expect(await pausedCases(db.sql)).toEqual([]);
    });

    it('cancels a halted case\'s unanswered consult so the restart can ask again', async () => {
      const c = await mkCase('awaiting_consult', 'pending');
      const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1 });
      await db.sql`
        INSERT INTO agent_messages (tree_id, corr_id, kind, from_session, from_agent, to_agent, case_id, domain, hop_path, depth,
                                    deadline, body, status)
        VALUES (${s.treeId}, uuidv7(), 'consult.request', ${s.id}, 'cos', 'pl:runtime', ${c}, 'synthetic', ARRAY['cos'], 1, now(),
                '{}', 'open')`;
      expect(await cancelCaseConsults(db.sql, c, 'orch:halt')).toBe(1);
      expect(await cancelCaseConsults(db.sql, c, 'orch:halt')).toBe(0);
    });
  });

  // ─────────────── agent pause ───────────────

  describe('agent pause', () => {
    it('no session opens for a paused agent, and its step defers instead of failing', async () => {
      expect(await setAgentStatus(db.sql, 'qreader', 'paused', 'owner:cli')).toBe(true);
      await expect(openSession(db.sql, deps, { agentId: 'qreader', domain: 'synthetic', originChannel: 'event', ttlSeconds: 60,
        budgetTokens: 1 })).rejects.toThrow(/agent not active/);
      let called = false;
      await expect(runStep(orch, { agent: 'qreader', runtime: 'step', triggerKind: 'event', triggerRef: '00000000-0000-0000-0000-000000000001',
        treeId: '00000000-0000-0000-0000-000000000001', caseId: null, domain: 'synthetic', budgetTokens: 1, manifest: {} },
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
      expect(await approveVia(p.proposalId, 'cli')).toMatchObject({ ok: true });
      const child = await openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'consult', parentId: p.session.id,
        ttlSeconds: 600, budgetTokens: 1 });
      expect(await revokeSession(db.sql, p.session.id, 'owner:cli')).toBe(2); // the session and its callee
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

    it('the Telegram lock: Telegram approvals not yet started are revoked, new ones refused; the CLI still works', async () => {
      const viaTg = await card([send('approved from telegram')]);
      const viaCli = await card([send('approved from the cli')]);
      expect(await approveVia(viaTg.proposalId, 'telegram')).toMatchObject({ ok: true });
      expect(await approveVia(viaCli.proposalId, 'cli')).toMatchObject({ ok: true });
      const pending = await card([send('pending at the lock')]);
      expect(await setTelegramLock(db.sql, { actor: 'owner:cli' })).toEqual({ revoked: [viaTg.proposalId] });
      expect(await telegramLocked(db.sql)).toBe(true);
      expect(await approveVia(pending.proposalId, 'telegram')).toEqual({ ok: false, reason: 'telegram_locked' });
      await runOutbox(db.sql, deps);
      expect(await started(viaTg.proposalId)).toBe(0);
      expect(await started(viaCli.proposalId)).toBe(1);
      expect(await approveVia(pending.proposalId, 'cli')).toMatchObject({ ok: true });
      await clearTelegramLock(db.sql, { actor: 'owner:cli' });
      expect(await telegramLocked(db.sql)).toBe(false);
    });
  });

  // ─────────────── the CLI ───────────────

  describe('sbrain revoke | agent | pause | case | telegram', () => {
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
        expect(await runControl(['telegram', 'lock', 'phone', 'lost'], db.sql, io, o)).toBe(0);
        expect(await telegramLocked(db.sql)).toBe(true);
        expect(await runControl(['telegram', 'unlock'], db.sql, io, o)).toBe(0);
        await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
                     VALUES ('tg-cli', 'telegram_user', '2', 'personal', ARRAY['in'], 'active', 'owner')`;
        expect(await runControl(['revoke', 'source', 'tg-cli'], db.sql, io, o)).toBe(0);
        expect(existsSync(session)).toBe(false); // the credential the CLI knows is destroyed
        const p = await card([noteA(1)]);
        const a = await approveVia(p.proposalId, 'cli');
        if (!a.ok) throw new Error(a.reason);
        expect(await runControl(['revoke', 'approval', a.approvalId], db.sql, io, o)).toBe(0);
        expect(await runControl(['revoke', 'approval', a.approvalId], db.sql, io, o)).toBe(1);
        expect(await runControl(['revoke', 'tree', p.session.treeId], db.sql, io, o)).toBe(0);
        expect(await runControl(['case', 'list'], db.sql, io, o)).toBe(0);
        expect(await runControl(['revoke', 'approval', 'not-a-uuid'], db.sql, io, o)).toBe(64);
        expect(await runControl(['case', 'restart'], db.sql, io, o)).toBe(64);
        expect(await runControl(['revoke', 'everything', 'x'], db.sql, io, o)).toBe(64);
        expect(out.join('\n')).toMatch(/paused: no new activation starts/);
        expect(out.join('\n')).toMatch(/Telegram locked/);
        expect(out.join('\n')).toMatch(/deleted the Telegram session file/);
        const events = (await db.sql<{ event: string }[]>`SELECT event FROM audit_log ORDER BY seq`).map((e) => e.event);
        for (const e of ['system.pause', 'system.unpause', 'agent.pause', 'agent.resume', 'telegram.lock', 'telegram.unlock',
          'source.revoke', 'approval.revoke', 'session.revoke_tree']) expect(events).toContain(e);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // ─────────────── property ───────────────

  type Op =
    | { op: 'run'; limit: number }
    | { op: 'revokeApproval' }
    | { op: 'revokeSession' }
    | { op: 'revokeTree' }
    | { op: 'halt' }
    | { op: 'telegramLock' }
    | { op: 'pause' };

  const arbOp: fc.Arbitrary<Op> = fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: 1, max: 3 }).map((limit) => ({ op: 'run' as const, limit })) },
    ...(['revokeApproval', 'revokeSession', 'revokeTree', 'halt', 'telegramLock', 'pause'] as const)
      .map((op) => ({ weight: 1, arbitrary: fc.constant({ op }) })),
  );

  it('property: after any revoke (approval, session, tree, halt, Telegram lock) nothing authorized through it executes; a pause kills nothing', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.constantFrom('telegram' as const, 'cli' as const),
        fc.array(arbOp, { minLength: 1, maxLength: 8 }), async (size, channel, ops) => {
          await reset();
          const tag = randomBytes(4).toString('hex');
          const p = await card(Array.from({ length: size }, (_, i) => (i === size - 1 ? send(`prop ${tag}`) : noteA(i))));
          const a = await approveVia(p.proposalId, channel);
          if (!a.ok) throw new Error(a.reason);
          let killedAt: number | null = null;
          let paused = false;
          for (const o of ops) {
            const before = await started(p.proposalId);
            switch (o.op) {
              case 'run':
                await runOutbox(db.sql, deps, o.limit);
                break;
              case 'revokeApproval':
                if (await revokeApproval(db.sql, a.approvalId, 'owner:cli')) killedAt ??= before;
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
              case 'telegramLock':
                await setTelegramLock(db.sql, { actor: 'owner:cli' });
                if (channel === 'telegram' && before < size) killedAt ??= before;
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
            SELECT count(*)::int AS n FROM approval_uses u JOIN actions x ON x.id = u.action_id WHERE x.proposal_id = ${p.proposalId}`;
          expect(ran[0]?.n).toBe(await started(p.proposalId));
        }),
      { numRuns: 40 },
    );
  }, 180_000);
});
