// `sbrain chat` (M2 S-chat; ARCHITECTURE.md §5.5–5.7): turns are stored as they happen, the mode card's machine parts
// are enforced with one redo, `/mode` switches, L0 directives reach the Lead, and the close hands the recap to serve.
// Scripted Lead turns, live database.

import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { threadExitHook } from '../src/cli/attach.js';
import { chatPrompt, runChatLoop, type ChatTurnInput } from '../src/cli/chat.js';
import { parseTranscript } from '../src/harness/attach.js';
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
});
