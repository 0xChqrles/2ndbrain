// Action Gateway tests (issue #6). Halt and the outbox's at-most-once rule are reliability invariants, zero-tolerance
// (AGENTS.md). The evaluator's halt and schema properties are pure; the rest runs only with SBRAIN_TEST_DATABASE_URL
// (see README "Development").

import fc from 'fast-check';
import { z } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import {
  approve,
  expirePending,
  getCard,
  openSession,
  propose,
  reconcileStuck,
  reject,
  revokeApproval,
  runOutbox,
  type GateDeps,
} from '../src/gate/gateway.js';
import { evaluate, type EvalCtx, type EvalSession } from '../src/gate/policy.js';
import { NotSentError, type ActionSpec } from '../src/gate/registry.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const T0 = new Date('2026-12-01T09:00:00Z');
const H = 3_600_000;

let now = T0;
const executorCalls: string[] = [];

const Flaky = z.strictObject({ mode: z.enum(['ok', 'ambiguous', 'not_sent']) });
const flaky: ActionSpec<z.infer<typeof Flaky>> = {
  type: 'test.flaky',
  version: 1,
  tier: 'R1',
  schema: Flaky,
  determining: { mode: 'determined' },
  derive: () => ({ recipients: [], newRecipient: false, urls: [], mentions: [] }),
  render: (p) => [`flaky ${p.mode}`],
  async execute(p) {
    executorCalls.push(p.mode);
    if (p.mode === 'ambiguous') throw new Error('timeout after send?');
    if (p.mode === 'not_sent') throw new NotSentError('refused');
    return { externalRef: 'flaky:1', result: null };
  },
};

const registry = m0Registry().register(flaky);
const deps: GateDeps = {
  registry,
  timeZone: 'Europe/Paris',
  now: () => now,
  roleActions: { cos: ['chat.send', 'commitment.record', 'test.flaky'], qreader: [] },
};

const send = (text = 'Done, merged this morning.', channel = 'general') => ({
  type: 'chat.send',
  params: { channel, thread_key: 'sim:general:42', text },
});
const commit = { type: 'commitment.record', params: { side: 'me', text: 'Review the RFC', due_at: '2026-12-04T17:00:00Z', thread_key: null } };

// Halt, then schema, for any action (moved here from the deleted policy property tests, D-250). Halt is checked before
// the registry, so even an unknown type or garbage params read `halted`; without halt, unregistered types and params
// that fail the schema are always denied. The halt property is a propose-phase one: executeOne always evaluates with
// `halted: false` and enforces halt itself with `isHalted` before the evaluator, which the DB test "halt blocks
// proposing, approving and executing" pins (D-255).
describe('policy evaluator: halt and schema deny', () => {
  const reg = m0Registry();
  const HALT_CONTROL = ['system.halt', 'system.pause', 'system.resume'];
  const session: EvalSession = { id: 's', domain: 'synthetic', allowedActions: reg.types(), expiresAt: new Date(T0.getTime() + H), closedAt: null, revokedAt: null };
  const ctx = (halted: boolean, phase: 'propose' | 'execute'): EvalCtx =>
    ({ now: T0, halted, inProposal: true, phase, limitsOk: true, domain: 'synthetic', knownRecipients: new Set(['chat:general']) });
  const arbAction = fc.oneof(
    fc.record({
      type: fc.constant('chat.send'),
      params: fc.record({ channel: fc.constantFrom('general', 'BAD NAME'), thread_key: fc.constantFrom(null, 't'), text: fc.string({ maxLength: 40 }) }),
    }),
    fc.record({
      type: fc.constant('commitment.record'),
      params: fc.record({ side: fc.constantFrom('me', 'them', 'x'), text: fc.string({ maxLength: 20 }), due_at: fc.constant(null), thread_key: fc.constant(null) }),
    }),
    fc.record({ type: fc.oneof(fc.constantFrom(...reg.types()), fc.string({ maxLength: 20 })), params: fc.anything() }),
  ).filter((a) => !HALT_CONTROL.includes(a.type));
  const arbPhase = fc.constantFrom('propose' as const, 'execute' as const);

  it('denies every action proposed while halted, whatever its type or params', () => {
    fc.assert(
      fc.property(arbAction, (a) => {
        expect(evaluate(reg, session, a, ctx(true, 'propose'))).toMatchObject({ kind: 'deny', reason: 'halted' });
      }),
      { numRuns: 2000 },
    );
  });

  it('denies unregistered types and params that fail the schema; everything else gets past both', () => {
    fc.assert(
      fc.property(arbAction, arbPhase, (a, phase) => {
        const r = evaluate(reg, session, a, ctx(false, phase));
        const spec = reg.get(a.type);
        if (!spec) expect(r).toMatchObject({ kind: 'deny', reason: 'unknown_action' });
        else if (!spec.schema.safeParse(a.params).success) expect(r).toMatchObject({ kind: 'deny', reason: 'schema' });
        else expect(['halted', 'unknown_action', 'schema']).not.toContain(r.reason);
        expect(r.trace.length).toBeGreaterThan(0);
      }),
      { numRuns: 2000 },
    );
  });
});

