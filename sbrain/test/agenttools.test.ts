// The agent session tools of step 2 (plan A7, commit 15; D-277) through the real MCP endpoint and orch's hooks:
// consult_request to any agent session (the callee run by a hook, here the fixture Lead), mission_start, notify_owner,
// case_get and case_update; exactly-once of the effecting tools across a crashed activation's re-run (the key comes
// from the run's trigger, not the session); halt; and the CoS's owner conversation resuming its engine session.
// Runs only with SBRAIN_TEST_DATABASE_URL.

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadModeCard } from '../src/core/modes.js';
import { sha256 } from '../src/core/hash.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, propose, recoverAtBoot, type GateDeps } from '../src/gate/gateway.js';
import { activationOf, createMcpServer, effectKey, type AgentTools, type ConsultToRun } from '../src/gate/mcp.js';
import { runLead } from '../src/harness/lead.js';
import { agentTools } from '../src/orch/agenttools.js';
import { leadTurnStage, openAppThread, postOwnerMessage } from '../src/orch/ownerturn.js';
import type { NotificationToDeliver, OwnerTurnInput, OwnerTurnPort } from '../src/orch/ports.js';
import type { OrchDeps } from '../src/orch/support.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));

const T0 = new Date('2026-12-01T09:00:00Z');
const goodReply = {
  answer: 'Lead Perso has the passport renewal: the appointment is on the 12th.',
  verdict: 'feasible', confidence: 0.9, risks: [], citations: [{ kind: 'doc', id: 'perso/LEAD.md' }],
};

