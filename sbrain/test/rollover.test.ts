// Rollover of an owner thread's engine session (plan step 4b commit 16, R1–R3; D-345). Past the owner's
// `rollover_ratio` of the window at the thread's last turn (the proxy ledger's last settle row), the next turn folds the
// turns since the previous part into a part note (the recap step) and starts a fresh session seeded with the part
// notes and the later turns; below it, it resumes; a lane switch starts fresh with no new part. In every case the
// frozen pack (pack_hash, the system addition file) is unchanged and sbrain never asks the engine to compact
// (acceptance 14). A compaction the engine does anyway is logged and counted. End to end through serve's owner-turn
// port and a stand-in Claude CLI; the crash after the part is stored is in test/crash.test.ts. The database part runs
// only with SBRAIN_TEST_DATABASE_URL.

import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chatPrompt } from '../src/cli/chat.js';
import { planACredentials } from '../src/core/lanes.js';
import type { Logger } from '../src/core/log.js';
import type { RecapOutput } from '../src/core/protocol.js';
import { m0Registry } from '../src/gate/actions.js';
import { closeSession, openSession, type GateDeps } from '../src/gate/gateway.js';
import { StreamState } from '../src/harness/claude.js';
import type { DriverEvent } from '../src/harness/driver.js';
import type { LanePicker } from '../src/llmproxy/picker.js';
import { contextWindow, DEFAULT_CONTEXT_WINDOW } from '../src/llmproxy/prices.js';
import { renderPartNote } from '../src/orch/notes.js';
import { leadTurnStage, openAppThread, postOwnerMessage } from '../src/orch/ownerturn.js';
import type { RecapStep } from '../src/orch/ports.js';
import { DEFAULT_ROLLOVER_RATIO, readParts, rolloverDue } from '../src/orch/rollover.js';
import { createOwnerTurnPort } from '../src/serve/ownerturn.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));

const recapOut = (summary: string): RecapOutput => ({ v: 2, captures: [
  { kind: 'decision', text: 'Ship alpha first', quotes: [{ seq: 1, quote: 'alpha' }] },
  { kind: 'question', text: 'Who reviews bravo?', quotes: [{ seq: 3, quote: 'bravo' }] },
], summary, follow_ups: [{ text: 'Send the alpha notes', due_text: 'Friday' }], learned_about_owner: [], learned_about_people: [] });

describe('rollover, pure parts', () => {
  it('the ratio, the windows, the part note, the seed', () => {
    expect(DEFAULT_ROLLOVER_RATIO).toBe(0.6);
    expect(contextWindow('claude-opus-5-5-20261101')).toBe(200_000);
    expect(contextWindow(null)).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(rolloverDue({ tokens: 122_000, window: 200_000 }, 0.6)).toBe(true);
    expect(rolloverDue({ tokens: 118_000, window: 200_000 }, 0.6)).toBe(false);
    expect(rolloverDue(null, 0.6)).toBe(false);
    expect(renderPartNote({ n: 1, fromSeq: 1, uptoSeq: 4, output: recapOut('We settled alpha.') })).toBe([
      '# Part 1 of this conversation (turns 1 to 4)', '', '## Summary', '', 'We settled alpha.', '', '## Decisions', '',
      '- Ship alpha first', '', '## Open loops', '', '- Question: Who reviews bravo?', '- Follow-up: Send the alpha notes (due: Friday)', '',
    ].join('\n'));
    const seed = chatPrompt({ parts: ['# Part 1\n\nnote one\n'], history: [{ author: 'agent', text: 'later turn' }], message: 'now', redo: null });
    expect(seed.indexOf('note one')).toBeLessThan(seed.indexOf('later turn'));
    expect(seed.indexOf('later turn')).toBeLessThan(seed.indexOf('The owner now says:'));
    expect(chatPrompt({ history: [], message: 'now', redo: null })).not.toContain('earlier parts');
  });

  it('a compaction in the stream is an event and a count', () => {
    const events: DriverEvent[] = [];
    const s = new StreamState(undefined, (e) => events.push(e));
    s.line(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 190_000 } }));
    s.line(JSON.stringify({ type: 'system', subtype: 'progress' }));
    expect(s.compactions).toBe(1);
    expect(events).toEqual([{ kind: 'compacted', trigger: 'auto', preTokens: 190_000 }]);
  });
});

