// Bundle lifecycle (issue #18; ACTIONS.md §9.5, D-81, D-123, D-318): invalidation by a newer inbound message, bundle
// rules, and the property "after any revocation, invalidation or halt, nothing it would have run executes".
// Zero-tolerance reliability invariants (AGENTS.md). No approval cards since D-318: every bundle is queued at once.
// Runs only with SBRAIN_TEST_DATABASE_URL.

import { randomBytes } from 'node:crypto';
import fc from 'fast-check';
import { z } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import { invalidateByInbound, openSession, propose, revokeTree, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import type { ActionSpec } from '../src/gate/registry.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { drafting } from './support/drafts.js';

const T0 = new Date('2026-12-01T09:00:00Z');
const MIN = 60_000;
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

describe.skipIf(!TEST_DB_URL)('bundle lifecycle (live database)', () => {
  let db: FreshDb;

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(reset);

  /** Each test starts with no live bundle, whatever the previous one left behind. */
  async function reset(): Promise<void> {
    now = T0;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await db.sql`UPDATE executions SET status = 'failed', error = 'test_reset' WHERE status IN ('queued', 'executing')`;
    await db.sql`UPDATE actions SET status = 'cancelled' WHERE status = 'approved'`;
    await db.sql`UPDATE proposals SET status = 'rejected' WHERE status IN ('pending', 'approved')`;
  }

  /** A fresh thread; `askAt` creates the inbound event an inbound session answers (its run's trigger, D-327). */
  async function mkAsk(opts: { askAt?: Date } = {}): Promise<{ eventId: string | null; thread: string }> {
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
    return { eventId, thread };
  }

  /**
   * A bundle, queued at once (no approval cards, D-318), proposed by the inbound session of `ask` when it has an event;
   * returns the proposal and its session's tree.
   */
  async function cardOk(actions: { type: string; params: unknown }[], ask: { eventId: string | null } | null) {
    const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event' });
    if (ask?.eventId) {
      await db.sql`INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
                   VALUES (${s.id}, 'cos', 'agent', 'inbound', ${ask.eventId}, ${s.treeId}, ${'0'.repeat(64)}, '{}', 'running')`;
    }
    const r = await propose(db.sql, deps, { sessionId: s.id, what: 'Alex asks a question', why: 'Direct ask', recommend: 'Reply',
      actions: await drafting(db.sql, s.id, actions) });
    if (!r.ok) throw new Error(`propose failed: ${r.reason}`);
    return { ...r, treeId: s.treeId };
  }
  const status = async (id: string) => (await db.sql<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${id}`)[0]?.status;
  const memberStatuses = async (id: string) =>
    (await db.sql<{ status: string }[]>`SELECT status FROM actions WHERE proposal_id = ${id} ORDER BY seq`).map((r) => r.status);
  const sent = async (text: string) => Number((await db.sql`SELECT count(*)::int AS n FROM sim_outbox WHERE text = ${text}`)[0]?.['n']);

  describe('invalidation by a newer inbound message', () => {
    it('kills a queued, unexecuted reply: nothing is sent', async () => {
      const c = await mkAsk({ askAt: at(-5 * MIN) });
      const p = await cardOk([send('queued reply', c.thread)], c);
      now = at(10 * MIN);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(9 * MIN) })).toEqual([p.proposalId]);
      expect(await runOutbox(db.sql, deps)).toEqual([]);
      expect(await sent('queued reply')).toBe(0);
      expect(await memberStatuses(p.proposalId)).toEqual(['invalidated']);
    });

    it('a late-ingested message sent after the ask still invalidates a draft made before it was seen', async () => {
      const c = await mkAsk({ askAt: at(-10 * MIN) });
      const p = await cardOk([send('late', c.thread)], c); // drafted at T0
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(-2 * MIN) })).toEqual([p.proposalId]);
    });

    it('ignores messages older than the ask, other threads, and bundles already executed', async () => {
      const c = await mkAsk({ askAt: at(-5 * MIN) });
      const p = await cardOk([send('keep me', c.thread)], c);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(-6 * MIN) })).toEqual([]);
      expect(await invalidateByInbound(db.sql, { threadKey: 'sim:other', occurredAt: at(MIN) })).toEqual([]);
      expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['succeeded']);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(MIN) })).toEqual([]);
      expect(await status(p.proposalId)).toBe('approved');
      expect(await memberStatuses(p.proposalId)).toEqual(['succeeded']);
    });

    it('without an inbound session, compares with the time the proposal was made', async () => {
      const c = await mkAsk();
      const p = await cardOk([send('no source event', c.thread)], c);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(-MIN) })).toEqual([]);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(MIN) })).toEqual([p.proposalId]);
    });

    it('mid-bundle: members already run stay done, the rest never run', async () => {
      const c = await mkAsk({ askAt: at(-5 * MIN) });
      const p = await cardOk([noteA(1), send('after the note', c.thread)], c);
      expect((await runOutbox(db.sql, deps, 1)).map((o) => o.status)).toEqual(['succeeded']);
      expect(await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(MIN) })).toEqual([p.proposalId]);
      expect(await runOutbox(db.sql, deps)).toEqual([]);
      expect(await memberStatuses(p.proposalId)).toEqual(['succeeded', 'invalidated']);
      expect(await sent('after the note')).toBe(0);
    });
  });

  describe('bundle rules (D-81)', () => {
    it('one dead member, even a later one, keeps every other member from running', async () => {
      const p = await cardOk([send('first of two'), noteA(5)], null);
      // A member killed on its own (any path that misses the bundle): seq 0 must not run either.
      await db.sql`UPDATE actions SET status = 'invalidated' WHERE proposal_id = ${p.proposalId} AND seq = 1`;
      const out = await runOutbox(db.sql, deps);
      expect(out[0]).toMatchObject({ status: 'failed', reason: 'bundle_member_invalidated' });
      expect(await sent('first of two')).toBe(0);
      expect(await status(p.proposalId)).toBe('invalidated');
    });

    it('revoking the session tree mid-bundle stops the rest', async () => {
      const p = await cardOk([noteA(6), send('after revoke')], null);
      await runOutbox(db.sql, deps, 1);
      expect(await revokeTree(db.sql, p.treeId, 'owner:cli')).toBe(1);
      expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'failed', reason: 'recheck:session_revoked' }]);
      expect(await sent('after revoke')).toBe(0);
    });
  });

  // ─────────────── property: after any kill, nothing it authorized executes ───────────────

  type Op =
    | { op: 'run'; limit: number }
    | { op: 'revoke' }
    | { op: 'inbound'; dt: number }
    | { op: 'halt' };

  const arbOp: fc.Arbitrary<Op> = fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: 1, max: 3 }).map((limit) => ({ op: 'run' as const, limit })) },
    { weight: 1, arbitrary: fc.constant({ op: 'revoke' as const }) },
    { weight: 1, arbitrary: fc.integer({ min: -20, max: 20 }).map((dt) => ({ op: 'inbound' as const, dt })) },
    { weight: 1, arbitrary: fc.constant({ op: 'halt' as const }) },
  );

  it('property: after any revocation, invalidation or halt, nothing it would have run executes', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.array(arbOp, { minLength: 1, maxLength: 8 }), async (size, ops) => {
        await reset();
        const c = await mkAsk({ askAt: at(-5 * MIN) });
        const tag = randomBytes(4).toString('hex');
        const members = Array.from({ length: size }, (_, i) => (i === size - 1 ? send(`prop ${tag}`, c.thread) : noteA(i)));
        const p = await cardOk(members, c);
        const done = async () => Number((await db.sql`
          SELECT count(*)::int AS n FROM actions WHERE proposal_id = ${p.proposalId} AND status IN ('executing', 'succeeded')`)[0]?.['n']);
        let killedAt: number | null = null; // executed count when the bundle died

        for (const o of ops) {
          switch (o.op) {
            case 'run':
              await runOutbox(db.sql, deps, o.limit);
              break;
            case 'revoke':
              if (await revokeTree(db.sql, p.treeId, 'owner:cli') > 0) killedAt ??= await done();
              break;
            case 'inbound':
              if ((await invalidateByInbound(db.sql, { threadKey: c.thread, occurredAt: at(o.dt * MIN) })).length > 0) {
                killedAt ??= await done();
              }
              break;
            case 'halt':
              await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
              await runOutbox(db.sql, deps);
              await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
              break;
          }
          if (killedAt !== null) expect(await done()).toBe(killedAt);
        }
        // Drain: whatever is left can only run if nothing killed the bundle.
        await runOutbox(db.sql, deps);
        if (killedAt !== null) expect(await done()).toBe(killedAt);
        const ran = await db.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM executions e JOIN actions x ON x.id = e.action_id
          WHERE x.proposal_id = ${p.proposalId} AND e.started_at IS NOT NULL`;
        expect(ran[0]?.n).toBe(await done()); // every execution was claimed exactly once
      }),
      { numRuns: 40 },
    );
  }, 120_000);
});
