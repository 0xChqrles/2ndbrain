// Regression tests for the exactly-once bugs the crash-point injector found (#17), in-process: a failure is injected
// with a temporary trigger where `kill -9` would have struck (the statement fails, as the crash would have cut it
// short), then the step is re-run as the restarted process would. test/crash.test.ts covers the same points with real
// kills of `sbrain serve`; these pin the atomicity each fix relies on. Runs only with SBRAIN_TEST_DATABASE_URL.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import { gateRegistry } from '../src/gate/actions.js';
import { approve, getCard, openSession, propose, recoverAtBoot, revokeTree, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import { syncCases } from '../src/orch/cases.js';
import { normalizeStage } from '../src/orch/stages.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const T0 = new Date('2026-12-01T09:02:00Z');

describe.skipIf(!TEST_DB_URL)('crash recovery: the fixes the injector needed (live database)', () => {
  let db: FreshDb;
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'Europe/Paris', now: () => new Date(T0.getTime() + 2 * 60_000) };
  let deps: OrchDeps;

  beforeAll(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    deps = { sql: db.sql, gate, now: gate.now ?? (() => new Date()), steps: undefined as never };
    await db.sql.unsafe(`CREATE FUNCTION crash_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected failure on %', TG_TABLE_NAME; END $$`);
  });
  afterAll(async () => {
    const [r] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(r?.broken).toBeNull();
    await db.drop();
  });

  const failOn = (table: string, when = 'true') => db.sql.unsafe(
    `CREATE TRIGGER crash_test BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION crash_test_fail()`);
  const heal = (table: string) => db.sql.unsafe(`DROP TRIGGER crash_test ON ${table}`);

  /** A proposed case on the thread of a fresh sim message, with a pending card (chat.send + commitment). */
  async function caseWithCard(ask = true) {
    const said = await simSay(db.sql, { as: 'alex', channel: 'runtime', text: `Could you look at it?`, at: T0 });
    const eventId = await normalizeStage(deps, said.deliveries[0] ?? '');
    const [c] = await db.sql<{ id: string }[]>`
      INSERT INTO cases (domain, thread_key, ask_hash, state, source_event)
      VALUES ('synthetic', ${said.threadKey}, '\\x01', 'proposed', ${eventId}) RETURNING id`;
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', caseId: c!.id,
      ttlSeconds: 600, budgetTokens: 0 });
    const p = await propose(db.sql, gate, { ask, sessionId: s.id, caseId: c!.id, what: 'Reply to Alex', why: 'He asked', recommend: 'Approve',
      actions: [{ type: 'chat.send', params: { channel: 'runtime', thread_key: said.threadKey, text: 'Yes.' } },
        { type: 'commitment.record', params: { side: 'me', text: 'Look at it', due_at: null, thread_key: said.threadKey } }] });
    if (!p.ok) throw new Error(p.reason);
    return { said, caseId: c!.id, proposalId: p.proposalId, treeId: s.treeId };
  }
  const caseRow = async (id: string) => (await db.sql<{ state: string; revision: number }[]>`
    SELECT state, revision FROM cases WHERE id = ${id}`)[0];

  it('a newer message is stored only with the invalidation it causes, and the recheck only with its job', async () => {
    const { said, caseId, proposalId } = await caseWithCard();
    const follow = await simSay(db.sql, { as: 'alex', channel: 'runtime', thread: said.id, text: 'And the weighted one?',
      at: new Date(T0.getTime() + 60_000) });
    const raw = follow.deliveries[0] ?? '';

    // The invalidation fails: nothing of the message is stored. (Before the fix the event was, and the re-run, which
    // found it, skipped the invalidation: the stale card stayed approvable.)
    await failOn('proposals');
    await expect(normalizeStage(deps, raw)).rejects.toThrow(/injected/);
    await heal('proposals');
    expect(await db.sql`SELECT id FROM events WHERE raw_id = ${raw}`).toEqual([]);
    expect((await db.sql`SELECT status FROM proposals WHERE id = ${proposalId}`)[0]?.['status']).toBe('pending');

    // The re-run stores it and kills the card; the recheck's job fails to enqueue: the case doesn't move. (Before the
    // fix it moved to drafting at revision 1 with no cos.case job, out of every sweep's reach.)
    await failOn('jobs', `NEW.task = 'cos.case'`);
    await expect(normalizeStage(deps, raw)).rejects.toThrow(/injected/);
    await heal('jobs');
    expect(await db.sql`SELECT 1 FROM events WHERE raw_id = ${raw}`).toHaveLength(1);
    expect((await db.sql`SELECT status FROM proposals WHERE id = ${proposalId}`)[0]?.['status']).toBe('invalidated');
    expect(await caseRow(caseId)).toEqual({ state: 'proposed', revision: 0 });

    // The next pass rechecks, with its job.
    await syncCases(deps);
    expect(await caseRow(caseId)).toEqual({ state: 'drafting', revision: 1 });
    expect(await db.sql`SELECT task, payload FROM jobs WHERE job_key = ${`case:${caseId}:cos:1`} AND status = 'queued'`)
      .toEqual([{ task: 'cos.case', payload: { case_id: caseId, revision: 1 } }]);
  });

  it('a send a crash stopped after its claim is reconciled not sent at boot, and the CoS proposes again', async () => {
    const { caseId, proposalId } = await caseWithCard();
    const card = await getCard(db.sql, gate, proposalId);
    const a = await approve(db.sql, gate, { proposalId, renderedHash: card!.renderedHash.slice(0, 8), channel: 'cli' });
    if (!a.ok) throw new Error(a.reason);
    // The claim of the send committed (approval used, `executing`), then the process died before the executor ran.
    const [send] = await db.sql<{ id: string }[]>`SELECT id FROM actions WHERE proposal_id = ${proposalId} AND seq = 0`;
    await db.sql`INSERT INTO approval_uses (approval_id, action_id, consumed_at) VALUES (${a.approvalId}, ${send!.id}, now())`;
    await db.sql`UPDATE executions SET status = 'executing', started_at = now() WHERE action_id = ${send!.id}`;
    await db.sql`UPDATE actions SET status = 'executing' WHERE id = ${send!.id}`;

    const r = await recoverAtBoot(db.sql, gate);
    expect(r.reconciled).toEqual([{ actionId: send!.id, status: 'failed', reason: 'reconcile:not_sent' }]);
    await runOutbox(db.sql, gate); // the commitment behind the dead send never runs
    expect(await db.sql`SELECT a.type, e.status, e.error FROM executions e JOIN actions a ON a.id = e.action_id
                        WHERE a.proposal_id = ${proposalId} ORDER BY a.seq`).toEqual([
      { type: 'chat.send', status: 'failed', error: 'reconcile:not_sent' },
      { type: 'commitment.record', status: 'failed', error: 'bundle_aborted' }]);

    // Nothing took effect, so the case goes back to the CoS for a fresh card (never a re-send on the used approval).
    await syncCases(deps);
    expect(await caseRow(caseId)).toEqual({ state: 'drafting', revision: 1 });
    expect(await db.sql`SELECT 1 FROM jobs WHERE job_key = ${`case:${caseId}:cos:1`}`).toHaveLength(1);
    expect(await db.sql`SELECT 1 FROM sim_outbox`).toEqual([]);
    expect(await db.sql`SELECT 1 FROM approval_uses WHERE approval_id = ${a.approvalId}`).toHaveLength(1);

    // G5 is once per case (D-284 (7)): the CoS's new proposal is refused (e.g. too long for Slack), so the case fails
    // at revision 1 while the not-sent bundle of revision 0 stays its latest. No second retry, no revision bump.
    await db.sql`UPDATE cases SET state = 'failed' WHERE id = ${caseId}`;
    await syncCases(deps);
    await syncCases(deps);
    expect(await caseRow(caseId)).toEqual({ state: 'failed', revision: 1 });
    expect(await db.sql`SELECT 1 FROM jobs WHERE job_key = ${`case:${caseId}:cos:2`}`).toHaveLength(0);
  });

  it('a send the executor\'s halt check refused after its claim parks the case for the owner (D-284 (6))', async () => {
    const { caseId, proposalId } = await caseWithCard(false);
    const [send] = await db.sql<{ id: string }[]>`SELECT id FROM actions WHERE proposal_id = ${proposalId} AND seq = 0`;
    // What the outbox records for HaltedNotSentError (gateway.ts executeOne): failed, `cancelled:halted`.
    await db.sql`UPDATE executions SET status = 'failed', error = 'cancelled:halted', finished_at = now() WHERE action_id = ${send!.id}`;
    await db.sql`UPDATE actions SET status = 'failed' WHERE id = ${send!.id}`;
    await db.sql`UPDATE cases SET state = 'approved' WHERE id = ${caseId}`;
    await db.sql`UPDATE cases SET state = 'executing' WHERE id = ${caseId}`;
    await syncCases(deps);
    expect(await caseRow(caseId)).toEqual({ state: 'halted', revision: 0 });
  });

  it('a case whose session tree the owner revoked closes; its reply is never decided again (D-284 (8))', async () => {
    const { caseId, proposalId, treeId } = await caseWithCard(false);
    await db.sql`UPDATE cases SET state = 'approved' WHERE id = ${caseId}`;
    await revokeTree(db.sql, treeId, 'owner:cli');
    await runOutbox(db.sql, gate);
    expect((await db.sql`SELECT status FROM proposals WHERE id = ${proposalId}`)[0]?.['status']).toBe('invalidated');
    await syncCases(deps);
    expect(await caseRow(caseId)).toEqual({ state: 'closed_silent', revision: 0 });
    expect(await db.sql`SELECT 1 FROM jobs WHERE job_key = ${`case:${caseId}:cos:1`}`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM sim_outbox`).toEqual([]);
  });
});