describe.skipIf(!TEST_DB_URL)('agent session tools (live database)', () => {
  let db: FreshDb;
  let server: Server;
  let mcpUrl: string;
  let orch: OrchDeps;
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', now: () => T0 };
  const delivered: string[] = [];
  const ran: ConsultToRun[] = [];
  const tools: AgentTools = {};

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('cos', 'cos', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)}),
      ('lead:perso', 'lead', 'agent', '{"workdir": "knowledge/perso"}', ${'0'.repeat(64)}),
      ('qreader', 'step', 'step', '{}', ${'0'.repeat(64)})`;
    orch = { sql: db.sql, gate, now: () => T0, steps: { notifier: { deliver: async (n: NotificationToDeliver) => {
      delivered.push(n.id);
      return { status: 'sent' as const };
    } } } as never };
    server = createMcpServer({ sql: db.sql, gate, tools, consultHoldMs: 5_000 });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    // The callee runner serve wires (serve/consulter.ts runCallee): here the fixture Lead answers over HTTP.
    Object.assign(tools, agentTools(orch), {
      runConsult: (c: ConsultToRun) => {
        ran.push(c);
        void runLead({ agentId: c.callee.agentId, charter: 'charter', sessionToken: c.callee.token, mcpUrl, cwd: '/nonexistent',
          question: c.request.question, idleMs: 10_000, engine: { kind: 'fixture', reply: goodReply } });
      },
    } satisfies AgentTools);
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await db.drop();
  });
  beforeEach(async () => {
    ran.length = 0;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  const toolCall = async (token: string, name: string, args: unknown) => {
    const res = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args } }), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
    const body = (await res.json()) as { result?: { content: { text: string }[]; isError: boolean } };
    return { payload: JSON.parse(body.result?.content[0]?.text ?? '{}') as Record<string, any>, isError: body.result?.isError === true };
  };
  /** A session minted for a run of `agent` on (`kind`, `ref`), the way runStep mints one per attempt. */
  const runSession = async (agent: string, ref: string, kind = 'message') => {
    const s = await openSession(db.sql, gate, { agentId: agent, domain: 'synthetic', originChannel: 'web', priority: 'owner',
      treeId: ref });
    await db.sql`UPDATE runs SET status = 'failed', ended_at = now()
                 WHERE agent_id = ${agent} AND trigger_kind = ${kind} AND trigger_ref = ${ref} AND status = 'running'`;
    await db.sql`INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
                 VALUES (${s.id}, ${agent}, 'agent', ${kind}, ${ref}, ${ref}, ${'0'.repeat(64)}, '{}', 'running')`;
    return s;
  };
  const uuid = async (): Promise<string> => (await db.sql<{ id: string }[]>`SELECT uuidv7()::text AS id`)[0]?.id ?? '';

  it('the idempotency key comes from the activation: a re-run (new session, same trigger) keys the same', async () => {
    const ref = await uuid();
    const a = await runSession('cos', ref);
    const b = await runSession('cos', ref);
    expect(await activationOf(db.sql, a.id)).toBe(`run:cos:message:${ref}`);
    expect(await activationOf(db.sql, b.id)).toBe(await activationOf(db.sql, a.id));
    const chat = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'cli' });
    expect(await activationOf(db.sql, chat.id)).toBe(`session:${chat.id}`);
    expect(effectKey('cos', 'x', 'notify_owner', 'a')).not.toBe(effectKey('cos', 'x', 'notify_owner', 'b'));
    expect(effectKey('cos', 'x', 'notify_owner', 'a')).toMatch(/^k:[0-9a-f]{64}$/);
  });

  it('effecting tools run once across a crashed turn\'s re-run, and again for another trigger', async () => {
    const ref = await uuid();
    const first = await runSession('cos', ref);
    const params = { channel: 'general', thread_key: null, text: 'The deploy moved to 15:00.' };
    const act1 = await toolCall(first.token, 'action_submit', { type: 'chat.send', params });
    const mis1 = await toolCall(first.token, 'mission_start', { brief: 'Compare three passport photo shops near home.', owner_agent: 'lead:perso' });
    const not1 = await toolCall(first.token, 'notify_owner', { text: 'I moved your deploy window to 15:00.\nNothing else changed.' });
    expect(act1.payload).toMatchObject({ ok: true, status: 'queued', deduped: false });
    expect(mis1.payload).toMatchObject({ ok: true, status: 'queued', deduped: false });
    expect(not1.payload).toMatchObject({ ok: true, deduped: false });
    // notify_owner posts in the caller's own Telegram topic (D-279).
    expect((await db.sql`SELECT topic FROM notifications WHERE id = ${String(not1.payload['notification_id'])}`)[0]).toEqual({ topic: 'cos' });

    // The turn crashed before its run was recorded: the re-run mints a new session and makes the same calls.
    const again = await runSession('cos', ref);
    const act2 = await toolCall(again.token, 'action_submit', { type: 'chat.send', params });
    const mis2 = await toolCall(again.token, 'mission_start', { brief: 'Compare three passport photo shops near home.', owner_agent: 'lead:perso' });
    const not2 = await toolCall(again.token, 'notify_owner', { text: 'I moved your deploy window to 15:00.\nNothing else changed.' });
    expect(act2.payload).toMatchObject({ ok: true, deduped: true, action_id: act1.payload['action_id'] });
    expect(mis2.payload).toMatchObject({ ok: true, deduped: true, mission_id: mis1.payload['mission_id'] });
    expect(not2.payload).toMatchObject({ ok: true, deduped: true, notification_id: not1.payload['notification_id'] });
    expect(await db.sql`SELECT 1 FROM actions WHERE params->>'text' = ${params.text}`).toHaveLength(1);
    expect(await db.sql`SELECT task, payload->>'mission_id' AS m FROM jobs WHERE task = 'mission.run'`)
      .toEqual([{ task: 'mission.run', m: mis1.payload['mission_id'] }]);
    const [m] = await db.sql<{ owner_agent: string; created_by_agent: string; status: string; brief: Record<string, unknown> }[]>`
      SELECT owner_agent, created_by_agent, status, brief FROM missions`;
    expect(m).toMatchObject({ owner_agent: 'lead:perso', created_by_agent: 'cos', status: 'queued',
      brief: { v: 1, brief: 'Compare three passport photo shops near home.', title: null, repo: null } });
    const [n] = await db.sql<{ kind: string; body: Record<string, unknown> }[]>`SELECT kind, body FROM notifications WHERE kind = 'agent'`;
    expect(n?.body).toEqual({ what: 'cos: I moved your deploy window to 15:00.', text: 'I moved your deploy window to 15:00.\nNothing else changed.',
      session: expect.stringMatching(/^[0-9a-f-]{36}$/) }); // the writing session: an inbound re-run's seed (D-327)
    // Delivered at most once (now, or later by the notifier's policy), whatever the re-run did.
    expect(delivered.filter((id) => id === not1.payload['notification_id'])).toHaveLength(not1.payload['delivery'] === 'now' ? 1 : 0);

    // An explicit idem asks for a second effect in the same turn; another trigger (the next owner message) is another.
    expect((await toolCall(again.token, 'notify_owner', { text: 'I moved your deploy window to 15:00.\nNothing else changed.', idem: 'twice' }))
      .payload).toMatchObject({ ok: true, deduped: false });
    // urgent: true is the agent's call to interrupt the owner (D-322).
    const urgent = await toolCall(again.token, 'notify_owner', { text: 'The deploy is failing right now.', urgent: true });
    expect(urgent.payload).toMatchObject({ ok: true, deduped: false });
    expect((await db.sql`SELECT tier, reason FROM notifications WHERE id = ${String(urgent.payload['notification_id'])}`)[0])
      .toMatchObject({ tier: 'interrupt' });
    const next = await runSession('cos', await uuid());
    expect((await toolCall(next.token, 'action_submit', { type: 'chat.send', params })).payload).toMatchObject({ ok: true, deduped: false });
    expect((await toolCall(next.token, 'mission_start', { brief: 'x', owner_agent: 'qreader' })).payload)
      .toEqual({ ok: false, error: 'unknown_owner_agent' }); // a step runs no mission
  });

  it('consult_request asks any agent session; the callee answers through the hook; asking again reads the same consult', async () => {
    const s = await runSession('cos', await uuid());
    const r = await toolCall(s.token, 'consult_request', { to_agent: 'lead:perso', question: 'Where is the passport renewal?', want: 'status', wait_s: 5 });
    expect(r.payload).toMatchObject({ ok: true, status: 'answered', reply: { verdict: 'feasible', answer: goodReply.answer } });
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({ callee: { agentId: 'lead:perso' }, request: { want: 'status', mode: 'quick' } });
    const again = await toolCall(s.token, 'consult_request', { to_agent: 'lead:perso', question: 'Where is the passport renewal?', wait_s: 1 });
    expect(again.payload).toMatchObject({ ok: true, status: 'answered', consult_id: r.payload['consult_id'] });
    expect(ran).toHaveLength(1); // asked once
    const [row] = await db.sql<{ from_agent: string; to_agent: string; status: string }[]>`
      SELECT from_agent, to_agent, status FROM agent_messages WHERE id = ${r.payload['consult_id']}`;
    expect(row).toEqual({ from_agent: 'cos', to_agent: 'lead:perso', status: 'answered' });
    // A step has no session to answer with; an errand hands work over (its own prompt line, harness/prompt.ts).
    expect((await toolCall(s.token, 'consult_request', { to_agent: 'qreader', question: 'x' })).payload)
      .toEqual({ ok: false, error: 'target_not_allowed' });
    // Without a callee runner nothing is asked.
    const run = tools.runConsult;
    delete tools.runConsult;
    try {
      expect((await toolCall(s.token, 'consult_request', { to_agent: 'lead:perso', question: 'y' })).payload).toEqual({ ok: false, error: 'unavailable' });
    } finally {
      if (run) tools.runConsult = run;
    }
  });

  it('a consult callee\'s effect runs once across a crash: boot recovery cancels the consult, the re-ask\'s callee dedups', async () => {
    const callees: ConsultToRun[] = [];
    const run = tools.runConsult;
    tools.runConsult = (c) => void callees.push(c); // the callee is driven by hand below, then "dies" with serve
    try {
      const ref = await uuid();
      const ask = { to_agent: 'lead:perso', question: 'Please tell the family thread the dinner moved to 20:00.', want: 'errand', wait_s: 0 };
      const params = { channel: 'family', thread_key: null, text: 'Dinner moved to 20:00.' };
      const caller1 = await runSession('cos', ref);
      expect((await toolCall(caller1.token, 'consult_request', ask)).payload).toMatchObject({ ok: true, status: 'pending' });
      const first = callees[0];
      if (!first) throw new Error('no callee');
      const act1 = await toolCall(first.callee.token, 'action_submit', { type: 'chat.send', params });
      expect(act1.payload).toMatchObject({ ok: true, status: 'queued', deduped: false });

      // serve crashes before either run is ok; boot recovery cancels the open consult and closes the callee's session.
      await recoverAtBoot(db.sql, gate);
      expect((await db.sql<{ status: string }[]>`SELECT status FROM agent_messages WHERE id = ${first.messageId}`)[0]?.status).toBe('cancelled');

      // The CoS turn re-runs (new session, same trigger) and asks again: a new consult and a new callee session...
      const caller2 = await runSession('cos', ref);
      expect((await toolCall(caller2.token, 'consult_request', ask)).payload).toMatchObject({ ok: true, status: 'pending' });
      const second = callees[1];
      if (!second) throw new Error('no second callee');
      expect(second.messageId).not.toBe(first.messageId);
      expect(await activationOf(db.sql, second.callee.sessionId)).toBe(await activationOf(db.sql, first.callee.sessionId));
      // ...whose same call finds the first action: the message goes out once.
      const act2 = await toolCall(second.callee.token, 'action_submit', { type: 'chat.send', params });
      expect(act2.payload).toMatchObject({ ok: true, deduped: true, action_id: act1.payload['action_id'] });
      expect(await db.sql`SELECT 1 FROM actions WHERE params->>'text' = ${params.text}`).toHaveLength(1);

      // Another question (or another caller activation) is another activation.
      const other = await runSession('cos', await uuid());
      await toolCall(other.token, 'consult_request', { ...ask, wait_s: 0 });
      const third = callees[2];
      if (!third) throw new Error('no third callee');
      expect(await activationOf(db.sql, third.callee.sessionId)).not.toBe(await activationOf(db.sql, first.callee.sessionId));
    } finally {
      if (run) tools.runConsult = run;
    }
  });

  it('case_get reads a case; case_update closes it once (guarded on the revision) or restarts a paused one', async () => {
    const s = await runSession('cos', await uuid());
    const [ev] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      VALUES ('sim', 'synthetic', 'in', 'case-ev', 1, ${T0}, 'sim:perso:1', 'Can you send me the photos?', ${sha256('p')}, 'external')
      RETURNING id`;
    const [c] = await db.sql<{ id: string }[]>`
      INSERT INTO cases (domain, thread_key, ask_hash, state, source_event) VALUES ('synthetic', 'sim:perso:1', ${sha256('a')}, 'drafting', ${ev?.id ?? null})
      RETURNING id`;
    if (!c) throw new Error('no case');
    const got = await toolCall(s.token, 'case_get', { case_id: c.id });
    expect(got.payload).toMatchObject({ ok: true, case: { id: c.id, state: 'drafting', revision: 0, ask: null, proposals: [], consults: [],
      thread: [expect.objectContaining({ text: 'Can you send me the photos?', direction: 'in' })] } });
    await db.sql`UPDATE cases SET state = 'paused' WHERE id = ${c.id}`; // a case a halt paused is the owner's (D-284)
    expect((await toolCall(s.token, 'case_update', { case_id: c.id, op: 'close' })).payload).toEqual({ ok: false, error: 'paused_by_halt:owner_decides' });
    await db.sql`UPDATE cases SET state = 'drafting' WHERE id = ${c.id}`;
    expect((await toolCall(s.token, 'case_update', { case_id: c.id, op: 'close', revision: 3 })).payload).toEqual({ ok: false, error: 'revision:0' });
    expect((await toolCall(s.token, 'case_update', { case_id: c.id, op: 'close', revision: 0 })).payload)
      .toEqual({ ok: true, state: 'closed_silent', revision: 0 });
    expect((await toolCall(s.token, 'case_update', { case_id: c.id, op: 'close' })).payload).toEqual({ ok: true, state: 'closed_silent', revision: 0 });
    const [t] = await db.sql<{ by: string }[]>`SELECT by FROM case_transitions WHERE case_id = ${c.id} AND to_state = 'closed_silent'`;
    expect(t?.by).toBe('agent:cos');
    expect((await toolCall(s.token, 'case_update', { case_id: c.id, op: 'restart' })).payload).toEqual({ ok: false, error: 'invalid_arguments' });
    expect((await toolCall(s.token, 'case_get', { case_id: '00000000-0000-7000-8000-000000000000' })).payload).toEqual({ ok: false, error: 'not_found' });
  });

  it('case_update close and the case proposal are serialized on the case row: no reply is queued for a closed case', async () => {
    const s = await runSession('cos', await uuid());
    const draftingCase = async (n: string): Promise<string> => {
      const [c] = await db.sql<{ id: string }[]>`
        INSERT INTO cases (domain, thread_key, ask_hash, state) VALUES ('synthetic', ${`sim:race:${n}`}, ${sha256(n)}, 'drafting') RETURNING id`;
      if (!c) throw new Error('no case');
      return c.id;
    };
    const reply = (caseId: string, text: string) => propose(db.sql, gate, { sessionId: s.id, caseId, what: 'Reply', why: 'Asked',
      recommend: 'Send', actions: [{ type: 'chat.send', params: { channel: 'general', thread_key: null, text } }] });

    // The proposal first (auto: its reply is queued at once, D-241), the case still `drafting`: the close is refused.
    const a = await draftingCase('a');
    expect(await reply(a, 'On my way.')).toMatchObject({ ok: true, status: 'approved' });
    expect((await toolCall(s.token, 'case_update', { case_id: a, op: 'close' })).payload).toEqual({ ok: false, error: 'proposed' });
    expect((await db.sql<{ state: string }[]>`SELECT state FROM cases WHERE id = ${a}`)[0]?.state).toBe('drafting');

    // The close first: the proposal is refused and nothing is queued.
    const b = await draftingCase('b');
    expect((await toolCall(s.token, 'case_update', { case_id: b, op: 'close', revision: 0 })).payload)
      .toEqual({ ok: true, state: 'closed_silent', revision: 0 });
    expect(await reply(b, 'Too late.')).toMatchObject({ ok: false, reason: 'case_closed' });
    expect(await db.sql`SELECT 1 FROM actions WHERE params->>'text' = 'Too late.'`).toHaveLength(0);
  });

  it('every new tool refuses under halt, and nothing is written', async () => {
    const s = await runSession('cos', await uuid());
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    for (const [name, args] of [['mission_start', { brief: 'halted mission' }], ['notify_owner', { text: 'halted note' }],
      ['consult_request', { to_agent: 'lead:perso', question: 'halted?' }], ['case_get', { case_id: await uuid() }],
      ['case_update', { case_id: await uuid(), op: 'close' }]] as const) {
      expect((await toolCall(s.token, name, args)).payload, name).toEqual({ ok: false, error: 'halted' });
    }
    expect(await db.sql`SELECT 1 FROM missions WHERE brief->>'brief' = 'halted mission'`).toHaveLength(0);
    expect(ran).toHaveLength(0);
  });

  it('a cockpit conversation with the CoS resumes its engine session from turn to turn (§5.5)', async () => {
    const calls: OwnerTurnInput[] = [];
    const port: OwnerTurnPort = {
      loadMode: (m) => loadModeCard(m, SYSTEM_DIR),
      async turn(i) {
        calls.push(i);
        return { text: `Reply ${calls.length}.`, engineSessionId: i.engineSessionId ?? '0193a5c4-0000-7000-8000-000000000001' };
      },
    };
    const opened = await openAppThread(db.sql, gate, { agentId: 'cos', mode: 'quick' });
    if (!opened.ok) throw new Error(opened.reason);
    expect(await openAppThread(db.sql, gate, { agentId: 'qreader' })).toEqual({ ok: false, reason: 'no_agent' });
    for (const text of ['What is on today?', 'And tomorrow?']) {
      const m = await postOwnerMessage(db.sql, opened.threadId, { text, now: T0 });
      if (!m.ok) throw new Error(m.reason);
      await leadTurnStage({ sql: db.sql, gate, ownerTurn: port }, opened.threadId, m.messageId);
      await db.sql`UPDATE jobs SET status = 'done' WHERE task = 'lead.turn'`;
    }
    expect(calls.map((c) => [c.agentId, c.projectId, c.engineSessionId])).toEqual([
      ['cos', null, null], ['cos', null, '0193a5c4-0000-7000-8000-000000000001']]);
    expect(calls[1]?.history).toEqual([{ author: 'owner', text: 'What is on today?' }, { author: 'agent', text: 'Reply 1.' }]);
    const [t] = await db.sql<{ engine_session_id: string; domain: string }[]>`SELECT engine_session_id, domain FROM threads WHERE id = ${opened.threadId}`;
    expect(t).toEqual({ engine_session_id: '0193a5c4-0000-7000-8000-000000000001', domain: 'synthetic' });
    // Each turn is a run on the owner's message: its session is the one effecting tools key on.
    expect(await db.sql`SELECT agent_id, runtime, trigger_kind, status FROM runs WHERE trigger_kind = 'message' AND agent_id = 'cos'
                        AND tree_id IN (SELECT id FROM messages WHERE thread_id = ${opened.threadId}) ORDER BY started_at`).toEqual([
      { agent_id: 'cos', runtime: 'agent', trigger_kind: 'message', status: 'ok' },
      { agent_id: 'cos', runtime: 'agent', trigger_kind: 'message', status: 'ok' }]);
  });
});
