// Approval lifecycle (issue #18; ACTIONS.md §9.5, D-19, D-81, D-123): invalidation by a newer inbound message,
// supersession, bundle rules, respond_by-bound approvals, and the property "after any revoke, invalidation or
// expiry, nothing it authorized executes". Zero-tolerance security invariants (AGENTS.md).
// Runs only with SBRAIN_TEST_DATABASE_URL.

import { randomBytes } from 'node:crypto';
import fc from 'fast-check';
import { z } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import {
  approve,
  expireApprovals,
  expirePending,
  getCard,
  invalidateByInbound,
  openSession,
  propose,
  revokeApproval,
  runOutbox,
  type GateDeps,
} from '../src/gate/gateway.js';
import type { ActionSpec } from '../src/gate/registry.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const T0 = new Date('2026-12-01T09:00:00Z');
const MIN = 60_000;
const H = 60 * MIN;
const at = (ms: number) => new Date(T0.getTime() + ms);

let now = T0;

// An action with no recipient, so bundles mix a send with something that isn't one.
const Note = z.strictObject({ n: z.number().int() });
const note: ActionSpec<z.infer<typeof Note>> = {
  type: 'test.note',
  version: 1,
  schema: Note,
  derive: () => ({ recipients: [], urls: [], mentions: [] }),
  render: (p) => [`note ${p.n}`],
  async execute(p) {
    return { externalRef: `note:${p.n}`, result: null };
  },
};

const deps: GateDeps = {
  registry: m0Registry().register(note),
  timeZone: 'Europe/Paris',
  now: () => now,
};

const send = (text: string, thread = 'sim:general:1') => ({ type: 'chat.send', params: { channel: 'general', thread_key: thread, text } });
const noteA = (n: number) => ({ type: 'test.note', params: { n } });

