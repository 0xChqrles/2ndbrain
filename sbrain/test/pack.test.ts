// The frozen pack and the live tail (plan step 4b commit 10, P1–P5; D-338): the main agent's pack in its order, read
// from knowledge/ at HEAD (an uncommitted file never enters it), notes past the curator's watermark plus today's and
// yesterday's, the turns of a thread whose note is not committed yet (acceptance 6, first half), an inbound session's
// sender file; stored once on the thread. Then end to end with a stand-in Claude CLI: the system addition passed from
// `<data>/packs/<thread>.md` is byte-identical on every turn and after a `/mode` switch, `threads.pack_hash` never
// changes, and the mode card heads the user turn (acceptance 7, CI half). Runs only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sessionCharter } from '../src/core/agents.js';
import { planACredentials } from '../src/core/lanes.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { agentSessionSystemAppend } from '../src/harness/prompt.js';
import { leadTurnStage, openAppThread, postOwnerMessage } from '../src/orch/ownerturn.js';
import { buildLeadPack, buildPack, localDate, threadPack } from '../src/orch/pack.js';
import { appendMessage, openThread } from '../src/orch/threads.js';
import { createOwnerTurnPort } from '../src/serve/ownerturn.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));
const DAY = 24 * 3_600_000;
const TZ = 'UTC';
const ALEX = '0193a5c4-0000-7000-8000-00000000a1e5';

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8' }).trim();
}
function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}
function commit(dir: string, message: string): string {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

describe.skipIf(!TEST_DB_URL)('the frozen pack (live database)', () => {
  let db: FreshDb;
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-pack-test-')));
  const dir = join(scratch, 'knowledge');
  const now = new Date();
  const day = (k: number): string => localDate(new Date(now.getTime() - k * DAY), TZ);
  const deps = () => ({ sql: db.sql, knowledgeDir: dir, now, timeZone: TZ });

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('main', 'main', 'agent', ${db.sql.json({ workdir: 'knowledge', default_mode: 'quick' })}, ${'0'.repeat(64)})
      ON CONFLICT (id) DO NOTHING`;
    await db.sql`INSERT INTO commitments (side, text, due_at, dated, domain, counterparty_text)
                 VALUES ('me', 'Send the deck', ${new Date(now.getTime() + 2 * DAY)}, true, 'synthetic', 'Alex')`;
    expect(ensureKnowledgeRepo(dir, { projects: ['acme'] }).error).toBeNull();
    put(dir, 'SOUL.md', '# Soul\n\nWarm, brief, exact.\n');
    put(dir, 'USER.md', '# The owner\n\nPrefers mornings.\n');
    put(dir, 'MEMORY.md', '# Memory\n\n## Now\n\n- the acme launch\n\n## Dormant\n');
    put(dir, 'projects/acme/PROJECT.md', '# acme\n\nIndex.\n\n## Now\n\n- ship v2 on Friday\n\n## Dormant\n');
    put(dir, `notes/${day(20)}/thread-merged.md`, '# merged note\n');
    const merged = commit(dir, 'notes the curator merged');
    put(dir, '.sbrain/watermarks.json', `${JSON.stringify({ root: { commit: merged } })}\n`);
    put(dir, `notes/${day(10)}/inbound-late.md`, '# unmerged older note\n');
    put(dir, `notes/${day(1)}/mission-y.md`, '# yesterday note\n');
    put(dir, `notes/${day(0)}/thread-z.md`, '# today note\n');
    put(dir, 'people/alex.md', `sbrain-entity: ${ALEX}\n# Alex\n\nA colleague.\n`);
    commit(dir, 'watermark and notes');
    // Uncommitted: a session half-way through its edits.
    put(dir, `notes/${day(0)}/thread-uncommitted.md`, '# not yet\n');
    put(dir, 'MEMORY.md', '# Memory\n\nHALF WRITTEN\n');
  });
  afterAll(async () => {
    rmSync(scratch, { recursive: true, force: true });
    await db.drop();
  });

  it('the main agent\'s pack: its order, MEMORY.md whole, each project\'s Now, notes past the watermark plus today\'s and yesterday\'s, the tree; HEAD only', async () => {
    const p = await buildPack(deps(), { agentId: 'main' });
    const at = (s: string): number => {
      const i = p.text.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [at('<file path="SOUL.md">'), at('<file path="USER.md">'), at('<file path="MEMORY.md">'),
      at('<project_now path="projects/acme/PROJECT.md">'), at('<standing_state>'), at(`<note path="notes/${day(10)}/inbound-late.md">`),
      at(`<note path="notes/${day(1)}/mission-y.md">`), at(`<note path="notes/${day(0)}/thread-z.md">`), at('<tree>')];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(p.text).toContain('# Memory\n\n## Now\n\n- the acme launch\n\n## Dormant');
    expect(p.text).toContain('## Now\n\n- ship v2 on Friday');
    expect(p.text).toContain('Send the deck');
    expect(p.text).toContain('people/alex.md: # Alex');
    expect(p.text).not.toContain(`<note path="notes/${day(20)}/thread-merged.md">`); // under the curator's watermark
    expect(p.text).not.toContain('<person'); // not an inbound session
    // Never the working tree.
    expect(p.text).not.toContain('HALF WRITTEN');
    expect(p.text).not.toContain('thread-uncommitted');
    expect(p.commit).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(p.items.slice(0, 4)).toEqual(['SOUL.md', 'USER.md', 'MEMORY.md', 'projects/acme/PROJECT.md#1']);
    expect(p.items.some((i) => i.startsWith('commitment:'))).toBe(true);
    expect(p.hash).toMatch(/^[0-9a-f]{64}$/);
    // Deterministic: the same inputs, the same bytes.
    expect((await buildPack(deps(), { agentId: 'main' })).hash).toBe(p.hash);
    // An inbound session's pack adds the sender's people/ file, found by its entity line.
    const inbound = await buildPack(deps(), { agentId: 'main', inbound: { authorId: ALEX } });
    expect(inbound.text).toContain('<person path="people/alex.md" sender="true">');
    expect(inbound.items).toContain('people/alex.md');
  });

  it('a Project Lead\'s pack: SOUL, USER, its PROJECT.md whole, its notes, its tree; nothing of the main agent\'s (D-339)', async () => {
    put(dir, `projects/acme/notes/${day(3)}/mission-m.md`, '# acme mission note\n');
    put(dir, `projects/other/notes/${day(0)}/mission-o.md`, '# other project note\n');
    commit(dir, 'project notes');
    const p = await buildLeadPack(deps(), { agentId: 'pl:acme', slug: 'acme', projectId: null });
    const at = (s: string): number => {
      const i = p.text.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [at('<file path="SOUL.md">'), at('<file path="USER.md">'), at('<file path="projects/acme/PROJECT.md">'),
      at(`<note path="projects/acme/notes/${day(3)}/mission-m.md">`), at('<tree>')];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(p.text).toContain('# acme\n\nIndex.\n\n## Now'); // whole
    expect(p.text).toContain(`your memory is ${dir}/projects/acme/`);
    for (const absent of ['<file path="MEMORY.md">', 'Send the deck', 'other project note', `notes/${day(0)}/thread-z.md`, 'people/alex.md']) {
      expect(p.text, absent).not.toContain(absent);
    }
    expect(p.items.slice(0, 3)).toEqual(['SOUL.md', 'USER.md', 'projects/acme/PROJECT.md']);
  });

  it('thread 2 on a later day holds thread 1\'s turns while its note is missing, then the note instead (acceptance 6)', async () => {
    const t1 = await openThread(db.sql, { agentId: 'main', surface: 'telegram', mode: 'quick', domain: 'synthetic', projectId: null });
    await appendMessage(db.sql, t1, { author: 'owner', text: 'Remind me about the passport renewal.' });
    await appendMessage(db.sql, t1, { author: 'agent', text: 'Noted: the passport renewal.' });
    await db.sql`UPDATE threads SET closed_at = ${now} WHERE id = ${t1}`;
    const t2 = await openThread(db.sql, { agentId: 'main', surface: 'app', mode: 'quick', domain: 'synthetic', projectId: null });
    const later = { ...deps(), now: new Date(now.getTime() + DAY) };
    const p = await buildPack(later, { agentId: 'main', threadId: t2 });
    expect(p.text).toContain(`<thread id="${t1}" surface="telegram"`);
    expect(p.text).toContain('OWNER: Remind me about the passport renewal.\n\nYOU: Noted: the passport renewal.');
    expect(p.text).not.toContain(`<thread id="${t2}"`);
    // Its note committed: the note, not the turns.
    put(dir, `notes/${day(0)}/thread-${t1}.md`, '# Thread note\n\nThe owner wants a reminder about the passport renewal.\n');
    commit(dir, 'a thread note');
    const q = await buildPack(later, { agentId: 'main', threadId: t2 });
    expect(q.text).toContain(`<note path="notes/${day(0)}/thread-${t1}.md">`);
    expect(q.text).not.toContain(`<thread id="${t1}"`);
  });

  it('stored once on the thread: a later call returns the same bytes even after knowledge/ moved', async () => {
    const t = await openThread(db.sql, { agentId: 'main', surface: 'app', mode: 'quick', domain: 'synthetic', projectId: null });
    const first = await threadPack(deps(), t);
    put(dir, 'topics/new.md', '# New topic\n');
    commit(dir, 'a new topic');
    const second = await threadPack(deps(), t);
    expect(second).toEqual(first);
    expect(second.text).not.toContain('topics/new.md');
    const [row] = await db.sql<{ pack_hash: string; pack_commit: string | null }[]>`SELECT pack_hash, pack_commit FROM threads WHERE id = ${t}`;
    expect(row).toEqual({ pack_hash: first.hash, pack_commit: first.commit });
  });

  it('end to end: the pack file is byte-identical on every turn and after /mode; the mode card heads the user turn (acceptance 7)', async () => {
    const log = join(scratch, 'claude-starts.jsonl');
    const js = join(scratch, 'claude-pack.cjs');
    writeFileSync(js, `
      const fs = require('node:fs');
      let input = '';
      process.stdin.on('data', (c) => { input += c; });
      process.stdin.on('end', () => {
        const argv = process.argv.slice(2);
        const f = argv.indexOf('--append-system-prompt-file');
        const file = f < 0 ? null : argv[f + 1];
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, file, system: file ? fs.readFileSync(file, 'utf8') : null, input }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Reply.' }) + '\\n');
      });`);
    const bin = join(scratch, 'claude-pack');
    writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`);
    chmodSync(bin, 0o755);
    const dataDir = join(scratch, 'data');
    const gate: GateDeps = { registry: m0Registry(), timeZone: TZ };
    const port = createOwnerTurnPort({ sql: db.sql, engine: { kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:1',
      credentials: planACredentials('sk-ant-oat01-fake-test-token'), claudeBin: bin }, mcpUrl: 'http://127.0.0.1:1/mcp',
    mirrorsDir: join(scratch, 'mirrors'), worktreesDir: join(scratch, 'worktrees'), knowledgeDir: dir, dataDir, systemDir: SYSTEM_DIR });
    const opened = await openAppThread(db.sql, gate, { agentId: 'main', mode: 'quick' });
    if (!opened.ok) throw new Error(opened.reason);
    for (const [text, mode] of [['What is on today?', null], ['And tomorrow?', null], ['Help me decide on the venue.', 'decide']] as const) {
      const m = await postOwnerMessage(db.sql, opened.threadId, { text, mode, now: new Date() });
      if (!m.ok) throw new Error(m.reason);
      await leadTurnStage({ sql: db.sql, gate, ownerTurn: port, knowledgeDir: dir }, opened.threadId, m.messageId);
      await db.sql`UPDATE jobs SET status = 'done' WHERE task = 'lead.turn'`;
      put(dir, `topics/${text.length}.md`, `# ${text}\n`); // knowledge/ moves between turns: the pack does not
      commit(dir, `between turns ${text.length}`);
    }
    const starts = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; file: string | null;
      system: string | null; input: string });
    expect(starts).toHaveLength(3);
    const [t] = await db.sql<{ pack: string; pack_hash: string }[]>`SELECT pack, pack_hash FROM threads WHERE id = ${opened.threadId}`;
    const want = agentSessionSystemAppend({ agentId: 'main', charter: sessionCharter('main', SYSTEM_DIR), workdir: dir, pack: t?.pack ?? '' });
    for (const s of starts) {
      expect(s.file).toBe(join(dataDir, 'packs', `${opened.threadId}.md`));
      expect(s.system).toBe(want); // byte for byte, turn 1, turn 2 and after the /mode switch
      expect(s.argv).not.toContain('--append-system-prompt');
    }
    // Turn 2 and 3 resume the thread's session; the mode card and nothing of the pack's in the user turn.
    expect(starts.slice(1).every((s) => s.argv.includes('--resume'))).toBe(true);
    expect(starts[0]?.input.startsWith('<live>\nInteraction mode: quick.')).toBe(true);
    expect(starts[2]?.input.startsWith('<live>\nInteraction mode: decide.')).toBe(true);
    expect(starts[2]?.input).toContain('Help me decide on the venue.');
    expect(want).not.toContain('Interaction mode');
    // The hash is the thread's from the first turn on, and every run's manifest names it.
    const manifests = await db.sql<{ pack_hash: string; pack: string[] }[]>`
      SELECT context_manifest->>'pack_hash' AS pack_hash, context_manifest->'pack' AS pack FROM runs
      WHERE trigger_kind = 'message' AND agent_id = 'main' ORDER BY started_at`;
    expect(manifests.map((r) => r.pack_hash)).toEqual([t?.pack_hash, t?.pack_hash, t?.pack_hash]);
    expect(manifests[0]?.pack).toContain('SOUL.md');
  });
});