describe.skipIf(!TEST_DB_URL)('rollover of an owner thread (live database)', () => {
  let db: FreshDb;
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-rollover-test-')));

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('main', 'main', 'agent', ${db.sql.json({ workdir: 'knowledge', default_mode: 'quick' })}, ${'0'.repeat(64)})
      ON CONFLICT (id) DO NOTHING`;
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('recap', 'recap', 'step', '{}', ${'0'.repeat(64)})
      ON CONFLICT (id) DO NOTHING`;
  });
  afterAll(async () => {
    rmSync(scratch, { recursive: true, force: true });
    await db.drop();
  });

  it('61% rolls over with a part note, 59% resumes, a lane switch starts fresh with no part; the pack never changes', async () => {
    const log = join(scratch, 'claude-starts.jsonl');
    const js = join(scratch, 'claude-rollover.cjs');
    writeFileSync(js, `
      const fs = require('node:fs');
      const a = process.argv.slice(2);
      const file = a.indexOf('--append-system-prompt-file') >= 0 ? a[a.indexOf('--append-system-prompt-file') + 1] : null;
      let input = '';
      process.stdin.on('data', (c) => { input += c; });
      process.stdin.on('end', () => {
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: a, input, system: file ? fs.readFileSync(file, 'utf8') : null }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }) + '\\n');
        if (input.includes('COMPACT-NOW')) {
          process.stdout.write(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 190000 } }) + '\\n');
        }
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Noted.' }) + '\\n');
      });`);
    const bin = join(scratch, 'claude-rollover');
    writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`);
    chmodSync(bin, 0o755);
    const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
    const port = createOwnerTurnPort({ sql: db.sql, engine: { kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:1',
      credentials: planACredentials('sk-ant-oat01-fake-test-token'), claudeBin: bin }, mcpUrl: 'http://127.0.0.1:1/mcp',
    mirrorsDir: join(scratch, 'mirrors'), worktreesDir: join(scratch, 'worktrees'), knowledgeDir: join(scratch, 'knowledge'),
    dataDir: join(scratch, 'data'), systemDir: SYSTEM_DIR });
    const recapped: number[][] = [];
    const recap: RecapStep = { capture: async (input) => {
      recapped.push(input.turns.map((t) => t.seq));
      return recapOut(`PARTNOTE-${recapped.length}`);
    } };
    // Every pick is plan A (a stand-in for the pool): a thread whose session lives elsewhere is a lane switch.
    const picker = { pool: {} as never, pick: async () => ({ kind: 'lane', lane: 'claude-a', account: 'a', harness: 'claude',
      model: { model: 'claude-opus-5-5' }, step: 0, utilization: 0.1 }) } as unknown as LanePicker;
    const warnings: string[] = [];
    const logger: Logger = { debug: () => {}, info: () => {}, error: () => {}, warn: (m) => { warnings.push(m); } };
    const opened = await openAppThread(db.sql, gate, { agentId: 'main', mode: 'quick' });
    if (!opened.ok) throw new Error(opened.reason);
    const threadId = opened.threadId;
    const turn = async (text: string): Promise<string> => {
      const m = await postOwnerMessage(db.sql, threadId, { text, now: new Date() });
      if (!m.ok) throw new Error(m.reason);
      await leadTurnStage({ sql: db.sql, gate, ownerTurn: port, picker, recap, log: logger }, threadId, m.messageId);
      await db.sql`UPDATE jobs SET status = 'done' WHERE task = 'lead.turn'`;
      return m.messageId;
    };
    /** A settle row on the session of the run that answered `messageId`, as the proxy writes it. */
    const settle = async (messageId: string, model: string, prompt: number): Promise<void> => {
      const [r] = await db.sql<{ session_id: string }[]>`
        SELECT session_id FROM runs WHERE trigger_kind = 'message' AND trigger_ref = ${messageId} AND status = 'ok'`;
      await db.sql`INSERT INTO ledger (session_id, provider, model, kind, tokens, usage, at)
        VALUES (${r?.session_id ?? null}, 'anthropic', ${model}, 'settle', 1, ${db.sql.json({ input_tokens: 1000,
          cache_read_input_tokens: prompt - 1000, cache_creation_input_tokens: 0, output_tokens: 10 })}, clock_timestamp())`;
    };
    const starts = (): { argv: string[]; input: string; system: string | null }[] =>
      readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as never);
    const fresh = (i: number): boolean => starts()[i]?.argv.includes('--session-id') === true;
    const thread = async () => (await db.sql<{ parts: unknown; engine_session_id: string | null; pack_hash: string }[]>`
      SELECT parts, engine_session_id, pack_hash FROM threads WHERE id = ${threadId}`)[0];
    const manifest = async (messageId: string) => (await db.sql<{ m: Record<string, unknown> }[]>`
      SELECT context_manifest AS m FROM runs WHERE trigger_kind = 'message' AND trigger_ref = ${messageId} AND status = 'ok'`)[0]?.m;

    const m1 = await turn('alpha-turn');
    const packHash = (await thread())?.pack_hash;
    expect(fresh(0)).toBe(true);
    // 59% of the window on the conversation's model (a later side call on a small model is not its context): resumed.
    await settle(m1, 'claude-opus-5-5', 118_000);
    await settle(m1, 'claude-haiku-5-5', 190_000);
    const m2 = await turn('bravo-turn');
    expect(fresh(1)).toBe(false);
    expect(starts()[1]?.argv).toContain('--resume');
    expect(readParts((await thread())?.parts)).toEqual([]);
    expect(recapped).toEqual([]);

    // 61%: the next turn folds turns 1–4 into part 1 and starts a fresh session seeded with its note and no earlier turn.
    await settle(m2, 'claude-opus-5-5', 122_000);
    const m3 = await turn('charlie-turn');
    expect(recapped).toEqual([[1, 2, 3, 4]]);
    const parts = readParts((await thread())?.parts);
    expect(parts).toEqual([expect.objectContaining({ n: 1, upto_seq: 4, message: m3, reason: 'context', tokens: 122_000, window: 200_000 })]);
    expect(parts[0]?.note).toContain('PARTNOTE-1');
    expect(fresh(2)).toBe(true);
    const seed = starts()[2]?.input ?? '';
    expect(seed).toContain('PARTNOTE-1');
    expect(seed).toContain('charlie-turn');
    expect(seed).not.toContain('alpha-turn');
    expect(seed).not.toContain('bravo-turn');
    expect(await manifest(m3)).toMatchObject({ parts: 1, rollover: { n: 1, tokens: 122_000, window: 200_000 } });
    const sid3 = (await thread())?.engine_session_id;
    expect(sid3).toMatch(/^[0-9a-f-]{36}$/);

    // The fresh session's own turn measured nothing yet: the next turn resumes it, with no new part.
    await turn('delta-turn');
    expect(starts()[3]?.argv.slice(starts()[3]?.argv.indexOf('--resume'))).toContain(sid3);
    expect(readParts((await thread())?.parts)).toHaveLength(1);

    // A lane switch (the session lives on plan B, the pick is plan A): fresh, the same seed shape, no new part, no recap.
    await db.sql`UPDATE threads SET engine_lane = 'claude-b' WHERE id = ${threadId}`;
    await turn('echo-turn');
    expect(fresh(4)).toBe(true);
    const switched = starts()[4]?.input ?? '';
    expect(switched).toContain('PARTNOTE-1');
    expect(switched).toContain('charlie-turn');
    expect(switched).toContain('delta-turn');
    expect(switched).not.toContain('bravo-turn');
    expect(readParts((await thread())?.parts)).toHaveLength(1);
    expect(recapped).toHaveLength(1);

    // A compaction the engine did anyway: logged and counted in the run's manifest.
    const m6 = await turn('foxtrot COMPACT-NOW');
    expect(await manifest(m6)).toMatchObject({ compactions: 1 });
    expect(warnings).toContain('the engine compacted an owner thread\'s session');

    // Acceptance 14: the pack never changed (same hash, same system file on every start) and sbrain never asked for a compaction.
    expect((await thread())?.pack_hash).toBe(packHash);
    const systems = new Set(starts().map((s) => s.system));
    expect(systems.size).toBe(1);
    expect(starts().some((s) => s.input.includes('/compact'))).toBe(false);
  }, 60_000);

  it('a rollover without a recap step keeps the turns whole; a thread with nothing new to fold resumes', async () => {
    const opened = await openAppThread(db.sql, { registry: m0Registry(), timeZone: 'UTC' }, { agentId: 'main', mode: 'quick' });
    if (!opened.ok) throw new Error(opened.reason);
    const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
    const seen: { history: string[]; parts: string[]; engineSessionId: string | null }[] = [];
    const port = { loadMode: createOwnerTurnPort({ sql: db.sql, engine: { kind: 'fixture' }, mcpUrl: '', mirrorsDir: '', worktreesDir: '',
      knowledgeDir: scratch, dataDir: scratch, systemDir: SYSTEM_DIR }).loadMode,
    turn: async (i: { history: { text: string }[]; parts: string[]; engineSessionId: string | null }) => {
      seen.push({ history: i.history.map((h) => h.text), parts: i.parts, engineSessionId: i.engineSessionId });
      return { text: 'ok', engineSessionId: '01890000-0000-7000-8000-0000000000aa' };
    } };
    const turn = async (text: string): Promise<string> => {
      const m = await postOwnerMessage(db.sql, opened.threadId, { text, now: new Date() });
      if (!m.ok) throw new Error(m.reason);
      await leadTurnStage({ sql: db.sql, gate, ownerTurn: port as never }, opened.threadId, m.messageId);
      return m.messageId;
    };
    const m1 = await turn('one');
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'web', priority: 'owner' });
    await closeSession(db.sql, s.id);
    await db.sql`UPDATE runs SET session_id = ${s.id} WHERE trigger_ref = ${m1}`;
    await db.sql`INSERT INTO ledger (session_id, provider, model, kind, tokens, usage)
      VALUES (${s.id}, 'anthropic', 'claude-opus-5-5', 'settle', 1, ${db.sql.json({ input_tokens: 150_000 })})`;
    await turn('two');
    expect(seen[1]).toEqual({ history: ['one', 'ok'], parts: [], engineSessionId: null });
    const [t] = await db.sql<{ parts: unknown }[]>`SELECT parts FROM threads WHERE id = ${opened.threadId}`;
    expect(readParts(t?.parts)).toEqual([expect.objectContaining({ n: 1, upto_seq: 2, note: '' })]);
  });
});
