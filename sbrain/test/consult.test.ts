// Consults through the gate and its MCP endpoint (issue #10): bounds (ORGANIZATION.md §6.3), the reply path through
// the real HTTP endpoint with the deterministic `fixture` Lead (D-74), timeouts and late replies (§6.4), and the
// read-only memory tools. Runs only with SBRAIN_TEST_DATABASE_URL.

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import { awaitConsultReply, CONSULT_BOUNDS, consultRequest, expireConsults, type ConsultRequestInput } from '../src/gate/consult.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { createMcpServer, MCP_TOOLS, type ConsultReplied } from '../src/gate/mcp.js';
import type { ConsultRequest } from '../src/core/protocol.js';
import { sha256 } from '../src/core/hash.js';
import { runLead } from '../src/harness/lead.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const T0 = new Date('2026-12-01T09:00:00Z');
let now = T0;
const deps: GateDeps = { registry: m0Registry(), timeZone: 'UTC', now: () => now };

const ask = (question: string, mode: 'quick' | 'thorough' = 'quick'): ConsultRequest => ({
  v: 1, question, why: 'Alex asked in #runtime', want: 'feasibility', mode, context_refs: [],
});
const goodReply = {
  answer: 'Yes: strategies are pluggable through the Strategy interface; a new one is a file plus a registry line.',
  verdict: 'feasible',
  confidence: 0.8,
  est_effort: '1d',
  risks: ['No tests cover strategy selection'],
  citations: [{ kind: 'code', id: 'scheduler/strategy.ts:1-20' }],
};

