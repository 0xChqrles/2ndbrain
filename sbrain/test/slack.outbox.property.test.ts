// At most once for a Slack reply (ARCHITECTURE §13.2; ACTIONS §9.6; D-267): under any interleaving of outbox passes,
// a simulated crash (the execution left `executing`, before or after Slack posted), an ambiguous write (posted or
// not), Slack reads failing, boot recovery, the reconcile sweep and the clock moving, the scripted Slack never holds
// the message twice, and the execution's final status agrees with it: `succeeded` (ref = the posted message's object
// key) iff it was posted, `failed` iff it was not; `unknown` only while reconcile can't tell yet.

import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gateRegistry } from '../src/gate/actions.js';
import { openSession, propose, recoverAtBoot, reconcileStuck, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import { clientMsgId, SLACK_SETTLE_MS, slackMetadata } from '../src/gate/slack.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { FakeSlackSend, TEAM, type WriteMode } from './support/slack-api-mock.js';

const CONV = `slack:${TEAM}:C0RUNTIME1`;
const THREAD = '1796115600.000100';

type Op =
  | { op: 'outbox'; mode: WriteMode }
  | { op: 'crash'; posted: boolean } // only bites while the row is still queued: claimed, then the process died
  | { op: 'boot' }
  | { op: 'sweep' }
  | { op: 'reads'; fail: boolean }
  | { op: 'clock'; ms: number };

const arbOp: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ op: fc.constant('outbox' as const), mode: fc.constantFrom<WriteMode>('ok', 'posted_then_error', 'error_before_post', 'rejected') }),
  fc.record({ op: fc.constant('crash' as const), posted: fc.boolean() }),
  fc.record({ op: fc.constant('boot' as const) }),
  fc.record({ op: fc.constant('sweep' as const) }),
  fc.record({ op: fc.constant('reads' as const), fail: fc.boolean() }),
  fc.record({ op: fc.constant('clock' as const), ms: fc.integer({ min: 0, max: 2 * SLACK_SETTLE_MS }) }),
);

describe.skipIf(!TEST_DB_URL)('a Slack reply executes at most once (property, live database)', () => {
  let db: FreshDb;
  let n = 0;
  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => {
    const [r] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(r?.broken).toBeNull();
    await db.drop();
  });

  it('under any interleaving of crash, ambiguous failure, reconcile and recovery', async () => {
    await fc.assert(fc.asyncProperty(fc.array(arbOp, { minLength: 1, maxLength: 12 }), async (ops) => {
      const fake = new FakeSlackSend();
      let now = new Date('2026-12-01T09:00:00Z');
      const deps: GateDeps = { registry: gateRegistry({ slack: { client: fake } }), timeZone: 'UTC', now: () => now };
      const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'work', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1 });
      n++;
      const p = await propose(db.sql, deps, { sessionId: s.id, caseId: null, what: 'Answer', why: 'Asked', recommend: 'Reply', idem: `prop-${n}`,
        actions: [{ type: 'slack.message.reply', params: { conversation: CONV, thread_ts: THREAD, text: `Reply ${n}.` } }] });
      if (!p.ok) throw new Error(p.reason);
      const id = p.actionIds[0] ?? '';
      const row = async () => (await db.sql<{ status: string; external_ref: string | null; idem_key: Buffer }[]>`
        SELECT status, external_ref, idem_key FROM executions WHERE action_id = ${id}`)[0]!;

      for (const o of ops) {
        if (o.op === 'outbox') {
          fake.mode = o.mode;
          await runOutbox(db.sql, deps);
          fake.mode = 'ok';
        } else if (o.op === 'crash') {
          const r = await row();
          if (r.status !== 'queued') continue;
          await db.sql`UPDATE executions SET status = 'executing', started_at = ${now} WHERE action_id = ${id}`;
          await db.sql`UPDATE actions SET status = 'executing' WHERE id = ${id}`;
          if (o.posted) {
            await fake.postMessage({ channel: 'C0RUNTIME1', text: `Reply ${n}.`, threadTs: THREAD, clientMsgId: clientMsgId(r.idem_key),
              metadata: slackMetadata(r.idem_key) });
          }
        } else if (o.op === 'boot') {
          await recoverAtBoot(db.sql, deps);
        } else if (o.op === 'sweep') {
          await reconcileStuck(db.sql, deps);
        } else if (o.op === 'reads') {
          fake.readsFail = o.fail;
        } else {
          now = new Date(now.getTime() + o.ms);
        }
        expect(fake.posts).toBeLessThanOrEqual(1);
      }
      // Settle: Slack reachable, past the settling window, one boot recovery (it reconciles `executing` and `unknown`).
      fake.readsFail = false;
      now = new Date(now.getTime() + SLACK_SETTLE_MS);
      await recoverAtBoot(db.sql, deps);
      const end = await row();
      expect(fake.posts).toBeLessThanOrEqual(1);
      if (end.status === 'succeeded') {
        expect(fake.posts).toBe(1);
        expect(end.external_ref).toBe(`${CONV}:${fake.messages[0]?.ts}`);
      }
      if (end.status === 'failed') expect(fake.posts).toBe(0);
      // Nothing is left unknown or executing once Slack answers and the window has passed.
      expect(['queued', 'succeeded', 'failed']).toContain(end.status);
      if (end.status === 'queued') {
        expect(fake.posts).toBe(0);
        // Out of the next run's way: its outbox pass would run this one against the next run's Slack.
        await db.sql`UPDATE executions SET status = 'failed', error = 'test', finished_at = now() WHERE action_id = ${id}`;
      }
    }), { numRuns: 60, seed: 20261205 });
  });
});
