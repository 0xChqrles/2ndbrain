// The agent session tools of step 2 (plan A7, commit 15; D-277) through the real MCP endpoint and orch's hooks:
// mission_start and notify_owner; exactly-once of the effecting tools across a crashed activation's re-run (the key comes
// from the run's trigger, not the session); halt; the CoS's owner conversation resuming its engine session; handoff to a
// Project Lead, consumed by the Lead's next thread (D-340).
// Runs only with SBRAIN_TEST_DATABASE_URL.

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadModeCard } from '../src/core/modes.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { activationOf, createMcpServer, effectKey, type AgentTools } from '../src/gate/mcp.js';
import { agentTools } from '../src/orch/agenttools.js';
import { threadPack } from '../src/orch/pack.js';
import { appendMessage, openThread } from '../src/orch/threads.js';
import { leadTurnStage, openAppThread, postOwnerMessage } from '../src/orch/ownerturn.js';
import type { NotificationToDeliver, OwnerTurnInput, OwnerTurnPort } from '../src/orch/ports.js';
import type { OrchDeps } from '../src/orch/support.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));

const T0 = new Date('2026-12-01T09:00:00Z');

describe.skipIf(!TEST_DB_URL)('agent session tools (live database)', () => {
  let db: FreshDb;
  let server: Server;
  let mcpUrl: string;
  let orch: OrchDeps;
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', now: () => T0 };
  const delivered: string[] = [];
  const tools: AgentTools = {};

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('cos', 'cos', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)}),
      ('lead:perso', 'lead', 'agent', '{"workdir": "knowledge/perso"}', ${'0'.repeat(64)}),
      ('qreader', 'step', 'step', '{}', ${'0'.repeat(64)}),
      ('pl:acme', 'lead', 'agent', '{}', ${'0'.repeat(64)})`;
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)})
                 ON CONFLICT (id) DO UPDATE SET status = 'active', runtime = 'agent'`;
    orch = { sql: db.sql, gate, now: () => T0, steps: { notifier: { deliver: async (n: NotificationToDeliver) => {
      delivered.push(n.id);
      return { status: 'sent' as const };
    } } } as never };
    server = createMcpServer({ sql: db.sql, gate, tools });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    Object.assign(tools, agentTools(orch));
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await db.drop();
  });
  beforeEach(async () => {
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

  it('every session lists the same twelve tools; no consult tool (D-331)', async () => {
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'cli' });
    const res = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}` } });
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toEqual(['memory_search', 'memory_get', 'memory_state', 'message_find',
      'about_owner', 'memory_propose', 'action_submit', 'mission_start', 'notify_owner', 'message_draft', 'message_send', 'handoff']);
    const gone = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'consult_request', arguments: { to_agent: 'main', question: 'x' } } }),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}` } });
    expect(((await gone.json()) as { error?: { message: string } }).error?.message).toBe('unknown tool: consult_request');
  });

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
    // A message to a person goes through message_draft and message_send only (D-334).
    expect((await toolCall(first.token, 'action_submit', { type: 'chat.send',
      params: { channel: 'general', thread_key: null, text: 'Hi.' } })).payload).toEqual({ ok: false, error: 'use_message_send' });
    const params = { side: 'me', text: 'The deploy moved to 15:00.', due_at: null, thread_key: null };
    const act1 = await toolCall(first.token, 'action_submit', { type: 'commitment.record', params });
    const mis1 = await toolCall(first.token, 'mission_start', { brief: 'Compare three passport photo shops near home.', owner_agent: 'lead:perso' });
    const not1 = await toolCall(first.token, 'notify_owner', { text: 'I moved your deploy window to 15:00.\nNothing else changed.' });
    expect(act1.payload).toMatchObject({ ok: true, status: 'queued', deduped: false });
    expect(mis1.payload).toMatchObject({ ok: true, status: 'queued', deduped: false });
    expect(not1.payload).toMatchObject({ ok: true, deduped: false });
    // notify_owner posts in the caller's own Telegram topic (D-279).
    expect((await db.sql`SELECT topic FROM notifications WHERE id = ${String(not1.payload['notification_id'])}`)[0]).toEqual({ topic: 'cos' });

    // The turn crashed before its run was recorded: the re-run mints a new session and makes the same calls.
    const again = await runSession('cos', ref);
    const act2 = await toolCall(again.token, 'action_submit', { type: 'commitment.record', params });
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
    expect((await toolCall(next.token, 'action_submit', { type: 'commitment.record', params })).payload).toMatchObject({ ok: true, deduped: false });
    expect((await toolCall(next.token, 'mission_start', { brief: 'x', owner_agent: 'qreader' })).payload)
      .toEqual({ ok: false, error: 'unknown_owner_agent' }); // a step runs no mission
    // Messages to the owner never call the Writer (D-334).
    expect(await db.sql`SELECT 1 FROM runs WHERE agent_id = 'writer'`).toEqual([]);
  });

  it('every new tool refuses under halt, and nothing is written', async () => {
    const s = await runSession('cos', await uuid());
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    for (const [name, args] of [['mission_start', { brief: 'halted mission' }], ['notify_owner', { text: 'halted note' }],
      ['handoff', { to: 'pl:acme', note: 'halted handoff' }]] as const) {
      expect((await toolCall(s.token, name, args)).payload, name).toEqual({ ok: false, error: 'halted' });
    }
    expect(await db.sql`SELECT 1 FROM missions WHERE brief->>'brief' = 'halted mission'`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM handoffs WHERE note = 'halted handoff'`).toHaveLength(0);
  });

  it('handoff: once per call in an activation; the Lead\'s next thread has the note and the main thread so far, and consumes it (D-340)', async () => {
    const main = await openThread(db.sql, { agentId: 'main', surface: 'app', mode: 'discuss', domain: 'synthetic', projectId: null });
    await appendMessage(db.sql, main, { author: 'owner', text: 'The acme export breaks on empty rows.' });
    await appendMessage(db.sql, main, { author: 'agent', text: 'I see it in the parser. Want the Lead on it?' });
    const ask = await appendMessage(db.sql, main, { author: 'owner', text: 'Yes, hand it over.' });
    const note = 'Fix the export on empty rows: the parser skips the header. The owner wants a test with it.';
    const first = await runSession('main', ask.id);
    const h1 = await toolCall(first.token, 'handoff', { to: 'pl:acme', note });
    const h2 = await toolCall(first.token, 'handoff', { to: 'pl:acme', note });
    // The turn crashed and is re-run: a new session under the same trigger hands off nothing new.
    const again = await runSession('main', ask.id);
    const h3 = await toolCall(again.token, 'handoff', { to: 'pl:acme', note });
    expect(h1.payload).toMatchObject({ ok: true, deduped: false });
    expect(h2.payload).toMatchObject({ ok: true, deduped: true, handoff_id: h1.payload['handoff_id'] });
    expect(h3.payload).toMatchObject({ ok: true, deduped: true, handoff_id: h1.payload['handoff_id'] });
    expect(await db.sql`SELECT from_agent, to_agent, from_thread, upto_message, note FROM handoffs`).toEqual([
      { from_agent: 'main', to_agent: 'pl:acme', from_thread: main, upto_message: ask.id, note }]);
    expect((await toolCall(again.token, 'handoff', { to: 'pl:nobody', note: 'x' })).payload).toEqual({ ok: false, error: 'unknown_agent' });
    expect((await toolCall(again.token, 'handoff', { to: 'main', note: 'x' })).payload).toEqual({ ok: false, error: 'invalid_arguments' });
    // One line in the Lead's topic, once.
    expect(await db.sql`SELECT topic, body->>'what' AS what FROM notifications WHERE dedup_key = ${`handoff:${String(h1.payload['handoff_id'])}`}`)
      .toEqual([{ topic: 'pl:acme', what: expect.stringMatching(/^main handed off to pl:acme: Fix the export on empty rows/) as unknown }]);

    // The Lead's next thread, on any surface: its pack carries the note and the main thread up to the handoff.
    await appendMessage(db.sql, main, { author: 'agent', text: 'Handed to the acme Lead.' });
    const lead = await openThread(db.sql, { agentId: 'pl:acme', surface: 'telegram', mode: 'discuss', domain: 'synthetic', projectId: null });
    const pack = await threadPack({ sql: db.sql, now: T0, timeZone: 'UTC' }, lead);
    expect(pack.text).toContain(note);
    expect(pack.text).toContain('OWNER: The acme export breaks on empty rows.');
    expect(pack.text).toContain('MAIN: I see it in the parser. Want the Lead on it?');
    expect(pack.text).toContain('OWNER: Yes, hand it over.');
    expect(pack.text).not.toContain('Handed to the acme Lead.'); // after the handoff
    expect(pack.items).toContain(`handoff:${String(h1.payload['handoff_id'])}`);
    expect(await db.sql`SELECT consumed_by FROM handoffs`).toEqual([{ consumed_by: lead }]);
    expect((await threadPack({ sql: db.sql, now: T0, timeZone: 'UTC' }, lead)).hash).toBe(pack.hash); // stored: the same bytes
    // The next one has none: the row is consumed.
    const later = await openThread(db.sql, { agentId: 'pl:acme', surface: 'app', mode: 'discuss', domain: 'synthetic', projectId: null });
    expect((await threadPack({ sql: db.sql, now: T0, timeZone: 'UTC' }, later)).text).not.toContain(note);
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
    // A reply to the owner in the cockpit never calls the Writer (D-334).
    expect(await db.sql`SELECT 1 FROM runs WHERE agent_id = 'writer'`).toEqual([]);
  });
});