describe.skipIf(!TEST_DB_URL)('consults through the gate (live database)', () => {
  let db: FreshDb;
  let server: Server;
  let mcpUrl: string;
  const replied: ConsultReplied[] = [];

  beforeAll(async () => {
    db = await freshDb();
    const def = (consult?: unknown) => db.sql.json({ charter: 'test', ...(consult ? { consult } : {}) } as never);
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('cos', 'cos', 'step', ${def()}, ${'0'.repeat(64)}),
      ('pl:runtime', 'project_lead', 'agent', ${def({ targets: ['pl:*'], max_depth: 1 })}, ${'0'.repeat(64)}),
      ('pl:other', 'project_lead', 'agent', ${def({ targets: ['pl:*'], max_depth: 1 })}, ${'0'.repeat(64)}),
      ('qreader', 'qreader', 'step', ${def()}, ${'0'.repeat(64)})`;
    const [ent] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('person', 'Alex') RETURNING id`;
    for (const [i, text] of ['Can the scheduler do weighted fair queuing?', 'Lunch on Friday', 'Re: scheduler strategy rewrite'].entries()) {
      await db.sql`
        INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id,
                            text, content_hash, origin)
        VALUES ('sim', 'synthetic', 'in', ${`m${i}`}, 1, ${new Date(T0.getTime() - (3 - i) * 3_600_000)}, 'sim:runtime:1',
                ${ent?.id ?? null}, ${text}, ${sha256(text)}, 'external')`;
    }
    server = createMcpServer({ sql: db.sql, gate: deps, onConsultReply: (e) => void replied.push(e) });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    const [{ broken } = { broken: 'x' }] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(broken).toBeNull();
    await db.drop();
  });
  beforeEach(async () => {
    now = T0;
    replied.length = 0;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  const cos = (budgetTokens = 1_000_000) =>
    openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 3600, budgetTokens });
  const consult = async (q: string, extra: Partial<ConsultRequestInput> = {}) => {
    const s = await cos();
    const r = await consultRequest(db.sql, deps, { fromSessionId: s.id, toAgent: 'pl:runtime', request: ask(q), ...extra });
    if (!r.ok) throw new Error(`consult refused: ${r.reason}`);
    return { sender: s, ...r };
  };
  const rpc = async (token: string, method: string, params?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers } });
    return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as Record<string, any>) };
  };
  const toolCall = async (token: string, name: string, args: unknown) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    const text = r.body?.['result']?.content?.[0]?.text as string | undefined;
    return { ...r, payload: text ? (JSON.parse(text) as Record<string, any>) : null, isError: r.body?.['result']?.isError === true };
  };

  it('main path: consult → fixture Lead over HTTP → consult.reply row → the caller sees it', async () => {
    const c = await consult('Could we support a new scheduling strategy by Friday?');
    expect(c.callee.agentId).toBe('pl:runtime');
    expect(c.callee.budgetTokens).toBe(500_000); // 0.5 × the CoS session's remaining budget
    expect(await awaitConsultReply(db.sql, deps, { messageId: c.messageId })).toMatchObject({ status: 'pending' });

    const lead = await runLead({ agentId: 'pl:runtime', charter: 'charter', sessionToken: c.callee.token, mcpUrl, cwd: '/nonexistent',
      question: 'Could we support a new scheduling strategy by Friday?', timeoutMs: 10_000,
      engine: { kind: 'fixture', reply: goodReply } });
    expect(lead.status).toBe('replied');
    expect(lead.replyMessageId).toMatch(/^[0-9a-f-]{36}$/);

    const r = await awaitConsultReply(db.sql, deps, { messageId: c.messageId });
    expect(r.status).toBe('answered');
    if (r.status !== 'answered') return;
    expect(r.replyId).toBe(lead.replyMessageId);
    expect(r.reply).toMatchObject({ v: 1, verdict: 'feasible', blockers: [], related_work: [], needs_owner: null });
    expect(r.late).toBe(false);
    expect(replied).toEqual([{ requestId: c.messageId, replyId: lead.replyMessageId, caseId: null, late: false }]);

    const rows = await db.sql<{ kind: string; status: string; from_agent: string; to_agent: string; depth: number; hop_path: string[] }[]>`
      SELECT kind, status, from_agent, to_agent, depth, hop_path FROM agent_messages WHERE corr_id = ${c.messageId} ORDER BY created_at, kind DESC`;
    expect(rows).toEqual([
      { kind: 'consult.request', status: 'answered', from_agent: 'cos', to_agent: 'pl:runtime', depth: 1, hop_path: ['cos', 'pl:runtime'] },
      { kind: 'consult.reply', status: 'open', from_agent: 'pl:runtime', to_agent: 'cos', depth: 1, hop_path: ['cos', 'pl:runtime'] },
    ]);
    // Both writes are evaluated internal actions with a builtin execution.
    const acts = await db.sql<{ type: string; decision: string; status: string; ex: string }[]>`
      SELECT a.type, a.decision, a.status, e.authorization_kind AS ex FROM actions a JOIN executions e ON e.action_id = a.id
      WHERE a.session_id IN (${c.sender.id}, ${c.callee.sessionId}) ORDER BY a.created_at, a.type DESC`;
    expect(acts.map((a) => `${a.type}:${a.decision}:${a.status}:${a.ex}`)).toEqual([
      'consult.request:allow:succeeded:builtin', 'consult.reply:allow:succeeded:builtin']);

    // A second answer is refused: one consult, one reply.
    const again = await toolCall(c.callee.token, 'consult_reply', goodReply);
    expect(again.isError).toBe(true);
    expect(again.payload).toMatchObject({ ok: false, error: 'already_answered' });
  });

  it('an invalid reply comes back as a tool error naming the fields, and a corrected one lands', async () => {
    const c = await consult('Invalid then valid?');
    const bad = await toolCall(c.callee.token, 'consult_reply', { ...goodReply, verdict: 'maybe', citations: [] });
    expect(bad.isError).toBe(true);
    expect(bad.payload?.['error']).toBe('schema');
    expect((bad.payload?.['issues'] as string[]).join(' ')).toMatch(/verdict.*citations|citations.*verdict/s);
    const good = await toolCall(c.callee.token, 'consult_reply', { ...goodReply, related_work: [{ kind: 'run', id: 'forged' }] });
    expect(good.payload).toMatchObject({ ok: true });
    const r = await awaitConsultReply(db.sql, deps, { messageId: c.messageId });
    expect(r.status === 'answered' && r.reply.related_work).toEqual([]); // gate-filled, never agent-supplied
  });

  describe('MCP transport', () => {
    it('lists every tool to every session (no capability set, D-256); consult_reply answers only a consult', async () => {
      const c = await consult('Which tools?');
      const init = await rpc(c.callee.token, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
      expect(init.body?.['result']).toMatchObject({ protocolVersion: '2025-11-25', serverInfo: { name: 'sbrain' }, capabilities: { tools: {} } });
      const callee = await rpc(c.callee.token, 'tools/list');
      expect((callee.body?.['result']?.tools as { name: string }[]).map((t) => t.name).sort()).toEqual([...MCP_TOOLS].sort());
      const caller = await rpc(c.sender.token, 'tools/list');
      expect((caller.body?.['result']?.tools as { name: string }[]).map((t) => t.name).sort()).toEqual([...MCP_TOOLS].sort());
      const refused = await toolCall(c.sender.token, 'consult_reply', goodReply);
      expect(refused).toMatchObject({ isError: true, payload: { ok: false, error: 'no_consult_for_session' } });
      expect((await rpc(c.sender.token, 'tools/call', { name: 'repo_merge', arguments: {} })).body?.['error']?.code).toBe(-32602);
    });

    it('an owner Lead session proposes claims with memory_propose and finds them with memory_search (M2)', async () => {
      const owner = await openSession(db.sql, deps, { agentId: 'pl:runtime', domain: 'synthetic', originChannel: 'cli',
        ttlSeconds: 600, budgetTokens: 1, priority: 'owner' });
      const tools = await rpc(owner.token, 'tools/list');
      expect((tools.body?.['result']?.tools as { name: string }[]).map((t) => t.name).sort())
        .toEqual([...MCP_TOOLS].sort());
      const call = async (name: string, args: unknown) => {
        const r = await rpc(owner.token, 'tools/call', { name, arguments: args });
        const content = (r.body?.['result'] as { content: { text: string }[] } | undefined)?.content[0]?.text ?? '{}';
        return JSON.parse(content) as Record<string, unknown>;
      };
      const p = await call('memory_propose', { kind: 'decision', text: 'EDF stays non-preemptive in v1' });
      expect(p).toMatchObject({ ok: true, status: 'proposed' });
      expect(await call('memory_propose', { kind: 'fact', text: 'x', status: 'confirmed' })).toMatchObject({ ok: false });
      expect(await call('memory_propose', { kind: 'commitment', text: 'x' })).toMatchObject({ ok: false });
      const found = await call('memory_search', { query: 'preemptive EDF' });
      expect(found['hits']).toEqual([expect.objectContaining({ type: 'claim', id: p['claim_id'], kind: 'decision',
        status: 'proposed', origin: 'agent' })]);
      expect(await call('memory_get', { id: p['claim_id'] })).toMatchObject({ ok: true,
        claim: { kind: 'decision', status: 'proposed', origin: 'agent', clean_chain: true, evidence: [] } });
    });

    it('a consult reply\'s proposed_claims become proposed claims; a bad one is dropped, the reply still lands', async () => {
      const c = await consult('Claims in replies?');
      const r = await rpc(c.callee.token, 'tools/call', { name: 'consult_reply', arguments: { ...goodReply,
        proposed_claims: [{ kind: 'risk', text: 'no perf benchmark yet' },
          { kind: 'fact', text: 'bad evidence', evidence: [{ event_id: '00000000-0000-7000-8000-000000000000' }] }] } });
      const content = JSON.parse((r.body?.['result'] as { content: { text: string }[] }).content[0]?.text ?? '{}') as { ok: boolean; message_id: string };
      expect(content.ok).toBe(true);
      const rows = await db.sql<{ kind: string; status: string; origin: string; reply: string }[]>`
        SELECT kind, status, origin, attrs->>'consult_reply' AS reply FROM claims WHERE attrs->>'consult_reply' = ${content.message_id}`;
      expect(rows).toEqual([{ kind: 'risk', status: 'proposed', origin: 'agent', reply: content.message_id }]);
      const [body] = await db.sql<{ body: Record<string, unknown> }[]>`SELECT body FROM agent_messages WHERE id = ${content.message_id}`;
      expect(body?.body).not.toHaveProperty('proposed_claims');
    });

    it('refuses bad auth, other methods and unknown protocol versions; accepts notifications', async () => {
      const c = await consult('Transport edges?');
      expect((await rpc('x'.repeat(43), 'tools/list')).status).toBe(401);
      expect((await fetch(mcpUrl, { method: 'POST', body: '{}' })).status).toBe(401);
      expect((await fetch(mcpUrl, { headers: { authorization: `Bearer ${c.callee.token}` } })).status).toBe(405);
      expect((await rpc(c.callee.token, 'server/discover', {}, { 'mcp-protocol-version': '2026-07-28' })).status).toBe(400);
      const note = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${c.callee.token}` } });
      expect(note.status).toBe(202);
      expect((await rpc(c.callee.token, 'resources/list')).body?.['error']?.code).toBe(-32601);
      const bad = await fetch(mcpUrl, { method: 'POST', body: '{not json', headers: { authorization: `Bearer ${c.callee.token}` } });
      expect(bad.status).toBe(400);
    });

    it('a closed or expired session is unauthorized', async () => {
      const c = await consult('Expiry?');
      now = new Date(T0.getTime() + 2 * 3_600_000); // past the callee session's TTL (deadline + margin)
      expect((await rpc(c.callee.token, 'tools/list')).status).toBe(401);
    });
  });

  describe('bounds (§6.3)', () => {
    it('any role may consult any agent session (D-256, D-277); an unknown target or a step is refused', async () => {
      const q = await openSession(db.sql, deps, { agentId: 'qreader', domain: 'synthetic', originChannel: 'event', ttlSeconds: 60, budgetTokens: 1000 });
      expect(await consultRequest(db.sql, deps, { fromSessionId: q.id, toAgent: 'pl:runtime', request: ask('x') }))
        .toMatchObject({ ok: true });
      const s = await cos();
      expect(await consultRequest(db.sql, deps, { fromSessionId: s.id, toAgent: 'pl:nope', request: ask('x') }))
        .toEqual({ ok: false, reason: 'unknown_or_inactive_target' });
      expect(await consultRequest(db.sql, deps, { fromSessionId: s.id, toAgent: 'qreader', request: ask('x') }))
        .toEqual({ ok: false, reason: 'target_not_allowed' });
    });

    it('a consult callee is a child session of its caller, one level deeper', async () => {
      const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1000 });
      const c = await consultRequest(db.sql, deps, { fromSessionId: s.id, toAgent: 'pl:runtime', request: ask('caps?') });
      if (!c.ok) throw new Error(c.reason);
      const [row] = await db.sql<{ depth: number; parent_id: string; origin_channel: string }[]>`
        SELECT depth, parent_id, origin_channel FROM sessions WHERE id = ${c.callee.sessionId}`;
      expect(row).toMatchObject({ depth: 1, parent_id: s.id, origin_channel: 'consult' });
    });

    it('depth, cycles and duplicates', async () => {
      const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1_000_000 });
      const a = await consultRequest(db.sql, deps, { fromSessionId: s.id, toAgent: 'pl:runtime', request: ask('depth') });
      if (!a.ok) throw new Error(a.reason);
      expect(await consultRequest(db.sql, deps, { fromSessionId: s.id, toAgent: 'pl:runtime', request: ask('depth') }))
        .toEqual({ ok: false, reason: 'duplicate', existing: a.messageId });
      // Lead → Lead (depth 2) is allowed; back to a Lead already on the path is a cycle.
      expect(await consultRequest(db.sql, deps, { fromSessionId: a.callee.sessionId, toAgent: 'pl:runtime', request: ask('loop') }))
        .toEqual({ ok: false, reason: 'cycle' });
      const b = await consultRequest(db.sql, deps, { fromSessionId: a.callee.sessionId, toAgent: 'pl:other', request: ask('hop') });
      if (!b.ok) throw new Error(b.reason);
      const [m] = await db.sql<{ depth: number; hop_path: string[] }[]>`SELECT depth, hop_path FROM agent_messages WHERE id = ${b.messageId}`;
      expect(m).toEqual({ depth: 2, hop_path: ['cos', 'pl:runtime', 'pl:other'] });
      // Depth 3 is the ceiling (ORGANIZATION §6.3, D-277): a third hop is allowed, a fourth refused.
      await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('pl:third', 'project_lead', 'agent', '{}', ${'0'.repeat(64)}),
                   ('pl:fourth', 'project_lead', 'agent', '{}', ${'0'.repeat(64)}) ON CONFLICT DO NOTHING`;
      const c3 = await consultRequest(db.sql, deps, { fromSessionId: b.callee.sessionId, toAgent: 'pl:third', request: ask('deep') });
      if (!c3.ok) throw new Error(c3.reason);
      expect(await consultRequest(db.sql, deps, { fromSessionId: c3.callee.sessionId, toAgent: 'pl:fourth', request: ask('deeper') }))
        .toEqual({ ok: false, reason: 'depth' });
    });

    it('fan-out per session and per case, and the child budget halves what remains', async () => {
      const s = await cos(1000);
      const one = await consultRequest(db.sql, deps, { fromSessionId: s.id, toAgent: 'pl:runtime', request: ask('f1') });
      const two = await consultRequest(db.sql, deps, { fromSessionId: s.id, toAgent: 'pl:other', request: ask('f2') });
      expect(one.ok && one.callee.budgetTokens).toBe(500);
      expect(two.ok && two.callee.budgetTokens).toBe(250); // the first child's reservation counts until it closes
      const three = await consultRequest(db.sql, deps, { fromSessionId: s.id, toAgent: 'pl:runtime', request: ask('f3') });
      expect(three.ok && three.callee.budgetTokens).toBe(125);
      expect(await consultRequest(db.sql, deps, { fromSessionId: s.id, toAgent: 'pl:runtime', request: ask('f4') }))
        .toEqual({ ok: false, reason: 'fanout_session' }); // three per turn (§6.3)

      const tiny = await cos(1);
      expect(await consultRequest(db.sql, deps, { fromSessionId: tiny.id, toAgent: 'pl:runtime', request: ask('broke') }))
        .toEqual({ ok: false, reason: 'budget' });
      const capped = await cos(1000);
      const c = await consultRequest(db.sql, deps, { fromSessionId: capped.id, toAgent: 'pl:runtime', request: ask('cap'), requestedBudgetTokens: 100 });
      expect(c.ok && c.callee.budgetTokens).toBe(100);

      const [kase] = await db.sql<{ id: string }[]>`
        INSERT INTO cases (domain, thread_key, ask_hash) VALUES ('synthetic', 'sim:runtime:9', ${sha256('ask')}) RETURNING id`;
      const caseId = kase?.id ?? null;
      for (const i of [1, 2, 3, 4, 5]) {
        const r = await consultRequest(db.sql, deps, { fromSessionId: (await cos()).id, toAgent: 'pl:runtime', caseId, request: ask(`case ${i}`) });
        expect(r.ok).toBe(true);
      }
      expect(await consultRequest(db.sql, deps, { fromSessionId: (await cos()).id, toAgent: 'pl:runtime', caseId, request: ask('case 6') }))
        .toEqual({ ok: false, reason: 'fanout_case' }); // five open per case (§6.3)
    });

    it('action_submit queues an action at once; ask:true waits for the owner; idem dedups; errors queue nothing (D-258)', async () => {
      // As serve runs the gate (containment `require`): a caseless chat.send has no Writer draft to check (D-259).
      deps.containment = 'require';
      try {
        await actionSubmitFlow();
      } finally {
        delete deps.containment;
      }
    });

    it('the owner\'s ask_actions applies to action_submit too: a listed type waits for a card (D-259)', async () => {
      const s = await cos();
      await db.sql`INSERT INTO owner_settings (key, value) VALUES ('ask_actions', '["chat.send"]')
                   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      try {
        const r = await toolCall(s.token, 'action_submit', { type: 'chat.send',
          params: { channel: 'general', thread_key: null, text: 'Freeze starts Monday.' } });
        expect(r.payload).toMatchObject({ ok: true, status: 'awaiting_approval', deduped: false });
        const [p] = await db.sql<{ status: string; recommend: string }[]>`
          SELECT status, recommend FROM proposals WHERE id = ${r.payload?.['proposal_id']}`;
        expect(p).toEqual({ status: 'pending', recommend: 'Approve to run it' });
        expect(await db.sql`SELECT 1 FROM executions WHERE action_id = ${r.payload?.['action_id']}`).toHaveLength(0);
      } finally {
        await db.sql`DELETE FROM owner_settings WHERE key = 'ask_actions'`;
      }
    });

    async function actionSubmitFlow(): Promise<void> {
      const s = await cos();
      const send = (args: Record<string, unknown>) => toolCall(s.token, 'action_submit', args);
      const params = { channel: 'general', thread_key: null, text: 'Deploy window moved to 15:00.' };
      // the default: approved by the gate, queued in the outbox without an approval
      const r = await send({ type: 'chat.send', params, idem: 'deploy-window-1' });
      expect(r).toMatchObject({ isError: false, payload: { ok: true, status: 'queued', deduped: false } });
      const [x] = await db.sql<{ kind: string; approval: string | null; status: string }[]>`
        SELECT authorization_kind AS kind, authorization_id AS approval, status FROM executions WHERE action_id = ${r.payload?.['action_id']}`;
      expect(x).toEqual({ kind: 'auto', approval: null, status: 'queued' });
      // a retry with the same idem returns the first one, never a second action
      const again = await send({ type: 'chat.send', params, idem: 'deploy-window-1' });
      expect(again.payload).toMatchObject({ ok: true, deduped: true, proposal_id: r.payload?.['proposal_id'], action_id: r.payload?.['action_id'] });
      expect(await db.sql`SELECT 1 FROM executions x JOIN actions a ON a.id = x.action_id WHERE a.params->>'text' = ${params.text}`)
        .toHaveLength(1);
      // ask: true makes a pending card for the owner, nothing queued
      const asked = await send({ type: 'chat.send', params: { ...params, text: 'Should we move the deploy window?' }, ask: true,
        why: 'The CI queue is long this afternoon' });
      expect(asked.payload).toMatchObject({ ok: true, status: 'awaiting_approval', deduped: false });
      const [p] = await db.sql<{ status: string; why: string }[]>`SELECT status, why FROM proposals WHERE id = ${asked.payload?.['proposal_id']}`;
      expect(p).toEqual({ status: 'pending', why: 'The CI queue is long this afternoon' });
      expect(await db.sql`SELECT 1 FROM executions WHERE action_id = ${asked.payload?.['action_id']}`).toHaveLength(0);
      // refusals name why, and queue nothing
      expect((await send({ type: 'repo.merge', params: {} })).payload).toEqual({ ok: false, error: 'unknown_action' });
      expect((await send({ type: 'chat.send', params: { channel: 'general' } })).payload).toEqual({ ok: false, error: 'schema' });
      expect((await send({ type: 'chat.send', params, extra: 1 })).payload).toEqual({ ok: false, error: 'invalid_arguments' });
      expect((await send({ type: 'chat.send', params, idem: '' })).payload).toEqual({ ok: false, error: 'invalid_arguments' });
      await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
      expect((await send({ type: 'chat.send', params: { ...params, text: 'while halted' } })).payload).toEqual({ ok: false, error: 'halted' });
      expect(await db.sql`SELECT 1 FROM actions WHERE params->>'text' = 'while halted'`).toHaveLength(0);
    }

    it('halt refuses consults and replies', async () => {
      const c = await consult('Halted?');
      await db.sql`UPDATE system_flags SET value = '{"level": "all"}' WHERE key = 'halt'`;
      expect(await consultRequest(db.sql, deps, { fromSessionId: (await cos()).id, toAgent: 'pl:runtime', request: ask('h2') }))
        .toEqual({ ok: false, reason: 'halted' });
      const r = await toolCall(c.callee.token, 'consult_reply', goodReply);
      expect(r.payload).toMatchObject({ ok: false, error: 'halted' });
      const m = await toolCall(c.callee.token, 'memory_search', { query: 'scheduler' });
      expect(m.payload).toMatchObject({ ok: false, error: 'halted' });
    });
  });

  it('deadline: an unanswered consult times out; a late reply is still stored, flagged late', async () => {
    const c = await consult('Slow one?');
    now = new Date(T0.getTime() + CONSULT_BOUNDS.quickDeadlineMs + 1000);
    expect(await awaitConsultReply(db.sql, deps, { messageId: c.messageId })).toEqual({ status: 'timed_out' });
    expect(await expireConsults(db.sql, deps, c.messageId)).toEqual([]); // idempotent
    const r = await toolCall(c.callee.token, 'consult_reply', goodReply);
    expect(r.payload).toMatchObject({ ok: true, late: true });
    expect(replied.at(-1)).toMatchObject({ requestId: c.messageId, late: true });
    expect(await awaitConsultReply(db.sql, deps, { messageId: c.messageId })).toMatchObject({ status: 'answered', late: true });
  });

  it('the caller hold is capped and returns pending', async () => {
    const c = await consult('Hold?');
    const t = Date.now();
    expect(await awaitConsultReply(db.sql, deps, { messageId: c.messageId, holdMs: 300, pollMs: 50 })).toMatchObject({ status: 'pending' });
    expect(Date.now() - t).toBeGreaterThanOrEqual(250);
  });

  it('memory_search and memory_get are read-only FTS over every real domain; synthetic and real never mix (D-240, D-257)', async () => {
    const c = await consult('Memory?');
    const s = await toolCall(c.callee.token, 'memory_search', { query: 'scheduler' });
    const hits = s.payload?.['hits'] as { id: string; snippet: string; author: string }[];
    expect(hits.map((h) => h.snippet).sort()).toEqual(['Can the scheduler do weighted fair queuing?', 'Re: scheduler strategy rewrite']);
    expect(hits[0]?.author).toBe('Alex');
    const g = await toolCall(c.callee.token, 'memory_get', { id: hits[0]?.id });
    expect(g.payload?.['event']).toMatchObject({ id: hits[0]?.id, source: 'sim', direction: 'in' });
    expect(g.payload?.['event']).not.toHaveProperty('integrity');
    expect((await toolCall(c.callee.token, 'memory_get', { id: '00000000-0000-0000-0000-000000000000' })).payload).toMatchObject({ ok: false, error: 'not_found' });
    expect((await toolCall(c.callee.token, 'memory_search', { query: '' })).isError).toBe(true);

    // Real memory: a work event and a personal one. Every real session reads both, whatever its own domain.
    const real: Record<string, string> = {};
    for (const domain of ['work', 'personal']) {
      const text = `Real ${domain} note about the scheduler`;
      const [e] = await db.sql<{ id: string }[]>`
        INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
        VALUES ('sim', ${domain}, 'in', ${`real-${domain}`}, 1, ${T0}, ${`sim:${domain}:1`}, ${text}, ${sha256(text)}, 'external')
        RETURNING id::text`;
      if (!e) throw new Error('event insert failed');
      real[domain] = e.id;
    }
    const personal = await openSession(db.sql, deps, { agentId: 'cos', domain: 'personal', originChannel: 'event', ttlSeconds: 60, budgetTokens: 1 });
    const seen = (await toolCall(personal.token, 'memory_search', { query: 'scheduler' })).payload?.['hits'] as { id: string }[];
    expect(seen.map((h) => h.id).sort()).toEqual([real['work'], real['personal']].sort());
    expect((await toolCall(personal.token, 'memory_get', { id: real['work'] })).payload).toMatchObject({ ok: true });
    // A real session never sees the synthetic world ...
    expect((await toolCall(personal.token, 'memory_get', { id: hits[0]?.id })).payload).toMatchObject({ ok: false, error: 'not_found' });
    // ... and a synthetic session (the only one that records cassettes) never sees real memory.
    const again = (await toolCall(c.callee.token, 'memory_search', { query: 'scheduler' })).payload?.['hits'] as { id: string }[];
    expect(again.map((h) => h.id).sort()).toEqual(hits.map((h) => h.id).sort());
    expect((await toolCall(c.callee.token, 'memory_get', { id: real['work'] })).payload).toMatchObject({ ok: false, error: 'not_found' });

    // Claims split the same way: a synthetic claim is invisible to a real session.
    const owner = await openSession(db.sql, deps, { agentId: 'pl:runtime', domain: 'synthetic', originChannel: 'cli',
      ttlSeconds: 600, budgetTokens: 1, priority: 'owner' });
    const p = await toolCall(owner.token, 'memory_propose', { kind: 'decision', text: 'The scheduler keeps a synthetic quota' });
    const claimId = p.payload?.['claim_id'] as string;
    expect((await toolCall(owner.token, 'memory_get', { id: claimId })).payload).toMatchObject({ ok: true });
    expect((await toolCall(personal.token, 'memory_get', { id: claimId })).payload).toMatchObject({ ok: false, error: 'not_found' });
    expect(((await toolCall(personal.token, 'memory_search', { query: 'quota' })).payload?.['hits'] as unknown[])).toEqual([]);
  });

  it('memory_search matches any word and ranks the best match first (S05: AND semantics missed hits)', async () => {
    const c = await consult('Memory OR?');
    const s = await toolCall(c.callee.token, 'memory_search', { query: 'strategy rewrite deadline SLA' });
    const hits = s.payload?.['hits'] as { snippet: string }[];
    expect(hits[0]?.snippet).toBe('Re: scheduler strategy rewrite');
    expect((await toolCall(c.callee.token, 'memory_search', { query: '!!! -- &&' })).payload).toMatchObject({ ok: true, hits: [] });
  });
});
