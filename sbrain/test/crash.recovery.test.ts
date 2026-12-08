// Regression tests for the exactly-once bugs the crash-point injector found (#17), in-process: a failure is injected
// with a temporary trigger where `kill -9` would have struck (the statement fails, as the crash would have cut it
// short), then the step is re-run as the restarted process would. test/crash.test.ts covers the same points with real
// kills of `sbrain serve`; these pin the atomicity each fix relies on. Runs only with SBRAIN_TEST_DATABASE_URL.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import { gateRegistry } from '../src/gate/actions.js';
import { openSession, propose, recoverAtBoot, revokeTree, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import { normalizeStage } from '../src/orch/stages.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { drafting } from './support/drafts.js';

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
    await db.drop();
  });

  const failOn = (table: string, when = 'true') => db.sql.unsafe(
    `CREATE TRIGGER crash_test BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION crash_test_fail()`);
  const heal = (table: string) => db.sql.unsafe(`DROP TRIGGER crash_test ON ${table}`);

  /** An inbound session's reply on the thread of a fresh sim message, with a queued bundle (chat.send + commitment). */
  async function sessionWithReply() {
    const said = await simSay(db.sql, { as: 'alex', channel: 'runtime', text: `Could you look at it?`, at: T0 });
    const eventId = await normalizeStage(deps, said.deliveries[0] ?? '');
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'event' });
    await db.sql`INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
                 VALUES (${s.id}, 'main', 'agent', 'inbound', ${eventId}, ${s.treeId}, ${'0'.repeat(64)}, '{}', 'running')`;
    const p = await propose(db.sql, gate, { sessionId: s.id, what: 'Reply to Alex', why: 'He asked', recommend: 'Approve',
      actions: await drafting(db.sql, s.id, [{ type: 'chat.send', params: { channel: 'runtime', thread_key: said.threadKey, text: 'Yes.' } },
        { type: 'commitment.record', params: { side: 'me', text: 'Look at it', due_at: null, thread_key: said.threadKey } }]) });
    if (!p.ok) throw new Error(p.reason);
    return { said, proposalId: p.proposalId, treeId: s.treeId };
  }

  it('a newer message is stored only with the invalidation it causes', async () => {
    const { said, proposalId } = await sessionWithReply();
    const follow = await simSay(db.sql, { as: 'alex', channel: 'runtime', thread: said.id, text: 'And the weighted one?',
      at: new Date(T0.getTime() + 60_000) });
    const raw = follow.deliveries[0] ?? '';

    // The invalidation fails: nothing of the message is stored. (Before the fix the event was, and the re-run, which
    // found it, skipped the invalidation: the stale reply stayed queued.)
    await failOn('proposals');
    await expect(normalizeStage(deps, raw)).rejects.toThrow(/injected/);
    await heal('proposals');
    expect(await db.sql`SELECT id FROM events WHERE raw_id = ${raw}`).toEqual([]);
    expect((await db.sql`SELECT status FROM proposals WHERE id = ${proposalId}`)[0]?.['status']).toBe('approved');

    // The re-run stores it and kills the queued reply.
    await normalizeStage(deps, raw);
    expect(await db.sql`SELECT 1 FROM events WHERE raw_id = ${raw}`).toHaveLength(1);
    expect((await db.sql`SELECT status FROM proposals WHERE id = ${proposalId}`)[0]?.['status']).toBe('invalidated');
    await runOutbox(db.sql, gate);
    expect(await db.sql`SELECT 1 FROM sim_outbox`).toEqual([]);
  });

  it('a send a crash stopped after its claim is reconciled not sent at boot, never re-sent', async () => {
    const { proposalId } = await sessionWithReply();
    // The claim of the send committed (`executing`), then the process died before the executor ran.
    const [send] = await db.sql<{ id: string }[]>`SELECT id FROM actions WHERE proposal_id = ${proposalId} AND seq = 0`;
    await db.sql`UPDATE executions SET status = 'executing', started_at = now() WHERE action_id = ${send!.id}`;
    await db.sql`UPDATE actions SET status = 'executing' WHERE id = ${send!.id}`;

    const r = await recoverAtBoot(db.sql, gate);
    expect(r.reconciled).toEqual([{ actionId: send!.id, status: 'failed', reason: 'reconcile:not_sent' }]);
    await runOutbox(db.sql, gate); // the commitment behind the dead send never runs
    expect(await db.sql`SELECT a.type, e.status, e.error FROM executions e JOIN actions a ON a.id = e.action_id
                        WHERE a.proposal_id = ${proposalId} ORDER BY a.seq`).toEqual([
      { type: 'chat.send', status: 'failed', error: 'reconcile:not_sent' },
      { type: 'commitment.record', status: 'failed', error: 'bundle_aborted' }]);
    await runOutbox(db.sql, gate);
    expect(await db.sql`SELECT 1 FROM sim_outbox`).toEqual([]);
  });

  it('boot closes the session of an owner turn a crash killed, never an open cockpit thread\'s presence (D-345)', async () => {
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{}', ${'0'.repeat(64)})
                 ON CONFLICT (id) DO NOTHING`;
    const turn = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'telegram', priority: 'owner' });
    const webTurn = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'web', priority: 'owner' });
    const presence = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'web', priority: 'owner' });
    await db.sql`INSERT INTO threads (agent_id, surface, mode, domain, session_id) VALUES ('main', 'app', 'quick', 'synthetic', ${presence.id})`;
    await recoverAtBoot(db.sql, gate);
    const open = (await db.sql<{ id: string }[]>`SELECT id FROM sessions WHERE id = ANY(${[turn.id, webTurn.id, presence.id]}::uuid[])
                                                  AND closed_at IS NULL`).map((r) => r.id);
    expect(open).toEqual([presence.id]);
  });

  it('a reply whose session tree the owner revoked never goes out (D-284 (8))', async () => {
    const { proposalId, treeId } = await sessionWithReply();
    await revokeTree(db.sql, treeId, 'owner:cli');
    await runOutbox(db.sql, gate);
    expect((await db.sql`SELECT status FROM proposals WHERE id = ${proposalId}`)[0]?.['status']).toBe('invalidated');
    expect(await db.sql`SELECT 1 FROM sim_outbox`).toEqual([]);
  });
});
