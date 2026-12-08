// `sbrain chat` (M2 S-chat; ARCHITECTURE.md §5.5–5.7): turns are stored as they happen, the mode card's machine parts
// are enforced with one redo, `/mode` switches, L0 directives reach the Lead, and the close hands the recap to serve.
// Scripted Lead turns, live database.

import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { threadExitHook } from '../src/cli/attach.js';
import { chatActivation, chatPrompt, runChatCommand, runChatLoop, type ChatTurnInput } from '../src/cli/chat.js';
import { createLogger } from '../src/core/log.js';
import { m0Registry } from '../src/gate/actions.js';
import { activationOf } from '../src/gate/mcp.js';
import { parseTranscript } from '../src/harness/attach.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { defaultModels } from '../src/runner/models.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM = fileURLToPath(new URL('../../system/', import.meta.url));

describe('sbrain chat arguments (D-325)', () => {
  it('talks with main or a Project Lead; the retired agents are a usage error', async () => {
    const write = process.stderr.write.bind(process.stderr);
    const err: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      for (const target of ['cos', 'lead:pro', 'lead:perso']) expect(await runChatCommand([target], createLogger('chat')), target).toBe(64);
      expect(await runChatCommand(['--mode', 'nope'], createLogger('chat'))).toBe(64);
    } finally {
      process.stderr.write = write;
    }
    expect(err.every((l) => l.startsWith('usage: sbrain chat [main | pl:<project>]'))).toBe(true);
  });
});

