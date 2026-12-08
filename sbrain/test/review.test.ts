// Send mode review (D-353; issue #83 "Two send modes: review and auto"): message_send puts the draft on a card for the
// owner instead of in the outbox; Send, Edit, Redo and Drop in Telegram (mock Bot API) and the web (the same gate path);
// a newer inbound message redrafts a waiting card; a tap while halted sends nothing; /send switches the mode. Plus a
// property over random sequences of taps, newer messages, halts and redrafts: nothing is ever sent without a Send or an
// Edit, never more than once per message, and what is sent is the draft's text or the owner's own. The lessons
// (send_lessons) reach the curator's prompt, round-trip through export/import and go with forget.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runSendMode } from '../src/cli/settings.js';
import { createCockpit, notifierResult, type Cockpit } from '../src/cockpit/cockpit.js';
import { parseReviewCallback, reviewCallbackData } from '../src/cockpit/review.js';
import { telegramBotApi, type TgUpdate } from '../src/cockpit/telegram.js';
import { sha256 } from '../src/core/hash.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import { forget } from '../src/gate/forget.js';
import { createMcpServer, type AgentTools } from '../src/gate/mcp.js';
import { exportMemory, importMemory } from '../src/gate/portability.js';
import { cardView, staleCardsTx } from '../src/gate/review.js';
import { getSendMode } from '../src/gate/settings.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { agentTools } from '../src/orch/agenttools.js';
import { curatorPrompt } from '../src/orch/curator.js';
import { drainJobs } from '../src/orch/jobs.js';
import { noteStage, type NoteJob } from '../src/orch/notes.js';
import type { WriterInput } from '../src/orch/ports.js';
import { ownerTap, postCards, redraftStage, reviewHooks } from '../src/orch/review.js';
import type { OrchDeps } from '../src/orch/support.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { MOCK_TOKEN, TelegramBotMock } from './support/telegram-bot-mock.js';

const OWNER = 777_000_353;
const T0 = new Date(Date.now() - 3_600_000);
const at = (min: number): Date => new Date(T0.getTime() + min * 60_000);

describe('review card callback data', () => {
  it('round-trips the draft id for each button', () => {
    const id = '0190a3c4-1111-8222-9333-444455556666';
    for (const a of ['s', 'e', 'r', 'd'] as const) expect(parseReviewCallback(reviewCallbackData(a, id))).toEqual({ action: a, draftId: id });
    expect(parseReviewCallback('v5:x:0190a3c4111182229333444455556666')).toBeNull();
    expect(parseReviewCallback('v3:y:0190a3c4111182229333444455556666:abcdef01')).toBeNull();
  });
});

