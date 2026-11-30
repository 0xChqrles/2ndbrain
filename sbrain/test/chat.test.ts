// `sbrain chat` (M2 S-chat; ARCHITECTURE.md §5.5–5.7): turns are stored as they happen, the mode card's machine parts
// are enforced with one redo, `/mode` switches, L0 directives reach the Lead, and the close hands the recap to serve.
// Scripted Lead turns, live database.

import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chatPrompt, runChatLoop, type ChatTurnInput } from '../src/cli/chat.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM = fileURLToPath(new URL('../../system/', import.meta.url));

describe.skipIf(!TEST_DB_URL)('sbrain chat (scripted Lead, live database)', () => {
  let db: FreshDb;
  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('pl:runtime', 'project_lead', 'harness', '{}', ${'0'.repeat(64)})`;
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

  it('the prompt carries the conversation and the redo note; end of input closes too', async () => {
    expect(chatPrompt({ history: [{ author: 'owner', text: 'a' }, { author: 'agent', text: 'b' }], message: 'c', redo: 'fix it' }))
      .toBe('The conversation so far (oldest first):\n\nOWNER: a\n\nYOU: b\n\nThe owner now says:\n\nc\n\nfix it');
    const r = await runChatLoop({ sql: db.sql, agentId: 'pl:runtime', domain: 'synthetic', projectId: null, systemDir: SYSTEM,
      io: { read: async () => null, write: () => {} }, turn: async () => ({ text: 'x' }) });
    expect(r.turns).toBe(0);
  });
});