describe.skipIf(!TEST_DB_URL)('sbrain chat (scripted Lead, live database)', () => {
  let db: FreshDb;
  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('pl:runtime', 'project_lead', 'agent', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => { await db.drop(); });

  it('S-chat: /mode review, a reply with too few objections is redone once, turns are stored, the close is queued', async () => {
    const lines = ['Hi, quick sanity check on the scheduler.', '/mode review', 'Review: make EDF the default strategy.', '/mode chaos', '/done'];
    const out: string[] = [];
    const calls: ChatTurnInput[] = [];
    const r = await runChatLoop({ sql: db.sql, agentId: 'pl:runtime', domain: 'synthetic', projectId: null, systemDir: SYSTEM,
      io: { read: async () => lines.shift() ?? null, write: (t) => void out.push(t) },
      turn: async (i) => {
        calls.push(i);
        if (i.mode.id !== 'review') return { text: 'Sure, ask away.' };
        return { text: i.redo ? 'Objections:\n1. EDF starves long jobs.\n2. No benchmark yet.\n3. The API exposes the queue.' : 'Looks good to me.' };
      } });
    expect(r).toMatchObject({ turns: 2, redone: 1 });
    expect(calls.map((c) => [c.mode.id, c.redo === null ? 'first' : 'redo'])).toEqual([['discuss', 'first'], ['review', 'first'], ['review', 'redo']]);
    expect(calls[2]?.redo).toMatch(/0 objections .* at least 3/);
    expect(calls[1]?.history).toEqual([{ author: 'owner', text: 'Hi, quick sanity check on the scheduler.' }, { author: 'agent', text: 'Sure, ask away.' }]);
    expect(out).toContain('mode: review');
    expect(out.some((l) => l.startsWith('Unknown mode.'))).toBe(true);
    const msgs = await db.sql<{ seq: number; author: string; text: string; mode: string }[]>`
      SELECT seq, author, text, mode FROM messages WHERE thread_id = ${r.threadId} ORDER BY seq`;
    expect(msgs.map((m) => `${m.seq}:${m.author}:${m.mode}`)).toEqual(['1:owner:discuss', '2:agent:discuss', '3:owner:review', '4:agent:review']);
    expect(msgs[3]?.text).toMatch(/^Objections:/);
    const [t] = await db.sql<{ closed: boolean; mode: string; surface: string }[]>`
      SELECT closed_at IS NOT NULL AS closed, mode, surface FROM threads WHERE id = ${r.threadId}`;
    expect(t).toEqual({ closed: true, mode: 'review', surface: 'chat' });
    const [j] = await db.sql<{ task: string; status: string }[]>`SELECT task, status FROM jobs WHERE job_key = ${`thread:${r.threadId}:close`}`;
    expect(j).toEqual({ task: 'thread.close', status: 'queued' });
  });

  it('each owner turn is its own activation: a run on the owner\'s message, its own session, shared by the redo (D-278)', async () => {
    const gate = { registry: m0Registry(), timeZone: 'UTC' };
    const lines = ['/mode review', 'Review the queue design.', 'And the retry policy?', '/done'];
    const seen: { token: string; activation: string; redo: boolean }[] = [];
    const r = await runChatLoop({ sql: db.sql, agentId: 'pl:runtime', domain: 'synthetic', projectId: null, systemDir: SYSTEM,
      activate: chatActivation({ sql: db.sql, gate }, { agentId: 'pl:runtime', domain: 'synthetic' }),
      io: { read: async () => lines.shift() ?? null, write: () => {} },
      turn: async (i) => {
        if (!i.auth) throw new Error('no auth');
        seen.push({ token: i.auth.sessionToken, activation: await activationOf(db.sql, i.auth.sessionId), redo: i.redo !== null });
        return { text: i.redo || i.message.startsWith('And') ? 'Objections:\n1. a\n2. b\n3. c' : 'Fine.' };
      } });
    expect(r).toMatchObject({ turns: 2, redone: 1 });
    expect(seen.map((x) => x.redo)).toEqual([false, true, false]);
    expect(seen[1]?.token).toBe(seen[0]?.token); // the redo is the same activation
    expect(seen[2]?.token).not.toBe(seen[0]?.token); // the next owner turn is another
    const owner = await db.sql<{ id: string }[]>`SELECT id FROM messages WHERE thread_id = ${r.threadId} AND author = 'owner' ORDER BY seq`;
    expect(seen.map((x) => x.activation)).toEqual([0, 0, 1].map((n) => `run:pl:runtime:message:${owner[n]?.id}`));
    const runs = await db.sql<{ id: string; status: string; closed: boolean; origin: string }[]>`
      SELECT r.id, r.status, s.closed_at IS NOT NULL AS closed, s.origin_channel AS origin FROM runs r JOIN sessions s ON s.id = r.session_id
      WHERE r.trigger_kind = 'message' AND r.trigger_ref = ANY(${owner.map((m) => m.id)}::uuid[]) ORDER BY r.started_at`;
    expect(runs.map((x) => [x.status, x.closed, x.origin])).toEqual([['ok', true, 'cli'], ['ok', true, 'cli']]);
    const agent = await db.sql<{ run_id: string }[]>`SELECT run_id::text FROM messages WHERE thread_id = ${r.threadId} AND author = 'agent' ORDER BY seq`;
    expect(agent.map((m) => m.run_id)).toEqual(runs.map((x) => x.id));
  });

  it('recall on each message: the block reaches the turn, its ids the run\'s manifest (D-341)', async () => {
    const gate = { registry: m0Registry(), timeZone: 'UTC' };
    const lines = ['What about the queue?', '/done'];
    const got: string[] = [];
    const asked: { messageId: string; text: string }[] = [];
    const r = await runChatLoop({ sql: db.sql, agentId: 'pl:runtime', domain: 'synthetic', projectId: null, systemDir: SYSTEM,
      activate: chatActivation({ sql: db.sql, gate }, { agentId: 'pl:runtime', domain: 'synthetic' }),
      recall: async (t) => {
        asked.push({ messageId: t.messageId, text: t.text });
        return { block: '<recalled>\n- [file a.md#0] 2026-12-01: queue\n</recalled>', ids: ['a.md#0'] };
      },
      io: { read: async () => lines.shift() ?? null, write: () => {} },
      turn: async (i) => {
        got.push(i.recalled);
        return { text: 'Fine.' };
      } });
    const [owner] = await db.sql<{ id: string }[]>`SELECT id::text FROM messages WHERE thread_id = ${r.threadId} AND author = 'owner'`;
    expect(asked).toEqual([{ messageId: owner?.id, text: 'What about the queue?' }]);
    expect(got).toEqual(['<recalled>\n- [file a.md#0] 2026-12-01: queue\n</recalled>']);
    const [run] = await db.sql<{ recalled: string[] }[]>`
      SELECT context_manifest->'recalled' AS recalled FROM runs WHERE trigger_kind = 'message' AND trigger_ref = ${owner?.id ?? ''}`;
    expect(run?.recalled).toEqual(['a.md#0']);
  });

  it('each turn runs on the lane the picker names (D-293); with every lane refused the turn says so and nothing runs', async () => {
    const gate = { registry: m0Registry(), timeZone: 'UTC' };
    const picker = createLanePicker({ sql: db.sql, models: defaultModels(),
      lanes: { claude: [{ lane: 'claude-a', account: 'a' }, { lane: 'claude-b', account: 'b' }], codex: [], gemini: null } });
    const plan = async (lane: string, account: string, u: number, status = 'allowed'): Promise<void> => {
      await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at)
        VALUES (${lane}, ${account}, 'anthropic', '5h', ${status}, ${u}, ${new Date(Date.now() + 3_600_000)})
        ON CONFLICT (lane, account, window_name) DO UPDATE SET utilization = EXCLUDED.utilization, status = EXCLUDED.status`;
    };
    await plan('claude-a', 'a', 1, 'rejected');
    await plan('claude-b', 'b', 0.4);
    const lines = ['First question.', 'Second question.', '/done'];
    const out: string[] = [];
    const lanes: (string | undefined)[] = [];
    await runChatLoop({ sql: db.sql, agentId: 'pl:runtime', domain: 'synthetic', projectId: null, systemDir: SYSTEM,
      activate: chatActivation({ sql: db.sql, gate, picker }, { agentId: 'pl:runtime', domain: 'synthetic' }),
      io: { read: async () => {
        const l = lines.shift() ?? null;
        if (l === 'Second question.') await plan('claude-b', 'b', 1, 'rejected');
        return l;
      }, write: (t) => void out.push(t) },
      turn: async (i) => {
        lanes.push(i.auth?.lane);
        return { text: 'Fine.' };
      } });
    expect(lanes).toEqual(['claude-b']);
    expect(out.some((l) => /^\(the Lead did not answer: every Claude lane is refused by Anthropic \(the first one reopens .*\); nothing ran\)$/.test(l)))
      .toBe(true);
    await db.sql`DELETE FROM plan_windows`;
  });

  it('attach: the harvested transcript becomes a thread (surface attach or remote) and its close is queued', async () => {
    const [p] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('project', 'runtime') RETURNING id`;
    const transcript = parseTranscript(readFileSync(new URL('fixtures/attach/transcript-2.1.332.jsonl', import.meta.url), 'utf8'));
    const owner = transcript.turns.filter((t) => t.role === 'owner').length;
    expect(owner).toBeGreaterThan(0);
    const hook = threadExitHook(db.sql, { domain: 'synthetic', projectId: p?.id ?? '', surface: 'remote' });
    await hook(transcript, { agentId: 'pl:runtime', gateSessionId: '00000000-0000-7000-8000-000000000000', claudeSessionId: null,
      repoCommit: 'x', mode: 'socratic', exitCode: 0, startedAt: new Date(), endedAt: new Date(), transcriptPath: null } as never);
    const [t] = await db.sql<{ id: string; surface: string; mode: string; closed: boolean }[]>`
      SELECT id, surface, mode, closed_at IS NOT NULL AS closed FROM threads WHERE surface = 'remote'`;
    expect(t).toMatchObject({ surface: 'remote', mode: 'socratic', closed: true });
    const msgs = await db.sql<{ author: string }[]>`SELECT author FROM messages WHERE thread_id = ${t?.id ?? ''} ORDER BY seq`;
    expect(msgs.filter((m) => m.author === 'owner')).toHaveLength(owner);
    expect((await db.sql`SELECT 1 FROM jobs WHERE job_key = ${`thread:${t?.id}:close`}`).length).toBe(1);
  });

  it('the prompt carries the conversation and the redo note; end of input closes too', async () => {
    expect(chatPrompt({ history: [{ author: 'owner', text: 'a' }, { author: 'agent', text: 'b' }], message: 'c', redo: 'fix it' }))
      .toBe('The conversation so far (oldest first):\n\nOWNER: a\n\nYOU: b\n\nThe owner now says:\n\nc\n\nfix it');
    const r = await runChatLoop({ sql: db.sql, agentId: 'pl:runtime', domain: 'synthetic', projectId: null, systemDir: SYSTEM,
      io: { read: async () => null, write: () => {} }, turn: async () => ({ text: 'x' }) });
    expect(r.turns).toBe(0);
  });

  it('/new closes the conversation and opens the next in the same terminal, with no history (D-339)', async () => {
    const lines = ['one', '/new', 'two'];
    const calls: ChatTurnInput[] = [];
    const r = await runChatLoop({ sql: db.sql, agentId: 'pl:runtime', domain: 'synthetic', projectId: null, systemDir: SYSTEM,
      io: { read: async () => lines.shift() ?? null, write: () => {} },
      turn: async (i) => { calls.push(i); return { text: `re ${i.message}` }; } });
    expect(r.turns).toBe(2);
    const [a, b] = calls;
    expect(a?.threadId).not.toBe(b?.threadId);
    expect(b?.threadId).toBe(r.threadId);
    expect(b?.history).toEqual([]);
    expect(await db.sql`SELECT count(*)::int AS n FROM jobs WHERE task = 'thread.close'
                        AND payload->>'thread_id' IN (${a?.threadId ?? ''}, ${r.threadId})`).toEqual([{ n: 2 }]);
  });
});