describe.skipIf(!TEST_DB_URL)('send mode review (live database, mock Telegram)', () => {
  let db: FreshDb;
  let server: Server;
  let mcpUrl: string;
  let tg: TelegramBotMock;
  let cockpit: Cockpit;
  let orch: OrchDeps;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-review-'));
  const knowledge = join(tmp, 'knowledge');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', now: () => new Date(), haltSentinel: join(tmp, 'halt', 'HALT') };
  const tools: AgentTools = {};
  const calls: WriterInput[] = [];
  let alex = '';
  let n = 0;
  let updateId = 1;

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('main', 'main', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)}),
      ('writer', 'step', 'step', '{}', ${'0'.repeat(64)})`;
    const [p] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('person', 'Alex') RETURNING id::text`;
    alex = p?.id ?? '';
    ensureKnowledgeRepo(knowledge);
    tg = new TelegramBotMock(OWNER);
    await tg.start();
    cockpit = createCockpit({ sql: db.sql, gate, api: telegramBotApi({ token: MOCK_TOKEN, baseUrl: tg.baseUrl }), ownerId: OWNER,
      ownerChatId: OWNER, cursorFile: join(tmp, 'cockpit', 'offset'), haltSentinel: gate.haltSentinel ?? '', killAll: () => 0,
      pollTimeoutSec: 0 });
    orch = { sql: db.sql, gate, now: () => new Date(), knowledgeDir: knowledge, steps: {
      writer: { draft: async (input: WriterInput) => {
        calls.push(input);
        return { v: 1 as const, text: `Draft ${calls.length}: ${input.brief}${input.previous ? ` (${input.previous.feedback.split('\n')[0]})` : ''}` };
      } },
      notifier: { deliver: async (x: { id: string }) => notifierResult(await cockpit.deliver(x.id)) },
    } } as unknown as OrchDeps;
    server = createMcpServer({ sql: db.sql, gate, tools });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    Object.assign(tools, agentTools(orch, { knowledgeDir: knowledge }));
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await tg.stop();
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    tg.clear();
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await db.sql`DELETE FROM owner_settings WHERE key = 'send_mode'`; // absent: review, the default
  });

  const toolCall = async (token: string, args: unknown, name = 'message_draft') => {
    const res = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args } }), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
    const body = (await res.json()) as { result?: { content: { text: string }[]; isError: boolean } };
    return JSON.parse(body.result?.content[0]?.text ?? '{}') as Record<string, any>;
  };
  const message = async (o: { thread: string; text: string; min: number; out?: boolean }) => {
    n++;
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
                          content_hash, origin)
      VALUES ('sim', 'synthetic', ${o.out ? 'out' : 'in'}, ${`r-${n}`}, 1, ${at(o.min)}, ${o.thread}, ${o.out ? null : alex}, ${o.text},
              ${sha256(`r-${n}`)}, ${o.out ? 'owner' : 'external'})
      RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${e?.id ?? null}, 'normalize',
      ${db.sql.json({ kind: 'message', conversation: { key: 'sim:runtime', type: 'channel', title: 'runtime' }, author: null,
        mentions_owner: false, badges: [], forwarded: null, attachments: [], invalidated: [] })})`;
    return e?.id ?? '';
  };
  /** Alex asks in a new thread; the main agent's inbound session drafts a reply and message_sends it. */
  const ask = async (thread: string, brief = 'Yes, at 02:00.') => {
    const ev = await message({ thread, text: 'Did the backup run?', min: 1 });
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'event', treeId: ev });
    await db.sql`INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
                 VALUES (${s.id}, 'main', 'agent', 'inbound', ${ev}, ${ev}, ${'0'.repeat(64)}, '{}', 'running')`;
    const d = await toolCall(s.token, { reply_to: ev, brief });
    const sent = await toolCall(s.token, { draft_id: d['draft_id'] }, 'message_send');
    return { ev, token: s.token, draftId: String(d['draft_id']), text: String(d['text']), sent };
  };
  /** The outbox tick's card post; returns the Telegram message id of the draft's card. */
  const posted = async (draftId: string): Promise<number> => {
    await postCards(orch);
    const [r] = await db.sql<{ m: string | null }[]>`
      SELECT telegram_msg_id AS m FROM notifications WHERE kind = 'send' AND dedup_key = ${`send:${draftId}`}`;
    return Number(r?.m ?? NaN);
  };
  const tap = async (data: string, messageId: number) => {
    const u: TgUpdate = { update_id: updateId++, callback_query: { id: `cq${updateId}`, from: { id: OWNER, first_name: 'o' },
      chat_instance: 'ci', data, message: { message_id: messageId, date: 1, chat: { id: OWNER, type: 'private' } } } };
    await cockpit.handleUpdate(u);
    return tg.sent('answerCallbackQuery').at(-1);
  };
  const replyTo = async (messageId: number, text: string) => {
    await cockpit.handleUpdate({ update_id: updateId++, message: { message_id: 9000 + updateId, date: Math.floor(Date.now() / 1000),
      chat: { id: OWNER, type: 'private' }, from: { id: OWNER }, text,
      reply_to_message: { message_id: messageId, date: 1, chat: { id: OWNER, type: 'private' } } } });
    return String(tg.sent('sendMessage').at(-1)?.['text'] ?? '');
  };
  /** The chat.send actions of a thread: what was queued to go out. */
  const sends = (thread: string) => db.sql<{ text: string; draft: string }[]>`
    SELECT params->>'text' AS text, params->>'draft_id' AS draft FROM actions WHERE type = 'chat.send' AND params->>'thread_key' = ${thread}
    ORDER BY created_at`;
  const state = async (draftId: string) => (await cardView(db.sql, draftId))?.review ?? null;

  it('message_send posts a card and sends nothing; Send sends once, however often and wherever it is tapped', async () => {
    expect(await getSendMode(db.sql)).toBe('review');
    const a = await ask('sim:runtime:r1');
    expect(a.sent).toMatchObject({ ok: true, status: 'awaiting_owner', draft_id: a.draftId, deduped: false });
    expect(String(a.sent['message'])).toMatch(/owner/);
    expect(await sends('sim:runtime:r1')).toEqual([]);
    // The agent's re-run (a crashed activation) finds the card, and posts no second one.
    expect(await toolCall(a.token, { draft_id: a.draftId }, 'message_send')).toMatchObject({ status: 'awaiting_owner', deduped: true });
    const card = await posted(a.draftId);
    expect(Number.isInteger(card)).toBe(true);
    const sent = tg.sent('sendMessage').at(-1) ?? {};
    expect(String(sent['text'])).toContain('Draft for Alex, a reply in runtime (sim:runtime)');
    expect(String(sent['text'])).toContain('Did the backup run?');
    expect(String(sent['text'])).toContain(a.text);
    expect(JSON.stringify(sent['reply_markup'])).toContain(reviewCallbackData('s', a.draftId));
    expect(await postCards(orch)).toBe(0); // one card per draft

    expect(await tap(reviewCallbackData('s', a.draftId), card)).toMatchObject({ text: 'Sent from Telegram.' });
    expect(await tap(reviewCallbackData('s', a.draftId), card)).toMatchObject({ text: 'Already sent. Nothing more was sent.' });
    expect(await ownerTap({ sql: db.sql, gate, now: () => new Date() }, { draftId: a.draftId, action: 'send', via: 'web' }))
      .toEqual({ ok: false, reason: 'state:sent' });
    expect(await sends('sim:runtime:r1')).toEqual([{ text: a.text, draft: a.draftId }]);
    // The card says so and has no buttons any more.
    const edit = tg.sent('editMessageText').at(-1) ?? {};
    expect(String(edit['text'])).toContain('✅ Sent from Telegram.');
    expect(edit['reply_markup']).toEqual({ inline_keyboard: [] });
    // It goes out once, as the Writer wrote it; the agent's later call is told the owner sent it.
    await runOutbox(db.sql, gate);
    expect(await db.sql`SELECT text FROM sim_outbox WHERE thread_key = 'sim:runtime:r1'`).toEqual([{ text: a.text }]);
    expect(await toolCall(a.token, { draft_id: a.draftId }, 'message_send')).toMatchObject({ status: 'sent_by_owner' });
    // The owner's send ran in a closed session of the draft's agent.
    expect(await db.sql`SELECT agent_id FROM sessions WHERE closed_at IS NULL AND origin_channel = 'telegram'`).toEqual([]);
  });

  it('Edit sends the owner\'s exact text, skipping the Writer; the draft and final pair is stored', async () => {
    const a = await ask('sim:runtime:r2', 'Tell Alex it ran at 02:00.');
    const card = await posted(a.draftId);
    const writes = calls.length;
    // A reply before tapping Edit or Redo changes nothing.
    expect(await replyTo(card, 'hello')).toMatch(/^Tap Edit/);
    expect(await tap(reviewCallbackData('e', a.draftId), card)).toMatchObject({ show_alert: true });
    const own = '  Yep — ran at 2am, all green 👍\n(checked the logs)';
    expect(await replyTo(card, own)).toBe('✅ Your text was sent from Telegram.');
    expect(calls.length).toBe(writes); // no Writer call
    const exact = own.trim();
    expect(await sends('sim:runtime:r2')).toEqual([{ text: exact, draft: a.draftId }]);
    await runOutbox(db.sql, gate);
    expect(await db.sql`SELECT text FROM sim_outbox WHERE thread_key = 'sim:runtime:r2'`).toEqual([{ text: exact }]);
    expect(await db.sql`SELECT kind, draft_text, final_text, recipient_id::text AS who FROM send_lessons WHERE draft_id = ${a.draftId}`)
      .toEqual([{ kind: 'edit', draft_text: a.text, final_text: exact, who: alex }]);
    expect(await state(a.draftId)).toBe('edited');
    expect(await replyTo(card, 'again')).toBe('Already sent. Nothing more was sent.');
  });

  it('Redo: the Writer writes the next version with the feedback; its card replaces the old one, whose buttons stop working', async () => {
    const a = await ask('sim:runtime:r3', 'Say yes.');
    const card = await posted(a.draftId);
    await tap(reviewCallbackData('r', a.draftId), card);
    expect(await replyTo(card, 'Shorter, and mention the restore test.')).toBe('↻ Redo asked from Telegram: a new card follows.');
    expect(await state(a.draftId)).toBe('redrafting');
    const [job] = await db.sql<{ payload: { draft_id: string } }[]>`SELECT payload FROM jobs WHERE task = 'send.redraft' AND job_key = ${`redraft:${a.draftId}`}`;
    expect(job?.payload).toEqual({ draft_id: a.draftId });
    await drainJobs(db.sql, { handlers: { 'send.redraft': async (j) => { await redraftStage(orch, String(j.payload['draft_id'])); } } });
    expect(calls.at(-1)?.previous).toEqual({ text: a.text, feedback: 'Shorter, and mention the restore test.' });
    const [v2] = await db.sql<{ id: string; text: string; review: string; replaces: string }[]>`
      SELECT id::text, text, review, replaces::text FROM message_drafts WHERE replaces = ${a.draftId}`;
    expect(v2).toMatchObject({ review: 'waiting', replaces: a.draftId });
    expect(await state(a.draftId)).toBe('superseded');
    await redraftStage(orch, a.draftId); // a re-run of the job changes nothing
    expect(await db.sql`SELECT 1 FROM message_drafts WHERE replaces = ${a.draftId}`).toHaveLength(1);
    const card2 = await posted(v2?.id ?? '');
    expect(String(tg.sent('sendMessage').at(-1)?.['text'])).toContain('Rewritten with your feedback');
    expect(await tap(reviewCallbackData('s', a.draftId), card)).toMatchObject({ text: 'This card was replaced by a newer one: use that one.' });
    expect(await sends('sim:runtime:r3')).toEqual([]);
    await tap(reviewCallbackData('s', v2?.id ?? ''), card2);
    expect(await sends('sim:runtime:r3')).toEqual([{ text: v2?.text, draft: v2?.id }]);
    expect(await db.sql`SELECT kind, feedback FROM send_lessons WHERE draft_id = ${a.draftId}`)
      .toEqual([{ kind: 'redo', feedback: 'Shorter, and mention the restore test.' }]);
  });

  it('Drop sends nothing and reaches the main agent\'s note', async () => {
    const a = await ask('sim:runtime:r4', 'Decline politely.');
    const card = await posted(a.draftId);
    expect(await tap(reviewCallbackData('d', a.draftId), card)).toMatchObject({ text: 'Dropped from Telegram: nothing was sent.' });
    expect(await tap(reviewCallbackData('s', a.draftId), card)).toMatchObject({ text: 'Already dropped. Nothing was sent.' });
    expect(await sends('sim:runtime:r4')).toEqual([]);
    const [job] = await db.sql<{ payload: NoteJob }[]>`SELECT payload FROM jobs WHERE task = 'note' AND job_key = ${`send:${a.draftId}:note`}`;
    expect(job?.payload.path).toMatch(new RegExp(`^notes/\\d{4}-\\d{2}-\\d{2}/send-${a.draftId}\\.md$`));
    await noteStage({ sql: db.sql, knowledgeDir: knowledge }, job?.payload as NoteJob);
    const note = readFileSync(join(knowledge, job?.payload.path ?? ''), 'utf8');
    expect(note).toContain('# Draft dropped by the owner: message to Alex');
    expect(note).toContain('nothing was sent');
    expect(note).toContain(a.text);
    expect(await db.sql`SELECT kind FROM send_lessons WHERE draft_id = ${a.draftId}`).toEqual([{ kind: 'drop' }]);
  });

  it('a newer inbound message redrafts the waiting card against it; a Send meanwhile sends nothing', async () => {
    const a = await ask('sim:runtime:r5', 'Thursday works.');
    const card = await posted(a.draftId);
    // The newer message, stored by normalize (in its transaction, after the invalidation): the card goes to the Writer.
    await message({ thread: 'sim:runtime:r5', text: 'Actually, Friday?', min: 5 });
    await db.sql.begin((tx) => staleCardsTx(tx, reviewHooks({ now: () => new Date(), timeZone: 'UTC' }),
      { threadKey: 'sim:runtime:r5', occurredAt: at(5), killed: [] }));
    expect(await state(a.draftId)).toBe('redrafting');
    expect(await tap(reviewCallbackData('s', a.draftId), card)).toMatchObject({ text: 'The Writer is rewriting this draft: a new card follows.' });
    await redraftStage(orch, a.draftId);
    expect(calls.at(-1)?.conversation.map((m) => m.text)).toEqual(['Did the backup run?', 'Actually, Friday?']);
    const [v2] = await db.sql<{ id: string }[]>`SELECT id::text FROM message_drafts WHERE replaces = ${a.draftId}`;
    await posted(v2?.id ?? '');
    expect(String(tg.sent('sendMessage').at(-1)?.['text'])).toContain('A newer message arrived in the conversation');
    // A newer message the stage has not seen yet: a Send finds it under the thread's lock and redrafts instead.
    const b = await ask('sim:runtime:r6', 'Sure.');
    const cardB = await posted(b.draftId);
    await message({ thread: 'sim:runtime:r6', text: 'Wait, one more thing.', min: 6 });
    expect(await tap(reviewCallbackData('s', b.draftId), cardB)).toMatchObject({ show_alert: true,
      text: expect.stringMatching(/^A newer message arrived/) });
    expect(await state(b.draftId)).toBe('redrafting');
    expect(await sends('sim:runtime:r6')).toEqual([]);
  });

  it('a tap during a halt sends nothing; the card stays usable after resume', async () => {
    const a = await ask('sim:runtime:r7');
    const card = await posted(a.draftId);
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    expect(await tap(reviewCallbackData('s', a.draftId), card)).toMatchObject({ text: expect.stringMatching(/^sbrain is halted/) });
    await tap(reviewCallbackData('e', a.draftId), card);
    expect(await replyTo(card, 'My own words.')).toMatch(/^sbrain is halted/);
    expect(await sends('sim:runtime:r7')).toEqual([]);
    expect(await state(a.draftId)).toBe('waiting');
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await tap(reviewCallbackData('s', a.draftId), card);
    expect(await sends('sim:runtime:r7')).toEqual([{ text: a.text, draft: a.draftId }]);
  });

  it('/send switches the mode (Telegram, CLI); auto sends at once, as before', async () => {
    await cockpit.handleUpdate({ update_id: updateId++, message: { message_id: 1, date: Math.floor(Date.now() / 1000),
      chat: { id: OWNER, type: 'private' }, from: { id: OWNER }, text: '/send' } });
    expect(String(tg.sent('sendMessage').at(-1)?.['text'])).toMatch(/^Send mode: review\./);
    await cockpit.handleUpdate({ update_id: updateId++, message: { message_id: 2, date: Math.floor(Date.now() / 1000),
      chat: { id: OWNER, type: 'private' }, from: { id: OWNER }, text: '/send auto' } });
    expect(String(tg.sent('sendMessage').at(-1)?.['text'])).toMatch(/^Send mode: auto\./);
    expect(await getSendMode(db.sql)).toBe('auto');
    expect(await db.sql`SELECT actor, payload->>'to' AS to FROM audit_log WHERE event = 'owner_settings.set' ORDER BY seq DESC LIMIT 1`)
      .toEqual([{ actor: 'owner:telegram', to: 'auto' }]);
    const a = await ask('sim:runtime:r8');
    expect(a.sent).toMatchObject({ ok: true, type: 'chat.send', status: 'queued' });
    expect(await sends('sim:runtime:r8')).toEqual([{ text: a.text, draft: a.draftId }]);
    expect(await state(a.draftId)).toBeNull();
    const out: string[] = [];
    const err: string[] = [];
    expect(await runSendMode([], db.sql, (l) => out.push(l), (l) => err.push(l))).toBe(0);
    expect(await runSendMode(['review'], db.sql, (l) => out.push(l), (l) => err.push(l))).toBe(0);
    expect(await runSendMode(['sometimes'], db.sql, (l) => out.push(l), (l) => err.push(l))).toBe(64);
    expect(out).toEqual(['auto', 'send mode: review']);
    expect(await getSendMode(db.sql)).toBe('review');
  });

  it('property: nothing goes out without Send or Edit, at most once, and only the draft\'s or the owner\'s text', async () => {
    type Cmd = { k: 'send' | 'edit' | 'redo' | 'drop' | 'await'; via: 'telegram' | 'web'; target: 'live' | 'first' }
      | { k: 'newer' } | { k: 'halt' } | { k: 'resume' } | { k: 'redraft' };
    const cmd: fc.Arbitrary<Cmd> = fc.oneof(
      fc.record({ k: fc.constantFrom('send', 'edit', 'redo', 'drop', 'await') as fc.Arbitrary<'send' | 'edit' | 'redo' | 'drop' | 'await'>,
        via: fc.constantFrom('telegram', 'web') as fc.Arbitrary<'telegram' | 'web'>,
        target: fc.constantFrom('live', 'live', 'first') as fc.Arbitrary<'live' | 'first'> }),
      fc.constant({ k: 'newer' as const }), fc.constant({ k: 'halt' as const }), fc.constant({ k: 'resume' as const }),
      fc.constant({ k: 'redraft' as const }));
    let run = 0;
    await fc.assert(fc.asyncProperty(fc.array(cmd, { minLength: 1, maxLength: 10 }), async (cmds) => {
      run++;
      const thread = `sim:runtime:p${run}`;
      await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
      const a = await ask(thread, `Answer ${run}.`);
      let minute = 10;
      const allowed: { draft: string; text: string }[] = []; // what a successful Send or Edit queued
      for (const c of cmds) {
        if (c.k === 'halt' || c.k === 'resume') {
          await db.sql`UPDATE system_flags SET value = ${db.sql.json({ level: c.k === 'halt' ? 'hard' : 'none' })} WHERE key = 'halt'`;
        } else if (c.k === 'newer') {
          minute++;
          await message({ thread, text: `More ${minute}`, min: minute });
          await db.sql.begin((tx) => staleCardsTx(tx, reviewHooks({ now: () => new Date(), timeZone: 'UTC' }),
            { threadKey: thread, occurredAt: at(minute), killed: [] }));
        } else if (c.k === 'redraft') {
          for (const r of await db.sql<{ id: string }[]>`SELECT id::text FROM message_drafts WHERE thread_key = ${thread} AND review = 'redrafting'`) {
            await redraftStage(orch, r.id);
          }
        } else {
          const [live] = await db.sql<{ id: string }[]>`
            SELECT id::text FROM message_drafts WHERE thread_key = ${thread} ORDER BY (review = 'waiting') DESC, version DESC LIMIT 1`;
          const draftId = c.target === 'first' ? a.draftId : live?.id ?? a.draftId;
          const own = `Owner text ${run}-${minute}`;
          const halted = (await db.sql`SELECT 1 FROM system_flags WHERE key = 'halt' AND value->>'level' = 'hard'`).length > 0;
          const action = c.k === 'await' ? 'await_edit' : c.k;
          const r = await ownerTap({ sql: db.sql, gate, now: () => new Date() }, { draftId, action, via: c.via,
            ...(c.k === 'edit' ? { text: own } : c.k === 'redo' ? { text: 'Change it.' } : {}) });
          if (r.ok && (r.outcome === 'sent' || r.outcome === 'edited')) {
            expect(halted).toBe(false); // never during a halt
            const [d] = await db.sql<{ text: string }[]>`SELECT text FROM message_drafts WHERE id = ${draftId}`;
            allowed.push({ draft: draftId, text: r.outcome === 'edited' ? own : d?.text ?? '' });
          }
        }
      }
      // At most one send per message, and only one a Send or an Edit queued, with exactly that text.
      const queued = await sends(thread);
      expect(queued.length).toBeLessThanOrEqual(1);
      expect(allowed.length).toBeLessThanOrEqual(1);
      expect(queued.map((q) => ({ draft: q.draft, text: q.text }))).toEqual(allowed);
      // At most one card waits on the owner for this message.
      expect((await db.sql`SELECT 1 FROM message_drafts WHERE thread_key = ${thread} AND review = 'waiting'`).length).toBeLessThanOrEqual(1);
    }), { numRuns: 30, seed: 20261208 });
  });

  it('the lessons reach the curator prompt, round-trip through export/import, and go with forget', async () => {
    const lessons = await db.sql<{ kind: string }[]>`SELECT kind FROM send_lessons ORDER BY at`;
    expect(new Set(lessons.map((l) => l.kind))).toEqual(new Set(['edit', 'redo', 'drop']));
    // The curator's prompt for the root carries them (the run reads the last day's rows: orch/curator.ts sendLessons).
    const rows = await db.sql<{ at: Date; kind: 'edit' | 'redo' | 'drop'; recipient: string | null; conversation: string; brief: string;
      draft: string; final: string | null; feedback: string | null }[]>`
      SELECT l.at, l.kind, a.name AS recipient, l.conversation, l.brief, l.draft_text AS draft, l.final_text AS final, l.feedback
      FROM send_lessons l LEFT JOIN entities a ON a.id = l.recipient_id ORDER BY l.at, l.id`;
    const prompt = curatorPrompt({ root: 'root', date: '2026-12-08', timeZone: 'UTC', base: 'a'.repeat(40), watermark: null,
      notes: ['notes/2026-12-08/x.md'], sent: [], lessons: rows });
    expect(prompt).toContain('The owner\'s reviews of the Writer\'s drafts in the last day');
    expect(prompt).toContain('"owner_sent": "Yep — ran at 2am, all green 👍\\n(checked the logs)"');
    expect(prompt).toContain('"feedback": "Shorter, and mention the restore test."');
    expect(prompt).toContain('"kind": "drop"');
    expect(curatorPrompt({ root: 'projects/x', date: '2026-12-08', timeZone: 'UTC', base: 'a'.repeat(40), watermark: null,
      notes: [], sent: [], lessons: rows })).not.toContain('reviews of the Writer');

    // Export → import into a fresh database → export again: the same lines, the lessons included.
    const first = await exportMemory(db.sql);
    expect(first.counts.send_lesson).toBe(lessons.length);
    const other = await freshDb();
    try {
      await importMemory(other.sql, `${first.lines.join('\n')}\n`);
      expect((await exportMemory(other.sql)).lines).toEqual(first.lines);
    } finally {
      await other.drop();
    }

    // Forget: an event takes the lessons of its thread; a person, the lessons about them.
    const [r2] = await db.sql<{ id: string }[]>`SELECT id::text FROM events WHERE thread_key = 'sim:runtime:r2' ORDER BY occurred_at LIMIT 1`;
    const f = await forget(db.sql, gate, { kind: 'event', target: r2?.id ?? '', channel: 'cli' });
    expect(f.ok).toBe(true);
    expect(await db.sql`SELECT 1 FROM send_lessons WHERE thread_key = 'sim:runtime:r2'`).toEqual([]);
    const g = await forget(db.sql, gate, { kind: 'person', target: alex, channel: 'cli' });
    expect(g).toMatchObject({ ok: true });
    expect(await db.sql`SELECT 1 FROM send_lessons WHERE recipient_id = ${alex}`).toEqual([]);
  });
});
