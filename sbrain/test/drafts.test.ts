// Writer drafts (plan step 4b commit 6, W1–W3; D-333) through the real MCP endpoint and orch's Writer hook: the
// Writer's input, one draft per slot across a crashed activation's re-run, redo with feedback, no fallback on a Writer
// error, halt, and forget. Runs only with SBRAIN_TEST_DATABASE_URL.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sha256 } from '../src/core/hash.js';
import { m0Registry } from '../src/gate/actions.js';
import { forget } from '../src/gate/forget.js';
import { openSession, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import { createMcpServer, type AgentTools } from '../src/gate/mcp.js';
import { agentTools } from '../src/orch/agenttools.js';
import type { WriterInput } from '../src/orch/ports.js';
import type { OrchDeps } from '../src/orch/support.js';
import { StepError } from '../src/runner/engine.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const T0 = new Date(Date.now() - 3_600_000);
const at = (min: number): Date => new Date(T0.getTime() + min * 60_000);

describe.skipIf(!TEST_DB_URL)('message_draft and message_send (live database)', () => {
  let db: FreshDb;
  let server: Server;
  let mcpUrl: string;
  let knowledge: string;
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', now: () => new Date() };
  const tools: AgentTools = {};
  const calls: WriterInput[] = [];
  let fail: StepError | null = null;
  let alex = '';
  let n = 0;

  beforeAll(async () => {
    db = await freshDb();
    // These tests are the auto mode's send path (D-334); review mode has its own (test/review.test.ts, D-353).
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('send_mode', '"auto"')`;
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('main', 'main', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)}),
      ('writer', 'step', 'step', '{}', ${'0'.repeat(64)})`;
    const [p] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('person', 'Alex') RETURNING id::text`;
    alex = p?.id ?? '';
    knowledge = mkdtempSync(join(tmpdir(), 'sbrain-drafts-'));
    mkdirSync(join(knowledge, 'people'));
    writeFileSync(join(knowledge, 'people', 'alex.md'), `sbrain-entity: ${alex}\n# Alex\n\nRuntime PM. Prefers short answers.\n`);
    writeFileSync(join(knowledge, 'people', 'sam.md'), 'sbrain-entity: 00000000-0000-4000-8000-000000000009\n# Sam\n');
    writeFileSync(join(knowledge, 'STYLE.md'), '# Style\n\n- No sign-off.\n');
    const orch = { sql: db.sql, gate, now: () => new Date(), steps: {
      writer: { draft: async (input: WriterInput) => {
        calls.push(input);
        if (fail) throw fail;
        return { v: 1 as const, text: `Draft ${calls.length}: ${input.brief}${input.previous ? ` (${input.previous.feedback})` : ''}` };
      } },
    } } as unknown as OrchDeps;
    server = createMcpServer({ sql: db.sql, gate, tools });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    Object.assign(tools, agentTools(orch, { knowledgeDir: knowledge }));
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await db.drop();
    rmSync(knowledge, { recursive: true, force: true });
  });
  beforeEach(async () => {
    calls.length = 0;
    fail = null;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  const toolCall = async (token: string, args: unknown, name = 'message_draft') => {
    const res = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args } }), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
    const body = (await res.json()) as { result?: { content: { text: string }[]; isError: boolean } };
    return { payload: JSON.parse(body.result?.content[0]?.text ?? '{}') as Record<string, any>, isError: body.result?.isError === true };
  };
  /** A session of the main agent's inbound run on `ref`, the way runStep mints one per attempt. */
  const runSession = async (ref: string) => {
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'event', treeId: ref });
    await db.sql`UPDATE runs SET status = 'failed', ended_at = now()
                 WHERE agent_id = 'main' AND trigger_kind = 'inbound' AND trigger_ref = ${ref} AND status = 'running'`;
    await db.sql`INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
                 VALUES (${s.id}, 'main', 'agent', 'inbound', ${ref}, ${ref}, ${'0'.repeat(64)}, '{}', 'running')`;
    return s;
  };
  /** One message in a thread of `sim:runtime`, with its normalize stage (the conversation key). */
  const message = async (o: { thread: string; text: string; min: number; out?: boolean; author?: string | null }) => {
    n++;
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
                          content_hash, origin)
      VALUES ('sim', 'synthetic', ${o.out ? 'out' : 'in'}, ${`d-${n}`}, 1, ${at(o.min)}, ${o.thread}, ${o.author ?? null}, ${o.text},
              ${sha256(`d-${n}`)}, ${o.out ? 'owner' : 'external'})
      RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${e?.id ?? null}, 'normalize',
      ${db.sql.json({ kind: 'message', conversation: { key: 'sim:runtime', type: 'channel', title: 'runtime' }, author: null,
        mentions_owner: false, badges: [], forwarded: null, attachments: [], invalidated: [] })})`;
    return e?.id ?? '';
  };

  it('lists message_draft to every session', async () => {
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'cli' });
    const res = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}` } });
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toContain('message_draft');
  });

  it('gives the Writer the brief, the whole conversation, the people file, STYLE.md and the owner\'s own messages', async () => {
    await message({ thread: 'sim:runtime:other', text: 'Earlier, elsewhere in the channel: yes, that works.', min: 1, out: true });
    const ask = await message({ thread: 'sim:runtime:1', text: 'Could we support the new strategy by Friday?', min: 2, author: alex });
    const s = await runSession(ask);
    const r = await toolCall(s.token, { reply_to: ask, brief: 'Yes by Friday; about a day of work.' });
    expect(r.payload).toMatchObject({ ok: true, version: 1, conversation: 'sim:runtime', reply_to: ask, deduped: false,
      text: 'Draft 1: Yes by Friday; about a day of work.' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      brief: 'Yes by Friday; about a day of work.',
      conversation: [expect.objectContaining({ eventId: ask, author: 'Alex', direction: 'in', text: 'Could we support the new strategy by Friday?' })],
      recipient: { name: 'Alex', file: `sbrain-entity: ${alex}\n# Alex\n\nRuntime PM. Prefers short answers.\n` },
      style: '# Style\n\n- No sign-off.\n',
      owner_messages: [{ at: at(1).toISOString(), text: 'Earlier, elsewhere in the channel: yes, that works.' }],
      previous: null,
    });
    const [d] = await db.sql`SELECT thread_key, text_hash, seen_at, run_id IS NOT NULL AS has_run, brief FROM message_drafts
                             WHERE id = ${String(r.payload['draft_id'])}`;
    expect(d).toMatchObject({ thread_key: 'sim:runtime:1', seen_at: at(2), has_run: true });
    expect(Buffer.from(d?.['text_hash'] as Uint8Array)).toEqual(sha256(String(r.payload['text'])));
    expect(await db.sql`SELECT status FROM runs WHERE agent_id = 'writer' AND trigger_kind = 'draft'
                        AND trigger_ref = ${String(r.payload['draft_id'])}`).toEqual([{ status: 'ok' }]);
  });

  it('one draft per slot: the same call, another brief, and a crashed activation\'s re-run all return the stored draft', async () => {
    const ask = await message({ thread: 'sim:runtime:2', text: 'Is the deploy still at 15:00?', min: 3, author: alex });
    const s = await runSession(ask);
    const first = await toolCall(s.token, { reply_to: ask, brief: 'Yes, 15:00.' });
    const same = await toolCall(s.token, { reply_to: ask, brief: 'Yes, 15:00.' });
    const other = await toolCall(s.token, { reply_to: ask, brief: 'No, it moved to 16:00.' });
    // The session crashed after the draft was stored (gate.draft.after_store): the re-run's new session asks again.
    const rerun = await runSession(ask);
    const again = await toolCall(rerun.token, { reply_to: ask, brief: 'Yes, still 15:00.' });
    for (const r of [same, other, again]) {
      expect(r.payload).toMatchObject({ ok: true, deduped: true, draft_id: first.payload['draft_id'], version: 1, text: first.payload['text'] });
    }
    expect(calls).toHaveLength(1);
    expect(await db.sql`SELECT 1 FROM message_drafts WHERE reply_to = ${ask}`).toHaveLength(1);
    expect(await db.sql`SELECT 1 FROM runs WHERE agent_id = 'writer' AND trigger_ref = ${String(first.payload['draft_id'])}`).toHaveLength(1);
    // Another idem is another message to the same place.
    const second = await toolCall(s.token, { reply_to: ask, brief: 'Also: the notes are in the doc.', idem: 'notes' });
    expect(second.payload).toMatchObject({ ok: true, deduped: false, version: 1 });
    expect(second.payload['draft_id']).not.toBe(first.payload['draft_id']);
  });

  it('redo_of with feedback makes the next version, once; the Writer sees the previous text and the feedback', async () => {
    const ask = await message({ thread: 'sim:runtime:3', text: 'Can you review my PR today?', min: 4, author: alex });
    const s = await runSession(ask);
    const v1 = await toolCall(s.token, { reply_to: ask, brief: 'Yes, this afternoon.' });
    expect((await toolCall(s.token, { redo_of: v1.payload['draft_id'] })).payload).toEqual({ ok: false, error: 'feedback_required' });
    const v2 = await toolCall(s.token, { redo_of: v1.payload['draft_id'], feedback: 'Shorter.' });
    expect(v2.payload).toMatchObject({ ok: true, version: 2, deduped: false, text: 'Draft 2: Yes, this afternoon. (Shorter.)' });
    expect(calls[1]?.previous).toEqual({ text: v1.payload['text'], feedback: 'Shorter.' });
    expect((await toolCall(s.token, { redo_of: v1.payload['draft_id'], feedback: 'Shorter.' })).payload)
      .toMatchObject({ ok: true, deduped: true, draft_id: v2.payload['draft_id'] });
    // Without redo_of the slot's latest version is returned.
    expect((await toolCall(s.token, { reply_to: ask, brief: 'anything' })).payload).toMatchObject({ draft_id: v2.payload['draft_id'], version: 2 });
    expect(calls).toHaveLength(2);
    const [row] = await db.sql`SELECT feedback FROM message_drafts WHERE id = ${String(v2.payload['draft_id'])}`;
    expect(row).toEqual({ feedback: 'Shorter.' });
  });

  it('a new message to a conversation goes to its top level; a person with no file gets none', async () => {
    const s = await runSession(await message({ thread: 'sim:dm', text: 'unrelated', min: 5 }));
    const r = await toolCall(s.token, { conversation: 'sim:runtime', brief: 'The release is out.' });
    expect(r.payload).toMatchObject({ ok: true, conversation: 'sim:runtime', reply_to: null });
    const [d] = await db.sql`SELECT thread_key FROM message_drafts WHERE id = ${String(r.payload['draft_id'])}`;
    expect(d).toEqual({ thread_key: 'sim:runtime' });
    expect(calls[0]?.recipient).toBeNull();
    expect((await toolCall(s.token, { brief: 'nowhere' })).payload).toEqual({ ok: false, error: 'reply_to_or_conversation_required' });
  });

  it('a Writer error fails the call and stores nothing: no fallback, nothing else writes the text', async () => {
    const ask = await message({ thread: 'sim:runtime:4', text: 'Ping?', min: 6, author: alex });
    const s = await runSession(ask);
    fail = new StepError('upstream', 'gemini: HTTP 503 UNAVAILABLE', 503);
    const r = await toolCall(s.token, { reply_to: ask, brief: 'Pong.' });
    expect(r).toEqual({ isError: true, payload: { ok: false, error: 'writer_failed: upstream' } });
    expect(await db.sql`SELECT 1 FROM message_drafts WHERE reply_to = ${ask}`).toEqual([]);
    expect(calls).toHaveLength(1);
    // The agent may call again: the Writer runs again.
    fail = null;
    expect((await toolCall(s.token, { reply_to: ask, brief: 'Pong.' })).payload).toMatchObject({ ok: true, version: 1 });
  });

  it('a halt refuses the call, and the Writer is not run', async () => {
    const ask = await message({ thread: 'sim:runtime:5', text: 'Still on?', min: 7, author: alex });
    const s = await runSession(ask);
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    expect(await toolCall(s.token, { reply_to: ask, brief: 'Yes.' })).toEqual({ isError: true, payload: { ok: false, error: 'halted' } });
    expect(calls).toEqual([]);
    expect(await db.sql`SELECT 1 FROM message_drafts WHERE reply_to = ${ask}`).toEqual([]);
  });

  it('forgetting the message answered deletes its drafts and the Writer run\'s text', async () => {
    const ask = await message({ thread: 'sim:runtime:6', text: 'My home address is on the form.', min: 8, author: alex });
    const s = await runSession(ask);
    const r = await toolCall(s.token, { reply_to: ask, brief: 'Thanks, got it.' });
    const r2 = await toolCall(s.token, { conversation: 'sim:runtime', brief: 'Unrelated.' }); // another thread
    expect((await forget(db.sql, gate, { kind: 'event', target: ask, channel: 'cli' })).ok).toBe(true);
    expect(await db.sql`SELECT 1 FROM message_drafts WHERE id = ${String(r.payload['draft_id'])}`).toEqual([]);
    expect(await db.sql`SELECT output FROM runs WHERE trigger_kind = 'draft' AND trigger_ref = ${String(r.payload['draft_id'])}`)
      .toEqual([{ output: null }]);
    // Drafts by the event's inbound session go too, wherever they were going.
    expect(await db.sql`SELECT 1 FROM message_drafts WHERE id = ${String(r2.payload['draft_id'])}`).toEqual([]);
  });

  // ── message_send (plan W4–W6; D-334) ──

  it('message_send queues the draft once, where it belongs; a crashed re-run sends it once; the text sent is the draft\'s', async () => {
    const ask = await message({ thread: 'sim:runtime:7', text: 'Did the backup run?', min: 9, author: alex });
    const s = await runSession(ask);
    const d = await toolCall(s.token, { reply_to: ask, brief: 'Yes, at 02:00.' });
    const sent = await toolCall(s.token, { draft_id: d.payload['draft_id'] }, 'message_send');
    expect(sent.payload).toMatchObject({ ok: true, type: 'chat.send', status: 'queued', deduped: false });
    const [a] = await db.sql<{ params: Record<string, unknown> }[]>`SELECT params FROM actions WHERE id = ${String(sent.payload['action_id'])}`;
    expect(a?.params).toEqual({ channel: 'runtime', thread_key: 'sim:runtime:7', text: d.payload['text'], draft_id: d.payload['draft_id'] });
    expect((await toolCall(s.token, { draft_id: d.payload['draft_id'] }, 'message_send')).payload)
      .toMatchObject({ ok: true, deduped: true, action_id: sent.payload['action_id'] });
    // The session crashed after the send was queued (gate.send.after_propose): its re-run drafts and sends again.
    const rerun = await runSession(ask);
    const d2 = await toolCall(rerun.token, { reply_to: ask, brief: 'Yes, the backup ran at 02:00.' });
    expect(d2.payload).toMatchObject({ deduped: true, draft_id: d.payload['draft_id'] });
    expect((await toolCall(rerun.token, { draft_id: d2.payload['draft_id'] }, 'message_send')).payload)
      .toMatchObject({ ok: true, deduped: true, action_id: sent.payload['action_id'] });
    expect(await runOutbox(db.sql, gate)).toEqual([{ actionId: sent.payload['action_id'], status: 'succeeded', externalRef: expect.any(String) }]);
    const out = await db.sql<{ text: string }[]>`SELECT text FROM sim_outbox WHERE thread_key = 'sim:runtime:7'`;
    expect(out).toEqual([{ text: d.payload['text'] }]);
    const [row] = await db.sql<{ text_hash: Buffer }[]>`SELECT text_hash FROM message_drafts WHERE id = ${String(d.payload['draft_id'])}`;
    expect(sha256(out[0]?.text ?? '')).toEqual(row?.text_hash);
    expect(calls).toHaveLength(1);
    // A new message goes to the conversation's top level; an unknown draft sends nothing.
    const top = await toolCall(s.token, { conversation: 'sim:runtime', brief: 'The backup report is in the doc.' });
    const sentTop = await toolCall(s.token, { draft_id: top.payload['draft_id'] }, 'message_send');
    const [t] = await db.sql<{ params: Record<string, unknown> }[]>`SELECT params FROM actions WHERE id = ${String(sentTop.payload['action_id'])}`;
    expect(t?.params).toMatchObject({ channel: 'runtime', thread_key: null });
    expect((await toolCall(s.token, { draft_id: '00000000-0000-4000-8000-000000000001' }, 'message_send')).payload)
      .toEqual({ ok: false, error: 'unknown_draft' });
  });

  it('an inbound message after the draft: message_send answers newer_inbound; the redo\'s Writer input holds it', async () => {
    const ask = await message({ thread: 'sim:runtime:8', text: 'Can we meet Thursday?', min: 10, author: alex });
    const s = await runSession(ask);
    const v1 = await toolCall(s.token, { reply_to: ask, brief: 'Yes, Thursday 10:00.' });
    const later = await message({ thread: 'sim:runtime:8', text: 'Actually Friday works better for me.', min: 11, author: alex });
    expect(await toolCall(s.token, { draft_id: v1.payload['draft_id'] }, 'message_send'))
      .toEqual({ isError: true, payload: { ok: false, error: 'newer_inbound', events: [later] } });
    expect(await db.sql`SELECT 1 FROM actions WHERE params->>'draft_id' = ${String(v1.payload['draft_id'])}`).toEqual([]);
    const v2 = await toolCall(s.token, { redo_of: v1.payload['draft_id'], feedback: 'Alex now asks for Friday: say Friday 10:00 is fine.' });
    expect(calls.at(-1)?.conversation.map((m) => m.text)).toEqual(['Can we meet Thursday?', 'Actually Friday works better for me.']);
    expect((await toolCall(s.token, { draft_id: v2.payload['draft_id'] }, 'message_send')).payload).toMatchObject({ ok: true, deduped: false });
    // An outbound message (the owner's own) is not a newer inbound one.
    const v3 = await toolCall(s.token, { reply_to: ask, brief: 'And the room is booked.', idem: 'room' });
    await message({ thread: 'sim:runtime:8', text: 'Typed by hand.', min: 12, out: true });
    expect((await toolCall(s.token, { draft_id: v3.payload['draft_id'] }, 'message_send')).payload).toMatchObject({ ok: true });
  });
});