describe.skipIf(!TEST_DB_URL)('gate (live database)', () => {
  let db: FreshDb;

  beforeAll(async () => {
    db = await freshDb();
    const def = { charter: 'test' };
    for (const [id, role] of [['cos', 'cos'], ['qreader', 'qreader']] as const) {
      await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES (${id}, ${role}, 'step', ${db.sql.json(def)}, ${'0'.repeat(64)})`;
    }
    await db.sql`INSERT INTO known_recipients (recipient, via) VALUES ('chat:general', 'seed')`;
  });
  afterAll(async () => {
    const [{ broken } = { broken: 'x' }] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(broken).toBeNull(); // the audit chain stays intact through every test
    await db.drop();
  });
  beforeEach(async () => {
    now = T0;
    executorCalls.length = 0;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    // Each test starts with an empty outbox, whatever the previous one left behind.
    await db.sql`UPDATE executions SET status = 'failed', error = 'test_reset' WHERE status IN ('queued', 'executing')`;
  });

  const cos = () => openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 100_000 });
  const card = (actions: { type: string; params: unknown }[], caseId: string | null = null) =>
    cos().then((s) => propose(db.sql, deps, { sessionId: s.id, caseId, what: 'Alex asks if the fix shipped', why: 'Direct question, due today', recommend: 'Reply yes', actions }));
  const prefix = async (proposalId: string) => (await getCard(db.sql, deps, proposalId))?.renderedHash.slice(0, 8) ?? '';
  const sentCount = async () => Number((await db.sql`SELECT count(*)::int AS n FROM sim_outbox`)[0]?.['n']);

  it('main path: propose → approve from Telegram → execute once, in order', async () => {
    const p = await card([send(), commit]);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.decision).toBe('needs_approval');
    expect(p.cardText).toContain('1. Send to #general (in thread):\n> Done, merged this morning.');
    expect(p.cardText).toContain('2. Record commitment (you owe, due Fri, 4 Dec 2026, 18:00 (Europe/Paris)):');
    const before = await sentCount();

    const a = await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: await prefix(p.proposalId), channel: 'telegram' });
    expect(a).toMatchObject({ ok: true });
    const out = await runOutbox(db.sql, deps);
    expect(out.map((o) => o.status)).toEqual(['succeeded', 'succeeded']);
    expect(await sentCount()).toBe(before + 1);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    const uses = await db.sql`SELECT count(*)::int AS n FROM approval_uses u JOIN actions a ON a.id = u.action_id WHERE a.proposal_id = ${p.proposalId}`;
    expect(uses[0]?.['n']).toBe(2);
  });

  it('an approval is single-use: a re-queued execution never sends twice', async () => {
    const p = await card([send('single use')]);
    if (!p.ok) throw new Error('propose failed');
    await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: await prefix(p.proposalId), channel: 'cli' });
    await runOutbox(db.sql, deps);
    const before = await sentCount();
    await db.sql`UPDATE executions SET status = 'queued' WHERE action_id IN (SELECT id FROM actions WHERE proposal_id = ${p.proposalId})`;
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'failed', reason: 'approval_already_used' }]);
    expect(await sentCount()).toBe(before);
  });

  it('refuses a stale card and a second approval', async () => {
    const p = await card([send('stale')]);
    if (!p.ok) throw new Error('propose failed');
    expect(await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: 'deadbeef', channel: 'telegram' }))
      .toMatchObject({ ok: false, reason: 'stale_card' });
    const h = await prefix(p.proposalId);
    expect(await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: h, channel: 'telegram' })).toMatchObject({ ok: true });
    expect(await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: h, channel: 'telegram' }))
      .toMatchObject({ ok: false, reason: 'status:approved' });
  });

  it('params changed after approval → nothing is sent', async () => {
    const p = await card([send('original')]);
    if (!p.ok) throw new Error('propose failed');
    await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: await prefix(p.proposalId), channel: 'telegram' });
    await db.sql`UPDATE actions SET params = jsonb_set(params, '{text}', '"tampered"') WHERE proposal_id = ${p.proposalId}`;
    const before = await sentCount();
    const out = await runOutbox(db.sql, deps);
    expect(out).toEqual([{ actionId: expect.any(String), status: 'failed', reason: 'action_hash_mismatch' }]);
    expect(await sentCount()).toBe(before);
    const [row] = await db.sql`SELECT status FROM proposals WHERE id = ${p.proposalId}`;
    expect(row?.['status']).toBe('invalidated');
  });

  it('a first message to a new recipient needs the CLI or the app, never Telegram', async () => {
    const p = await card([send('hello', 'random')]);
    if (!p.ok) throw new Error('propose failed');
    expect(p.decision).toBe('needs_step_up');
    expect(p.cardText).toContain('⚠ new recipient: chat:random');
    const h = await prefix(p.proposalId);
    expect(await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: h, channel: 'telegram' }))
      .toMatchObject({ ok: false, reason: 'needs_strong_confirmation' });
    expect(await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: h, channel: 'cli' })).toMatchObject({ ok: true });
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['succeeded']);
    const known = await db.sql`SELECT via FROM known_recipients WHERE recipient = 'chat:random'`;
    expect(known[0]?.['via']).toBe('approved_send');
  });

  it('halt blocks proposing, approving and executing', async () => {
    const p = await card([send('before halt')]);
    if (!p.ok) throw new Error('propose failed');
    const h = await prefix(p.proposalId);
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    expect(await card([send('during halt')])).toMatchObject({ ok: false, denied: [{ seq: 0, reason: 'halted' }] });
    expect(await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: h, channel: 'telegram' }))
      .toMatchObject({ ok: false, reason: 'halted' });
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: h, channel: 'telegram' });
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    const before = await sentCount();
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'skipped', reason: 'halted' }]);
    expect(await sentCount()).toBe(before);
    // A pause (`soft`, §9.8, D-196) is not a halt: an approved card still executes.
    await db.sql`UPDATE system_flags SET value = '{"level": "soft"}' WHERE key = 'halt'`;
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['succeeded']);
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  it('expired approvals and revoked approvals never execute', async () => {
    const p1 = await card([send('expires')]);
    const p2 = await card([send('revoked')]);
    if (!p1.ok || !p2.ok) throw new Error('propose failed');
    await approve(db.sql, deps, { proposalId: p1.proposalId, renderedHash: await prefix(p1.proposalId), channel: 'telegram' });
    const a2 = await approve(db.sql, deps, { proposalId: p2.proposalId, renderedHash: await prefix(p2.proposalId), channel: 'telegram' });
    if (!a2.ok) throw new Error('approve failed');
    expect(await revokeApproval(db.sql, a2.approvalId, 'owner:cli')).toBe(true);
    now = new Date(T0.getTime() + 25 * H); // R2 approvals last 24 h
    const before = await sentCount();
    const out = await runOutbox(db.sql, deps);
    expect(out.map((o) => (o.status === 'succeeded' ? 'ok' : o.reason))).toEqual(['approval_expired']);
    expect(await sentCount()).toBe(before);
  });

  it('pending proposals expire; an expired card cannot be approved', async () => {
    const p = await card([send('ttl')]);
    if (!p.ok) throw new Error('propose failed');
    now = new Date(T0.getTime() + 49 * H); // R2 without respond_by: 48 h
    expect(await expirePending(db.sql, deps)).toContain(p.proposalId);
    expect(await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: await prefix(p.proposalId), channel: 'cli' }))
      .toMatchObject({ ok: false, reason: 'status:expired' });
  });

  it('denies what the role may not do, unknown actions and bad params', async () => {
    const q = await openSession(db.sql, deps, { agentId: 'qreader', domain: 'synthetic', originChannel: 'event', ttlSeconds: 60, budgetTokens: 1 });
    const base = { sessionId: q.id, caseId: null, what: 'w', why: 'y', recommend: 'r' };
    expect(await propose(db.sql, deps, { ...base, actions: [send()] })).toMatchObject({ ok: false, denied: [{ reason: 'not_in_role_profile' }] });
    const s = await cos();
    const cbase = { ...base, sessionId: s.id };
    expect(await propose(db.sql, deps, { ...cbase, actions: [{ type: 'repo.merge', params: {} }] }))
      .toMatchObject({ ok: false, denied: [{ reason: 'unknown_action' }] });
    expect(await propose(db.sql, deps, { ...cbase, actions: [{ type: 'chat.send', params: { channel: 'general', text: 'x', extra: 1 } }] }))
      .toMatchObject({ ok: false, denied: [{ reason: 'schema' }] });
    const other = await openSession(db.sql, deps, { agentId: 'cos', domain: 'personal', originChannel: 'event', ttlSeconds: 60, budgetTokens: 1 });
    expect(await propose(db.sql, deps, { ...base, sessionId: other.id, actions: [send()] }))
      .toMatchObject({ ok: false, denied: [{ reason: 'no_executor_for_domain' }] });
    now = new Date(T0.getTime() + H);
    expect(await propose(db.sql, deps, { ...cbase, actions: [send()] })).toMatchObject({ ok: false, denied: [{ reason: 'session_invalid' }] });
  });

  it('a crash re-run of the same case revision returns the same pending card', async () => {
    const [c] = await db.sql<{ id: string }[]>`INSERT INTO cases (domain, thread_key, ask_hash) VALUES ('synthetic', 'dedup', '\\x01') RETURNING id`;
    const a = await card([send('dedup')], c?.id ?? null);
    const b = await card([send('dedup, second try')], c?.id ?? null);
    if (!a.ok || !b.ok) throw new Error('propose failed');
    expect(b.deduped).toBe(true);
    expect(b.proposalId).toBe(a.proposalId);
    expect(await reject(db.sql, deps, { proposalId: a.proposalId, channel: 'telegram' })).toBe(true);
    const c2 = await card([send('after reject')], c?.id ?? null);
    expect(c2).toMatchObject({ ok: true, deduped: false });
  });

  it('ambiguous failures go unknown and are never retried; a failed member aborts the rest of the bundle', async () => {
    const p = await card([{ type: 'test.flaky', params: { mode: 'ambiguous' } }, send('after flaky')]);
    if (!p.ok) throw new Error('propose failed');
    await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: await prefix(p.proposalId), channel: 'cli' });
    const out = await runOutbox(db.sql, deps);
    expect(out.map((o) => o.status)).toEqual(['unknown', 'failed']);
    expect(out[1]).toMatchObject({ reason: 'bundle_aborted' });
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(executorCalls).toEqual(['ambiguous']);

    const q = await card([{ type: 'test.flaky', params: { mode: 'not_sent' } }]);
    if (!q.ok) throw new Error('propose failed');
    await approve(db.sql, deps, { proposalId: q.proposalId, renderedHash: await prefix(q.proposalId), channel: 'cli' });
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'failed', reason: 'not_sent' }]);
  });

  it('a crash between claim and send is reconciled, never re-sent', async () => {
    const p = await card([send('crash')]);
    if (!p.ok) throw new Error('propose failed');
    await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: await prefix(p.proposalId), channel: 'telegram' });
    // Simulate a crash right after the claim: the execution is `executing` and nothing was sent.
    await db.sql`UPDATE executions SET status = 'executing', started_at = ${T0} WHERE action_id IN (SELECT id FROM actions WHERE proposal_id = ${p.proposalId})`;
    now = new Date(T0.getTime() + 10 * 60_000);
    const before = await sentCount();
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(await reconcileStuck(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'failed', reason: 'reconcile:not_sent' }]);
    expect(await sentCount()).toBe(before);
  });

  it('the audit log is append-only and its chain holds under 20 concurrent writers', async () => {
    await db.sql`INSERT INTO audit_log (actor, event) VALUES ('t', 'probe')`;
    await expect(db.sql`UPDATE audit_log SET actor = 'x'`).rejects.toThrow(/append-only/);
    await expect(db.sql`DELETE FROM audit_log`).rejects.toThrow(/append-only/);
    await Promise.all(Array.from({ length: 20 }, (_, i) => db.sql`INSERT INTO audit_log (actor, event) VALUES ('t', ${`c${i}`})`));
    const [r] = await db.sql<{ broken: string | null; gaps: number }[]>`
      SELECT audit_verify()::text AS broken,
             (SELECT count(*)::int FROM (SELECT seq - lag(seq) OVER (ORDER BY seq) AS d FROM audit_log) x WHERE d <> 1) AS gaps`;
    expect(r).toEqual({ broken: null, gaps: 0 });
  });
});