describe.skipIf(!TEST_DB_URL)('approval lifecycle (live database)', () => {
  let db: FreshDb;

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => {
    const [r] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(r?.broken).toBeNull();
    await db.drop();
  });
  beforeEach(reset);

  /** Each test starts with no live bundle, whatever the previous one left behind. */
  async function reset(): Promise<void> {
    now = T0;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await db.sql`UPDATE executions SET status = 'failed', error = 'test_reset' WHERE status IN ('queued', 'executing')`;
    await db.sql`UPDATE actions SET status = 'cancelled' WHERE status IN ('awaiting_approval', 'approved')`;
    await db.sql`UPDATE proposals SET status = 'rejected' WHERE status IN ('pending', 'approved')`;
  }

  /** A case on a fresh thread; `askAt` creates the inbound event the case answers (cases.source_event). */
  async function mkCase(opts: { askAt?: Date; respondBy?: Date } = {}): Promise<{ id: string; thread: string }> {
    const thread = `sim:t:${randomBytes(4).toString('hex')}`;
    let eventId: string | null = null;
    if (opts.askAt) {
      const [e] = await db.sql<{ id: string }[]>`
        INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, content_hash,
                            origin)
        VALUES ('sim', 'synthetic', 'in', ${`${thread}:ask`}, 1, ${opts.askAt}, ${thread}, '\\x00', 'external')
        RETURNING id`;
      eventId = e?.id ?? null;
    }
    const [c] = await db.sql<{ id: string }[]>`
      INSERT INTO cases (domain, thread_key, ask_hash, respond_by, source_event)
      VALUES ('synthetic', ${thread}, '\\x01', ${opts.respondBy ?? null}, ${eventId}) RETURNING id`;
    if (!c) throw new Error('case insert failed');
    return { id: c.id, thread };
  }

  async function card(actions: { type: string; params: unknown }[], caseId: string | null, supersedes?: string) {
    const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 3600, budgetTokens: 1 });
    const r = await propose(db.sql, deps, { ask: true, sessionId: s.id, caseId, what: 'Alex asks a question', why: 'Direct ask', recommend: 'Reply',
      actions, ...(supersedes === undefined ? {} : { supersedes }) });
    return r;
  }
  async function cardOk(actions: { type: string; params: unknown }[], caseId: string | null, supersedes?: string) {
    const r = await card(actions, caseId, supersedes);
    if (!r.ok) throw new Error(`propose failed: ${r.reason}`);
    return r;
  }
  const hash8 = async (id: string) => (await getCard(db.sql, deps, id))?.renderedHash.slice(0, 8) ?? '';
  const approveOk = async (id: string, channel: 'telegram' | 'cli' = 'telegram') => {
    const a = await approve(db.sql, deps, { proposalId: id, renderedHash: await hash8(id), channel });
    if (!a.ok) throw new Error(`approve failed: ${a.reason}`);
    return a;
  };
  const status = async (id: string) => (await db.sql<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${id}`)[0]?.status;
  const memberStatuses = async (id: string) =>
    (await db.sql<{ status: string }[]>`SELECT status FROM actions WHERE proposal_id = ${id} ORDER BY seq`).map((r) => r.status);
  const sent = async (text: string) => Number((await db.sql`SELECT count(*)::int AS n FROM sim_outbox WHERE text = ${text}`)[0]?.['n']);

  describe('invalidation by a newer inbound message', () => {
    it('kills a pending card on the thread; the card can no longer be approved', async () => {
      const c = await mkCase({ askAt: at(-5 * MIN) });
      const p = await cardOk([send('pending reply')], c.id);
      const h = await hash8(p.proposalId);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(MIN) })).toEqual([p.proposalId]);
      expect(await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: h, channel: 'telegram' }))
        .toMatchObject({ ok: false, reason: 'status:invalidated' });
      expect(await memberStatuses(p.proposalId)).toEqual(['invalidated']);
    });

    it('kills an approved, unexecuted reply: nothing is sent and the approval is revoked', async () => {
      const c = await mkCase({ askAt: at(-5 * MIN) });
      const p = await cardOk([send('approved reply')], c.id);
      const a = await approveOk(p.proposalId);
      now = at(10 * MIN);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(9 * MIN) })).toEqual([p.proposalId]);
      expect(await runOutbox(db.sql, deps)).toEqual([]);
      expect(await sent('approved reply')).toBe(0);
      const [ap] = await db.sql`SELECT revoked_at FROM approvals WHERE id = ${a.approvalId}`;
      expect(ap?.['revoked_at']).not.toBeNull();
    });

    it('a late-ingested message sent after the ask still invalidates a draft made before it was seen', async () => {
      const c = await mkCase({ askAt: at(-10 * MIN) });
      const p = await cardOk([send('late')], c.id); // drafted at T0
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(-2 * MIN) })).toEqual([p.proposalId]);
    });

    it('ignores messages older than the ask, other threads, and bundles already executed', async () => {
      const c = await mkCase({ askAt: at(-5 * MIN) });
      const p = await cardOk([send('keep me')], c.id);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(-6 * MIN) })).toEqual([]);
      expect(await invalidateByInbound(db.sql, { threadKey: 'sim:other', occurredAt: at(MIN) })).toEqual([]);
      await approveOk(p.proposalId);
      expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['succeeded']);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(MIN) })).toEqual([]);
      expect(await status(p.proposalId)).toBe('approved');
      expect(await memberStatuses(p.proposalId)).toEqual(['succeeded']);
    });

    it('without a source event, compares with the time the proposal was made', async () => {
      const c = await mkCase();
      const p = await cardOk([send('no source event')], c.id);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(-MIN) })).toEqual([]);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(MIN) })).toEqual([p.proposalId]);
    });

    it('mid-bundle: members already run stay done, the rest never run', async () => {
      const c = await mkCase({ askAt: at(-5 * MIN) });
      const p = await cardOk([noteA(1), send('after the note')], c.id);
      await approveOk(p.proposalId, 'cli');
      expect((await runOutbox(db.sql, deps, 1)).map((o) => o.status)).toEqual(['succeeded']);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(MIN) })).toEqual([p.proposalId]);
      expect(await runOutbox(db.sql, deps)).toEqual([]);
      expect(await memberStatuses(p.proposalId)).toEqual(['succeeded', 'invalidated']);
      expect(await sent('after the note')).toBe(0);
    });
  });

  describe('supersession', () => {
    it('a superseding proposal replaces the pending card, whose taps are refused with the new card', async () => {
      const c = await mkCase();
      const a = await cardOk([send('say Friday')], c.id);
      const aHash = await hash8(a.proposalId);
      const b = await cardOk([send('say Monday')], c.id, a.proposalId);
      expect(b.deduped).toBe(false);
      expect(await status(a.proposalId)).toBe('superseded');
      expect(await memberStatuses(a.proposalId)).toEqual(['cancelled']);
      const tap = await approve(db.sql, deps, { proposalId: a.proposalId, renderedHash: aHash, channel: 'telegram' });
      expect(tap).toEqual({ ok: false, reason: 'status:superseded', currentCard: b.cardText });
      await approveOk(b.proposalId);
      expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['succeeded']);
      expect(await sent('say Friday')).toBe(0);
      expect(await sent('say Monday')).toBe(1);
      const [row] = await db.sql`SELECT supersedes FROM proposals WHERE id = ${b.proposalId}`;
      expect(row?.['supersedes']).toBe(a.proposalId);
    });

    it('without `supersedes`, the same case revision still dedups to the pending card (crash re-run)', async () => {
      const c = await mkCase();
      const a = await cardOk([send('first')], c.id);
      const b = await cardOk([send('second')], c.id);
      expect(b).toMatchObject({ deduped: true, proposalId: a.proposalId });
    });

    it('only a pending card of the same case can be superseded', async () => {
      const c1 = await mkCase();
      const c2 = await mkCase();
      const a = await cardOk([send('a')], c1.id);
      expect(await card([send('b')], c2.id, a.proposalId)).toMatchObject({ ok: false, reason: 'supersede_target_unknown' });
      expect(await card([send('b')], null, a.proposalId)).toMatchObject({ ok: false, reason: 'supersede_needs_case' });
      await approveOk(a.proposalId);
      expect(await card([send('b')], c1.id, a.proposalId)).toMatchObject({ ok: false, reason: 'supersede_target:approved' });
      expect(await status(a.proposalId)).toBe('approved');
    });
  });

  describe('bundle rules (D-81)', () => {
    it('an approval that expires mid-bundle stops the remaining members', async () => {
      const p = await cardOk([noteA(2), send('too late in the bundle')], null);
      const a = await approveOk(p.proposalId, 'cli');
      expect((await runOutbox(db.sql, deps, 1)).map((o) => o.status)).toEqual(['succeeded']);
      now = new Date(a.expiresAt.getTime() + 1);
      const out = await runOutbox(db.sql, deps);
      expect(out).toEqual([{ actionId: expect.any(String), status: 'failed', reason: 'approval_expired' }]);
      expect(await sent('too late in the bundle')).toBe(0);
      expect(await memberStatuses(p.proposalId)).toEqual(['succeeded', 'invalidated']);
    });

    it('expireApprovals expires approved bundles whose approval ran out', async () => {
      const p = await cardOk([send('expire me'), noteA(3)], null);
      await approveOk(p.proposalId);
      now = at(25 * H);
      expect(await expireApprovals(db.sql, deps)).toEqual([p.proposalId]);
      expect(await status(p.proposalId)).toBe('expired');
      expect(await memberStatuses(p.proposalId)).toEqual(['expired', 'expired']);
      expect(await runOutbox(db.sql, deps)).toEqual([]);
      expect(await sent('expire me')).toBe(0);
      expect(await expireApprovals(db.sql, deps)).toEqual([]);
    });

    it('a pending expiry expires every member', async () => {
      const p = await cardOk([send('pending ttl'), noteA(4)], null);
      now = at(49 * H);
      expect(await expirePending(db.sql, deps)).toContain(p.proposalId);
      expect(await memberStatuses(p.proposalId)).toEqual(['expired', 'expired']);
    });

    it('one dead member, even a later one, keeps every other member from running', async () => {
      const p = await cardOk([send('first of two'), noteA(5)], null);
      await approveOk(p.proposalId);
      // A member killed on its own (any path that misses the bundle): seq 0 must not run either.
      await db.sql`UPDATE actions SET status = 'invalidated' WHERE proposal_id = ${p.proposalId} AND seq = 1`;
      const out = await runOutbox(db.sql, deps);
      expect(out[0]).toMatchObject({ status: 'failed', reason: 'bundle_member_invalidated' });
      expect(await sent('first of two')).toBe(0);
      expect(await status(p.proposalId)).toBe('invalidated');
    });

    it('revoking the approval mid-bundle stops the rest', async () => {
      const p = await cardOk([noteA(6), send('after revoke')], null);
      const a = await approveOk(p.proposalId, 'cli');
      await runOutbox(db.sql, deps, 1);
      expect(await revokeApproval(db.sql, a.approvalId, 'owner:cli')).toBe(true);
      expect(await runOutbox(db.sql, deps)).toEqual([]);
      expect(await sent('after revoke')).toBe(0);
    });
  });

  describe('respond_by-bound approvals', () => {
    it('refuses with too_late when less than 10 minutes would remain', async () => {
      const c = await mkCase({ respondBy: at(65 * MIN) }); // respond_by − 1 h = 5 min from now
      const p = await cardOk([send('almost too late')], c.id);
      expect(await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: await hash8(p.proposalId), channel: 'telegram' }))
        .toEqual({ ok: false, reason: 'too_late' });
      expect(await status(p.proposalId)).toBe('pending');
    });

    it('expires at respond_by − 1 h, and is refused at execution after that', async () => {
      const c = await mkCase({ respondBy: at(3 * H) });
      const p = await cardOk([send('bound to respond_by')], c.id);
      const a = await approveOk(p.proposalId);
      expect(a.expiresAt).toEqual(at(2 * H));
      now = at(2 * H);
      expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'failed', reason: 'approval_expired' }]);
      expect(await sent('bound to respond_by')).toBe(0);
    });

    it('at exactly 10 minutes left, the approval is still accepted', async () => {
      const c = await mkCase({ respondBy: at(70 * MIN) });
      const p = await cardOk([send('ten minutes')], c.id);
      expect((await approveOk(p.proposalId)).expiresAt).toEqual(at(10 * MIN));
    });

    it('an internal-only card ignores respond_by: a commitment on a nearly overdue case approves and executes (D-257)', async () => {
      const c = await mkCase({ respondBy: at(30 * MIN) });
      const p = await cardOk([{ type: 'commitment.record', params: { side: 'me', text: 'Late but recorded', due_at: null,
        thread_key: c.thread } }], c.id);
      const [row] = await db.sql<{ expires_at: Date }[]>`SELECT expires_at FROM proposals WHERE id = ${p.proposalId}`;
      expect(row?.expires_at).toEqual(at(48 * H));
      now = at(40 * MIN); // past respond_by
      expect((await approveOk(p.proposalId)).expiresAt).toEqual(at(40 * MIN + 24 * H));
      expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['succeeded']);
      expect(Number((await db.sql`SELECT count(*)::int AS n FROM commitments WHERE text = 'Late but recorded'`)[0]?.['n'])).toBe(1);
    });
  });

  // ─────────────── property: after any kill, nothing it authorized executes ───────────────

  type Op =
    | { op: 'run'; limit: number }
    | { op: 'revoke' }
    | { op: 'inbound'; dt: number }
    | { op: 'advance'; ms: number }
    | { op: 'expireApprovals' }
    | { op: 'halt' };

  const arbOp: fc.Arbitrary<Op> = fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: 1, max: 3 }).map((limit) => ({ op: 'run' as const, limit })) },
    { weight: 1, arbitrary: fc.constant({ op: 'revoke' as const }) },
    { weight: 1, arbitrary: fc.integer({ min: -20, max: 20 }).map((dt) => ({ op: 'inbound' as const, dt })) },
    { weight: 1, arbitrary: fc.integer({ min: 0, max: 30 * H }).map((ms) => ({ op: 'advance' as const, ms })) },
    { weight: 1, arbitrary: fc.constant({ op: 'expireApprovals' as const }) },
    { weight: 1, arbitrary: fc.constant({ op: 'halt' as const }) },
  );

  it('property: after any revoke, invalidation or expiry, nothing it authorized executes', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.array(arbOp, { minLength: 1, maxLength: 8 }), async (size, ops) => {
        await reset();
        const c = await mkCase({ askAt: at(-5 * MIN) });
        const tag = randomBytes(4).toString('hex');
        const members = Array.from({ length: size }, (_, i) => (i === size - 1 ? send(`prop ${tag}`, c.thread) : noteA(i)));
        const p = await cardOk(members, c.id);
        const a = await approveOk(p.proposalId, 'cli');
        const done = async () => Number((await db.sql`
          SELECT count(*)::int AS n FROM actions WHERE proposal_id = ${p.proposalId} AND status IN ('executing', 'succeeded')`)[0]?.['n']);
        let killedAt: number | null = null; // executed count when the authorization died

        for (const o of ops) {
          switch (o.op) {
            case 'run':
              await runOutbox(db.sql, deps, o.limit);
              break;
            case 'revoke':
              if (await revokeApproval(db.sql, a.approvalId, 'owner:cli')) killedAt ??= await done();
              break;
            case 'inbound':
              if ((await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(o.dt * MIN) })).length > 0) {
                killedAt ??= await done();
              }
              break;
            case 'advance':
              now = new Date(now.getTime() + o.ms);
              if (now >= a.expiresAt) killedAt ??= await done();
              break;
            case 'expireApprovals':
              await expireApprovals(db.sql, deps);
              break;
            case 'halt':
              await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
              await runOutbox(db.sql, deps);
              await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
              break;
          }
          if (killedAt !== null) expect(await done()).toBe(killedAt);
        }
        // Drain: whatever is left can only run if nothing killed the authorization.
        await runOutbox(db.sql, deps);
        if (killedAt !== null) expect(await done()).toBe(killedAt);
        const ran = await db.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM approval_uses u JOIN actions x ON x.id = u.action_id WHERE x.proposal_id = ${p.proposalId}`;
        expect(ran[0]?.n).toBe(await done()); // every execution consumed the approval exactly once
      }),
      { numRuns: 40 },
    );
  }, 120_000);
});
