// Action Gateway tests (issue #6). Halt and the outbox's at-most-once rule are reliability invariants, zero-tolerance
// (AGENTS.md). The evaluator's halt and schema properties are pure; the rest runs only with SBRAIN_TEST_DATABASE_URL
// (see README "Development").

import fc from 'fast-check';
import { z } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, propose, reconcileStuck, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import { clearHalt, setHalt } from '../src/gate/halt.js';
import { evaluate, type EvalCtx, type EvalSession } from '../src/gate/policy.js';
import { NotSentError, type ActionSpec } from '../src/gate/registry.js';
import { drafting } from './support/drafts.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const T0 = new Date('2026-12-01T09:00:00Z');
const H = 3_600_000;

let now = T0;
const executorCalls: string[] = [];

const Flaky = z.strictObject({ mode: z.enum(['ok', 'ambiguous', 'not_sent']) });
const flaky: ActionSpec<z.infer<typeof Flaky>> = {
  type: 'test.flaky',
  version: 1,
  schema: Flaky,
  derive: () => ({ recipients: [], urls: [], mentions: [] }),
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
  const session: EvalSession = { id: 's', closedAt: null, revokedAt: null };
  const ctx = (halted: boolean, phase: 'propose' | 'execute'): EvalCtx => ({ now: T0, halted, phase, domain: 'synthetic' });
  const arbAction = fc.oneof(
    fc.record({
      type: fc.constant('chat.send'),
      params: fc.record({ channel: fc.constantFrom('general', 'BAD NAME'), thread_key: fc.constantFrom(null, 't'), text: fc.string({ maxLength: 40 }),
        draft_id: fc.constantFrom('00000000-0000-4000-8000-00000000d0af', 'not-a-draft') }),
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
        else expect(r).toMatchObject({ kind: 'allow' }); // no capability, tier or recipient floor after it (D-256)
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
  });
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    now = T0;
    executorCalls.length = 0;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    // Each test starts with an empty outbox, whatever the previous one left behind.
    await db.sql`UPDATE executions SET status = 'failed', error = 'test_reset' WHERE status IN ('queued', 'executing')`;
  });

  /** propose, each message to a person given its Writer draft (D-334). */
  const prop = async (input: Parameters<typeof propose>[2]) =>
    propose(db.sql, deps, { ...input, actions: await drafting(db.sql, input.sessionId, input.actions) });
  const cos = () => openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event' });
  const sentCount = async () => Number((await db.sql`SELECT count(*)::int AS n FROM sim_outbox`)[0]?.['n']);
  const card = (actions: { type: string; params: unknown }[]) =>
    cos().then((s) => prop({ sessionId: s.id, what: 'Alex asks if the fix shipped',
      why: 'Direct question, due today', recommend: 'Reply yes', actions }));

  it('main path: propose → queued at once → execute once, in order (no approval cards, D-318)', async () => {
    const p = await card([send(), commit]);
    if (!p.ok) throw new Error('propose failed');
    expect(p.decision).toBe('allow');
    expect(p.cardText).toContain('1. Send to #general (in thread):\n> Done, merged this morning.');
    expect(p.cardText).toContain('2. Record commitment (you owe, due Fri, 4 Dec 2026, 18:00 (Europe/Paris)):');
    const before = await sentCount();
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['succeeded', 'succeeded']);
    expect(await sentCount()).toBe(before + 1);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
  });

  it('a message to a person without its Writer draft, or whose text is not the draft\'s, is never sent (D-334)', async () => {
    const s = await cos();
    const bare = { sessionId: s.id, what: 'w', why: 'y', recommend: 'r' };
    expect(await propose(db.sql, deps, { ...bare, actions: [send('no draft')] }))
      .toMatchObject({ ok: false, denied: [{ seq: 0, reason: 'schema' }] });
    const [drafted] = await drafting(db.sql, s.id, [send('the draft')]);
    const p = await propose(db.sql, deps, { ...bare, actions: [{ ...drafted!, params: { ...drafted!.params, text: 'the draft, edited' } }] });
    if (!p.ok) throw new Error('propose failed');
    const before = await sentCount();
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: p.actionIds[0], status: 'failed', reason: 'not_sent' }]);
    expect(await sentCount()).toBe(before);
  });

  it('a first message to a recipient never addressed before runs like any other (D-256)', async () => {
    const p = await card([send('hello', 'random')]);
    if (!p.ok) throw new Error('propose failed');
    expect(p.cardText).not.toMatch(/new recipient|CLI/);
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['succeeded']);
    const [row] = await db.sql<{ decision: string; trace: string }[]>`
      SELECT decision, decision_trace::text AS trace FROM actions WHERE proposal_id = ${p.proposalId}`;
    expect(row?.decision).toBe('allow');
    expect(row?.trace).not.toMatch(/capability|floor|limits/);
  });

  it('halt blocks proposing and executing; a pause does not', async () => {
    const p = await card([send('before halt')]);
    if (!p.ok) throw new Error('propose failed');
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    expect(await card([send('during halt')])).toMatchObject({ ok: false, denied: [{ seq: 0, reason: 'halted' }] });
    const before = await sentCount();
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'skipped', reason: 'halted' }]);
    expect(await sentCount()).toBe(before);
    // A pause (`soft`, §9.8, D-196) is not a halt: a queued action still executes.
    await db.sql`UPDATE system_flags SET value = '{"level": "soft"}' WHERE key = 'halt'`;
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['succeeded']);
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  it('any role may propose (no capability set); unknown actions, bad params and an unavailable executor are denied', async () => {
    const q = await openSession(db.sql, deps, { agentId: 'qreader', domain: 'synthetic', originChannel: 'event' });
    const base = { sessionId: q.id, what: 'w', why: 'y', recommend: 'r' };
    expect(await prop({ ...base, actions: [send('from the qreader')] }))
      .toMatchObject({ ok: true, decision: 'allow', status: 'approved' });
    const s = await cos();
    const cbase = { ...base, sessionId: s.id };
    expect(await prop({ ...cbase, actions: [{ type: 'repo.merge', params: {} }] }))
      .toMatchObject({ ok: false, denied: [{ reason: 'unknown_action' }] });
    expect(await prop({ ...cbase, actions: [{ type: 'chat.send', params: { channel: 'general', text: 'x', extra: 1 } }] }))
      .toMatchObject({ ok: false, denied: [{ reason: 'schema' }] });
    const other = await openSession(db.sql, deps, { agentId: 'cos', domain: 'personal', originChannel: 'event' });
    expect(await prop({ ...base, sessionId: other.id, actions: [send()] }))
      .toMatchObject({ ok: false, denied: [{ reason: 'no_executor_for_domain' }] });
    // No expiry (D-317): a day later the session still proposes; only its close makes it invalid.
    now = new Date(T0.getTime() + 25 * H);
    expect(await prop({ ...cbase, actions: [send()] })).not.toMatchObject({ denied: [{ reason: 'session_invalid' }] });
    const closed = await cos();
    await db.sql`UPDATE sessions SET closed_at = now() WHERE id = ${closed.id}`;
    expect(await prop({ ...base, sessionId: closed.id, actions: [send()] }))
      .toMatchObject({ ok: false, denied: [{ reason: 'session_invalid' }] });
  });

  it('a failed member aborts the rest of the bundle', async () => {
    const p = await card([{ type: 'test.flaky', params: { mode: 'ambiguous' } }, send('after flaky')]);
    if (!p.ok) throw new Error('propose failed');
    const out = await runOutbox(db.sql, deps);
    expect(out.map((o) => o.status)).toEqual(['unknown', 'failed']);
    expect(out[1]).toMatchObject({ reason: 'bundle_aborted' });
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(executorCalls).toEqual(['ambiguous']);
  });

  it('a crash between claim and send is reconciled, never re-sent', async () => {
    const p = await card([send('crash')]);
    if (!p.ok) throw new Error('propose failed');
    // Simulate a crash right after the claim: the execution is `executing` and nothing was sent.
    await db.sql`UPDATE executions SET status = 'executing', started_at = ${T0} WHERE action_id IN (SELECT id FROM actions WHERE proposal_id = ${p.proposalId})`;
    now = new Date(T0.getTime() + 10 * 60_000);
    const before = await sentCount();
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(await reconcileStuck(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'failed', reason: 'reconcile:not_sent' }]);
    expect(await sentCount()).toBe(before);
  });

  // ── auto-execution (D-241, D-258): the default path, at most once without an approval ──
  const auto = (actions: { type: string; params: unknown }[], o: { idem?: string } = {}) =>
    cos().then((s) => prop({ sessionId: s.id, what: 'Alex asks if the fix shipped',
      why: 'Direct question', recommend: 'Reply yes', actions, ...(o.idem === undefined ? {} : { idem: o.idem }) }));
  const execs = (proposalId: string) => db.sql<{ authorization_kind: string; status: string; error: string | null }[]>`
    SELECT x.authorization_kind, x.status, x.error FROM executions x JOIN actions a ON a.id = x.action_id
    WHERE a.proposal_id = ${proposalId} ORDER BY a.seq`;

  it('auto: propose queues every member at once; the outbox runs them once, in order, with no approval', async () => {
    const before = await sentCount();
    const p = await auto([send('auto reply'), commit]);
    if (!p.ok) throw new Error('propose failed');
    expect(p).toMatchObject({ decision: 'allow', status: 'approved', deduped: false });
    expect(p.actionIds).toHaveLength(2);
    expect(await execs(p.proposalId)).toEqual([
      { authorization_kind: 'auto', status: 'queued', error: null },
      { authorization_kind: 'auto', status: 'queued', error: null }]);
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['succeeded', 'succeeded']);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(await sentCount()).toBe(before + 1);
    // A row put back to `queued` by mistake still sends once: the idem key is the provider's dedup key.
    await db.sql`UPDATE executions SET status = 'queued' WHERE action_id = ${p.actionIds[0] ?? null}`;
    await db.sql`UPDATE actions SET status = 'approved' WHERE id = ${p.actionIds[0] ?? null}`;
    await runOutbox(db.sql, deps);
    expect(await sentCount()).toBe(before + 1);
    const [e] = await db.sql`SELECT payload FROM audit_log WHERE event = 'proposal.create' AND ref = ${p.proposalId}`;
    expect(e?.['payload']).toMatchObject({ decision: 'allow', mode: 'auto' });
  });

  it('auto: a crash re-run with the same idem returns the same proposal and keys; a dead one is never re-queued', async () => {
    const a = await auto([send('auto dedup')], { idem: 'auto-dedup' });
    const b = await auto([send('auto dedup')], { idem: 'auto-dedup' });
    if (!a.ok || !b.ok) throw new Error('propose failed');
    expect(b).toMatchObject({ deduped: true, proposalId: a.proposalId, status: 'approved', actionIds: a.actionIds });
    expect(await db.sql`SELECT DISTINCT a.proposal_id FROM actions a WHERE a.params->>'text' = 'auto dedup'`).toHaveLength(1);
    // The halt cancels it before it runs (G6); the same call made again finds it, dead, and queues nothing.
    await setHalt(db.sql, { actor: 'owner:cli' });
    await clearHalt(db.sql, { actor: 'owner:cli' });
    const again = await auto([send('auto dedup')], { idem: 'auto-dedup' });
    expect(again).toMatchObject({ ok: true, deduped: true, proposalId: a.proposalId, status: 'invalidated' });
    const before = await sentCount();
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(await sentCount()).toBe(before);
  });

  it('auto: the caller\'s idem dedups a resubmission outside a case; another idem is another action', async () => {
    const a = await auto([send('submitted')], { idem: 'reply-1' });
    const b = await auto([send('submitted')], { idem: 'reply-1' });
    const c = await auto([send('submitted')], { idem: 'reply-2' });
    if (!a.ok || !b.ok || !c.ok) throw new Error('propose failed');
    expect(b).toMatchObject({ deduped: true, proposalId: a.proposalId });
    expect(c).toMatchObject({ deduped: false });
    expect(c.proposalId).not.toBe(a.proposalId);
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['succeeded', 'succeeded']);
    expect(await auto([send('submitted')], { idem: 'x'.repeat(201) })).toMatchObject({ ok: false, reason: 'idem' });
  });

  it('halt cancels queued auto members (G6): they never run, then or after the resume', async () => {
    const p = await auto([send('queued before the halt'), commit]);
    if (!p.ok) throw new Error('propose failed');
    const before = await sentCount();
    const { revoked } = await setHalt(db.sql, { actor: 'owner:cli', reason: 'test' });
    expect(revoked).toContain(p.proposalId);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(await execs(p.proposalId)).toEqual([
      { authorization_kind: 'auto', status: 'failed', error: 'cancelled:halted' },
      { authorization_kind: 'auto', status: 'failed', error: 'cancelled:halted' }]);
    expect(await db.sql`SELECT status FROM actions WHERE proposal_id = ${p.proposalId}`).toEqual([{ status: 'cancelled' }, { status: 'cancelled' }]);
    await clearHalt(db.sql, { actor: 'owner:cli' });
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(await sentCount()).toBe(before);
    expect(await db.sql`SELECT 1 FROM commitments WHERE text = 'Review the RFC' AND idem_key IN
      (SELECT idem_key FROM executions WHERE action_id = ${p.actionIds[1] ?? null})`).toHaveLength(0);
  });

  it('auto: an ambiguous failure goes unknown and is never retried; a provable not-sent fails', async () => {
    const p = await auto([{ type: 'test.flaky', params: { mode: 'ambiguous' } }]);
    if (!p.ok) throw new Error('propose failed');
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'unknown', reason: 'ambiguous_failure' }]);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(await reconcileStuck(db.sql, deps)).toEqual([]); // no reconcile for the type: it stays unknown, never re-run
    expect(executorCalls).toEqual(['ambiguous']);
    const q = await auto([{ type: 'test.flaky', params: { mode: 'not_sent' } }]);
    if (!q.ok) throw new Error('propose failed');
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'failed', reason: 'not_sent' }]);
  });

  it('the audit log takes 20 concurrent writers, each row with its own seq and time (no chain, D-323)', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => db.sql`INSERT INTO audit_log (actor, event) VALUES ('t', ${`c${i}`})`));
    const [r] = await db.sql<{ n: number; seqs: number; timed: number }[]>`
      SELECT count(*)::int AS n, count(DISTINCT seq)::int AS seqs, count(at)::int AS timed FROM audit_log WHERE actor = 't'`;
    expect(r).toEqual({ n: 20, seqs: 20, timed: 20 });
  });
});
