// The knowledge curator (plan step 4b commit 17, C1–C4; D-346): once a night per root of knowledge/ with notes past its
// watermark, a session in a worktree of its own merges them; code puts SOUL.md back, measures the edits, commits the
// worktree and merges it with the watermark in the merge commit. A conflict with a per-turn commit reruns once; a second
// one leaves the watermark and flags the night under "To check", which the brief lists. A halt kills the session and
// nothing is merged. A scripted session (a fake AgentRunPort editing files), a real repository, a live database.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { PAUSE_TASKS } from '../src/orch/control.js';
import { branchOf, curatorPrompt, curatorRef, curatorRuns, curatorStage, curatorTick, inboxItems, ownerEdits, pendingNotes }
  from '../src/orch/curator.js';
import { DeferJobError } from '../src/orch/jobs.js';
import { commitPaths, toCheckAtHead, withToCheck } from '../src/orch/knowledge.js';
import { buildPack } from '../src/orch/pack.js';
import type { AgentRunInput, AgentRunPort } from '../src/orch/ports.js';
import type { OrchDeps } from '../src/orch/support.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const git = (dir: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

describe('the curator, pure parts', () => {
  it('"To check" lines go at the end of their section, or into a new one before "## Dormant"', () => {
    expect(withToCheck('# M\n\n## Now\n\n- a\n\n## To check\n\n- old\n\n## Dormant\n', ['- new']))
      .toBe('# M\n\n## Now\n\n- a\n\n## To check\n\n- old\n- new\n\n## Dormant\n');
    expect(withToCheck('# M\n\n## Now\n\n## Dormant\n', ['- new'])).toBe('# M\n\n## Now\n\n## To check\n\n- new\n\n## Dormant\n');
    expect(withToCheck('# M\n', ['- new'])).toBe('# M\n\n## To check\n\n- new\n');
    expect(withToCheck('# M\n', [])).toBe('# M\n');
  });

  it('the prompt lists the notes, the rules and, for the root, the owner\'s messages of the day', () => {
    const at = new Date('2026-12-01T09:00:00Z');
    const p = curatorPrompt({ root: 'root', date: '2026-12-01', timeZone: 'Europe/Paris', base: 'a'.repeat(40), watermark: null,
      notes: ['notes/2026-12-01/thread-x.md'], sent: [{ at, connector: 'slack', conversation: 'slack:T:C', text: 'ok, ship it' }] });
    expect(p).toContain('- notes/2026-12-01/thread-x.md');
    expect(p).toContain('natural French');
    expect(p).toContain('MEMORY.md, people/, topics/ and USER.md');
    expect(p).toContain('"text": "ok, ship it"');
    expect(p).toContain('Never edit SOUL.md');
    const project = curatorPrompt({ root: 'projects/acme', date: '2026-12-01', timeZone: 'UTC', base: 'a'.repeat(40), watermark: 'b'.repeat(40),
      notes: ['projects/acme/notes/2026-12-01/mission-y.md'], sent: [] });
    expect(project).toContain('projects/acme/PROJECT.md');
    expect(project).toContain('natural French');
    expect(project).not.toContain('STYLE.md');
  });

  it('the prompt lists the owner\'s inbox and own edits as the owner\'s word (D-357)', () => {
    const p = curatorPrompt({ root: 'root', date: '2026-12-09', timeZone: 'UTC', base: 'a'.repeat(40), watermark: 'b'.repeat(40),
      notes: [], sent: [], inbox: ['inbox/porto.md'], ownerEdits: ['USER.md'] });
    expect(p).toContain('No note to merge this night.');
    expect(p).toContain('- inbox/porto.md');
    expect(p).toContain('keep inbox/README.md');
    expect(p).toMatch(/Files the owner edited themselves since the last run \(1\)[^\n]*\n- USER\.md/);
    expect(p).toContain('never revert it, "correct" it');
  });

  it('the curator is an activation: neither a pause nor a halt lets it be claimed', () => {
    expect(PAUSE_TASKS).not.toContain('curator');
  });
});

describe.skipIf(!TEST_DB_URL)('the knowledge curator (live database, real repository)', () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-curator-'));
  let n = 0;
  let dir = '';
  let dataDir = '';
  // 03:40 in Paris on the injected night, inside the run's window.
  let now = new Date('2026-12-01T02:40:00Z');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', now: () => now };
  const runs: AgentRunInput[] = [];
  let script: (i: AgentRunInput) => Promise<string> = async () => 'Nothing to change.';
  let deps: OrchDeps;

  const port: AgentRunPort = {
    run: async (i) => {
      runs.push(i);
      return { text: await script(i), engineSessionId: null };
    },
    missionWorkspace: async () => { throw new Error('no missions here'); },
  };
  /** A scripted Edit: replaces `from` with `to` in a file of the session's worktree. */
  const edit = (i: AgentRunInput, path: string, from: string, to: string): void => {
    const abs = join(i.cwd ?? '', path);
    writeFileSync(abs, readFileSync(abs, 'utf8').replace(from, to));
    i.onEvent?.({ kind: 'tool_call', name: 'Edit', paths: [abs] });
  };
  const addNote = async (path: string, text: string): Promise<void> => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
    await commitPaths(dir, [path], `note ${path}`);
  };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('curator', 'curator', 'agent', '{}', ${'0'.repeat(64)})`;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });
  afterAll(async () => {
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    n += 1;
    dir = join(tmp, `k${n}`, 'knowledge');
    dataDir = join(tmp, `k${n}`, 'data');
    expect(ensureKnowledgeRepo(dir, { projects: ['acme'] }).error).toBeNull();
    runs.length = 0;
    script = async () => 'Nothing to change.';
    now = new Date('2026-12-01T02:40:00Z');
    deps = { sql: db.sql, gate, now: () => now, knowledgeDir: dir, dataDir, steps: { agentRun: port } as never };
    await db.sql`DELETE FROM jobs`;
    await db.sql`DELETE FROM runs WHERE agent_id = 'curator'`;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  it('merges the notes in its worktree; the watermark moves in the merge commit; nothing new means no job', async () => {
    await addNote('notes/2026-11-30/thread-a.md', '# Conversation\n\n## Decisions\n\n- Dentist moved to Thursday.\n');
    expect(await curatorTick(deps)).toEqual(['root']); // the project has no note: no job for it
    expect(await curatorTick(deps)).toEqual([]); // once a night
    const base = git(dir, 'rev-parse', 'HEAD');
    script = async (i) => {
      expect(i.cwd).toBe(join(dataDir, 'curator', 'root'));
      expect(git(i.cwd ?? '', 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('curator/root');
      expect(i.prompt).toContain('- notes/2026-11-30/thread-a.md');
      edit(i, 'MEMORY.md', '## Now\n', '## Now\n\n- Dentist: Thursday (2026-11-30).\n');
      return 'MEMORY.md: the dentist under Now.';
    };
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-01' })).toBe('merged');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.purpose).toBe('curator');
    // The merge commit: two parents, the curator's edit and the watermark (the base) in it.
    expect(git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
    expect(git(dir, 'diff', '--name-only', 'HEAD^1', 'HEAD').split('\n').sort()).toEqual(['.sbrain/watermarks.json', 'MEMORY.md']);
    expect(JSON.parse(git(dir, 'show', 'HEAD:.sbrain/watermarks.json'))).toEqual({ root: { commit: base } });
    expect(git(dir, 'show', 'HEAD:MEMORY.md')).toContain('- Dentist: Thursday (2026-11-30).');
    expect(git(dir, 'status', '--porcelain')).toBe('');
    // The worktree and its branch are gone; the run's manifest has what it did (C4).
    expect(existsSync(join(dataDir, 'curator', 'root'))).toBe(false);
    expect(git(dir, 'branch', '--list', branchOf('root'))).toBe('');
    const [run] = await curatorRuns(db.sql, 'root');
    expect(run).toMatchObject({ ref: curatorRef('root', base), status: 'ok', manifest: { tools: { Edit: 1 }, rewritten: [],
      numstat: [{ path: 'MEMORY.md', added: 2, deleted: 0 }] } });
    // Nothing past the watermark now: no job, and the pack no longer lists the note as new (only as recent).
    expect((await pendingNotes(dir, 'HEAD', 'root')).notes).toEqual([]);
    await db.sql`DELETE FROM jobs`;
    expect(await curatorTick(deps)).toEqual([]);
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-01' })).toBe('nothing');
    expect(runs).toHaveLength(1);
    const pack = await buildPack({ sql: db.sql, knowledgeDir: dir, now: new Date('2026-12-10T09:00:00Z'), timeZone: 'UTC' }, { agentId: 'main' });
    expect(pack.items).not.toContain('notes/2026-11-30/thread-a.md');
  });

  it('runs only in the night\'s window, from curator_time', async () => {
    await addNote('notes/2026-11-30/thread-b.md', '# B\n');
    now = new Date('2026-12-01T02:20:00Z'); // 03:20 Paris: not yet
    expect(await curatorTick(deps)).toEqual([]);
    now = new Date('2026-12-01T06:00:00Z'); // 07:00 Paris: the night is over
    expect(await curatorTick(deps)).toEqual([]);
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('curator_time', '"06:30"')`;
    try {
      expect(await curatorTick(deps)).toEqual(['root']);
    } finally {
      await db.sql`DELETE FROM owner_settings WHERE key = 'curator_time'`;
    }
  });

  it('an edit to SOUL.md or .sbrain/ is undone; a rewritten file is listed under "To check", which the brief reads', async () => {
    const lines = Array.from({ length: 12 }, (_, k) => `- fact ${k}`).join('\n');
    writeFileSync(join(dir, 'topics', 'garden.md'), `# Garden\n\n${lines}\n`);
    await commitPaths(dir, ['topics/garden.md'], 'garden');
    await addNote('notes/2026-11-30/thread-c.md', '# C\n');
    const soul = git(dir, 'show', 'HEAD:SOUL.md');
    script = async (i) => {
      const cwd = i.cwd ?? '';
      writeFileSync(join(cwd, 'SOUL.md'), '# Soul\n\nRewritten by the curator.\n');
      writeFileSync(join(cwd, '.sbrain', 'watermarks.json'), '{"root": {"commit": "nope"}}\n');
      writeFileSync(join(cwd, 'topics', 'garden.md'), '# Garden\n\n- one fact\n');
      i.onEvent?.({ kind: 'tool_call', name: 'Write', paths: [] });
      return 'Rewrote the garden.';
    };
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-01' })).toBe('merged');
    expect(git(dir, 'show', 'HEAD:SOUL.md')).toBe(soul);
    expect(Object.keys(JSON.parse(git(dir, 'show', 'HEAD:.sbrain/watermarks.json')))).toEqual(['root']);
    expect(git(dir, 'show', 'HEAD:MEMORY.md')).toMatch(/## To check\n\n- 2026-12-01: the curator rewrote topics\/garden\.md \(-12\/\+1 lines\); check it\.\n\n## Dormant/);
    const [run] = await curatorRuns(db.sql, 'root');
    expect(run?.manifest).toMatchObject({ tools: { Write: 1 }, rewritten: ['topics/garden.md'] });
    expect(await toCheckAtHead(dir)).toEqual(['2026-12-01: the curator rewrote topics/garden.md (-12/+1 lines); check it.']);
  });

  it('a conflict with a per-turn commit reruns once on the new HEAD; a second one flags it and leaves the watermark', async () => {
    await addNote('notes/2026-11-30/thread-d.md', '# D\n');
    // During the session, the main agent's turn commits its own edit of the same line.
    const turn = async (text: string): Promise<void> => {
      writeFileSync(join(dir, 'MEMORY.md'), readFileSync(join(dir, 'MEMORY.md'), 'utf8').replace(/## Now\n[^#]*/, `## Now\n\n- ${text}\n\n`));
      await commitPaths(dir, ['MEMORY.md'], `thread turn: ${text}`);
    };
    let k = 0;
    script = async (i) => {
      k += 1;
      edit(i, 'MEMORY.md', '## Now\n', `## Now\n\n- curator line ${k}\n`);
      if (k === 1) await turn('the owner\'s turn');
      return 'Edited MEMORY.md.';
    };
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-01' })).toBe('merged');
    expect(runs).toHaveLength(2);
    const refs = (await curatorRuns(db.sql, 'root')).map((r) => r.ref);
    expect(new Set(refs).size).toBe(2);
    expect(git(dir, 'show', 'HEAD:MEMORY.md')).toContain('- curator line 2');
    expect(git(dir, 'show', 'HEAD:MEMORY.md')).not.toContain('curator line 1');
    expect(JSON.parse(git(dir, 'show', 'HEAD:.sbrain/watermarks.json'))).toEqual({ root: { commit: git(dir, 'rev-parse', 'HEAD^1') } });

    // Twice in a row: the notes wait, the watermark stays, and the owner sees it under "To check".
    await addNote('notes/2026-12-01/thread-e.md', '# E\n');
    const mark = git(dir, 'show', 'HEAD:.sbrain/watermarks.json');
    runs.length = 0;
    script = async (i) => {
      edit(i, 'MEMORY.md', '## Now\n', `## Now\n\n- curator again ${runs.length}\n`);
      await turn(`turn ${runs.length}`);
      return 'Edited MEMORY.md.';
    };
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-02' })).toBe('conflict');
    expect(runs).toHaveLength(2);
    expect(git(dir, 'show', 'HEAD:.sbrain/watermarks.json')).toBe(mark);
    expect((await pendingNotes(dir, 'HEAD', 'root')).notes).toEqual(['notes/2026-12-01/thread-e.md']);
    expect(await toCheckAtHead(dir)).toEqual([expect.stringMatching(/^2026-12-02: the curator's merge of the notes since [0-9a-f]{12} conflicted twice/)]);
    expect(git(dir, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(dataDir, 'curator', 'root'))).toBe(false);
  }, 20_000); // two sessions and three merges: about 4.5 s locally, past the 5 s default at times

  it('a project root runs apart from the root, on its own watermark', async () => {
    await addNote('projects/acme/notes/2026-11-30/mission-m.md', '# Mission\n\n- The API moved to v2.\n');
    expect(await curatorTick(deps)).toEqual(['projects/acme']);
    script = async (i) => {
      expect(i.cwd).toBe(join(dataDir, 'curator', 'projects-acme'));
      expect(i.prompt).toContain('projects/acme/PROJECT.md');
      edit(i, 'projects/acme/PROJECT.md', '## Now\n', '## Now\n\n- API v2 (2026-11-30).\n');
      return 'PROJECT.md updated.';
    };
    expect(await curatorStage(deps, { root: 'projects/acme', date: '2026-12-01' })).toBe('merged');
    expect(git(dir, 'show', 'HEAD:projects/acme/PROJECT.md')).toContain('- API v2 (2026-11-30).');
    expect(Object.keys(JSON.parse(git(dir, 'show', 'HEAD:.sbrain/watermarks.json')))).toEqual(['projects/acme']);
    expect((await pendingNotes(dir, 'HEAD', 'projects/acme')).notes).toEqual([]);
    // The root's own notes are another root's business.
    await addNote('notes/2026-11-30/thread-f.md', '# F\n');
    expect((await pendingNotes(dir, 'HEAD', 'root')).notes).toEqual(['notes/2026-11-30/thread-f.md']);
  });

  it('a halt kills the session: nothing is merged; after the resume the run is made again from the watermark, once', async () => {
    await addNote('notes/2026-11-30/thread-g.md', '# G\n');
    const head = git(dir, 'rev-parse', 'HEAD');
    script = async (i) => {
      edit(i, 'MEMORY.md', '## Now\n', '## Now\n\n- half-done\n');
      await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
      throw new Error('killed by the halt');
    };
    await expect(curatorStage(deps, { root: 'root', date: '2026-12-01' })).rejects.toBeInstanceOf(DeferJobError);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(await curatorRuns(db.sql, 'root')).toMatchObject([{ status: 'failed' }]);
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    script = async (i) => {
      expect(readFileSync(join(i.cwd ?? '', 'MEMORY.md'), 'utf8')).not.toContain('half-done'); // a fresh worktree
      edit(i, 'MEMORY.md', '## Now\n', '## Now\n\n- done\n');
      return 'Done.';
    };
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-01' })).toBe('merged');
    expect(git(dir, 'show', 'HEAD:MEMORY.md')).toContain('- done');
    expect(git(dir, 'log', '--merges', '--format=%s')).toBe(`curator root: merge 1 note up to ${head.slice(0, 12)}`);
  });

  it('files the owner\'s inbox: a run for an inbox item alone, the item deleted, README.md kept, owner edits listed (D-357)', async () => {
    const owner = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.com'];
    // A first night sets the watermark.
    await addNote('notes/2026-11-30/thread-a.md', '# A\n');
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-01' })).toBe('merged');
    expect(await ownerEdits(dir, null, 'HEAD', 'root')).toEqual([]);
    // The owner (another author) edits USER.md and drops a long item in inbox/: no note, still a job for the root.
    writeFileSync(join(dir, 'USER.md'), '# The owner\n\n- Tea, never coffee.\n');
    mkdirSync(join(dir, 'inbox'), { recursive: true });
    writeFileSync(join(dir, 'inbox', 'porto.md'), `${Array.from({ length: 12 }, (_, k) => `- Porto, day ${k + 1}.`).join('\n')}\n`);
    git(dir, 'add', '-A');
    git(dir, ...owner, 'commit', '-q', '-m', 'from the laptop');
    const wm = (await pendingNotes(dir, 'HEAD', 'root')).watermark;
    expect(await ownerEdits(dir, wm, 'HEAD', 'root')).toEqual(['USER.md', 'inbox/porto.md']);
    expect(await inboxItems(dir, 'HEAD')).toEqual(['inbox/porto.md']);
    now = new Date('2026-12-02T02:40:00Z');
    await db.sql`DELETE FROM jobs`;
    expect(await curatorTick(deps)).toEqual(['root']);
    script = async (i) => {
      expect(i.prompt).toContain('- inbox/porto.md');
      expect(i.prompt).toMatch(/Files the owner edited themselves[^\n]*\n- USER\.md\n- inbox\/porto\.md/);
      edit(i, 'MEMORY.md', '## Now\n', '## Now\n\n- Porto trip (from the owner\'s inbox).\n');
      rmSync(join(i.cwd ?? '', 'inbox', 'porto.md'));
      rmSync(join(i.cwd ?? '', 'inbox', 'README.md')); // put back by code
      return 'Filed the Porto trip.';
    };
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-02' })).toBe('merged');
    expect(git(dir, 'ls-files', 'inbox')).toBe('inbox/README.md');
    expect(git(dir, 'show', 'HEAD:MEMORY.md')).toContain('Porto trip');
    expect(git(dir, 'show', 'HEAD:USER.md')).toContain('Tea, never coffee.');
    expect(git(dir, 'log', '-1', '--format=%s')).toMatch(/^curator root: merge 0 notes and 1 inbox item up to /);
    const runsOf = await curatorRuns(db.sql, 'root');
    expect(runsOf.at(-1)?.manifest).toMatchObject({ inbox: 1, owner_edits: 2, rewritten: [] }); // a filed item is not a rewrite
    await db.sql`DELETE FROM jobs`;
    expect(await curatorTick(deps)).toEqual([]);
  });
  it('shows the session long citation lists as references and commits them whole (D-436)', async () => {
    const id = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
    const long = Array.from({ length: 9 }, (_, k) => id(100 + k));
    const other = Array.from({ length: 7 }, (_, k) => id(200 + k));
    const garden = `# Garden\n\n- The quinces ripen in October · evidence ${long.join(' ')}\n- The hedge is laurel · evidence ${other.join(' ')}\n`;
    const orchard = `# Orchard\n\n- Twelve apple trees · evidence ${other.join(' ')} · state {"nature":"report","subject":"topics/orchard.md"}\n`;
    writeFileSync(join(dir, 'topics', 'garden.md'), garden);
    writeFileSync(join(dir, 'topics', 'orchard.md'), orchard);
    await commitPaths(dir, ['topics/garden.md', 'topics/orchard.md'], 'garden and orchard');
    await addNote('notes/2026-11-30/thread-q.md', '# Q\n\n- The quinces are for jam.\n');
    const base = git(dir, 'rev-parse', 'HEAD');
    script = async (i) => {
      const cwd = i.cwd ?? '';
      const seen = readFileSync(join(cwd, 'topics', 'garden.md'), 'utf8');
      const ref = new RegExp(`The quinces ripen in October · evidence (${long[0]} \\(\\+8 #k[0-9a-f]{8}\\))\n`).exec(seen)?.[1];
      expect(ref).toBeDefined();
      expect(seen).not.toContain(long[1]);
      expect(git(cwd, 'status', '--porcelain', '--', '.', ':!.sbrain')).toBe(''); // the view is committed: the session sees only its own edits
      edit(i, 'topics/garden.md', 'The quinces ripen in October', 'The quinces ripen in October, for jam');
      edit(i, 'topics/garden.md', '- The hedge is laurel', `- A pear tree was planted · evidence ${id(900)} (+30 #kffffffff)\n- The hedge is laurel`);
      edit(i, 'MEMORY.md', '## Now\n', `## Now\n\n- Quince jam this autumn · evidence ${ref} ${id(901)}\n`);
      return 'Garden and Now.';
    };
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-01' })).toBe('merged');
    const merged = git(dir, 'show', 'HEAD:topics/garden.md') + '\n'; // the helper trims
    expect(merged).toContain(`- The quinces ripen in October, for jam · evidence ${long.join(' ')}\n`);
    expect(merged).toContain(`- The hedge is laurel · evidence ${other.join(' ')}\n`);
    expect(merged).toContain(`- A pear tree was planted · evidence ${id(900)}\n`); // an unknown reference keeps its first id
    const memory = git(dir, 'show', 'HEAD:MEMORY.md') + '\n';
    expect(memory).toContain(`- Quince jam this autumn · evidence ${[...long, id(901)].join(' ')}\n`);
    expect(memory).toContain(`the curator's edit of topics/garden.md broke a citation list (kept its first id, ${id(900)}); the full list is in the`
      + ` files at ${base.slice(0, 12)}. Check it.`);
    expect(git(dir, 'show', 'HEAD:topics/orchard.md') + '\n').toBe(orchard); // untouched: byte for byte, not in the merge
    expect(git(dir, 'diff', '--name-only', 'HEAD^1', 'HEAD').split('\n').sort()).toEqual(['.sbrain/watermarks.json', 'MEMORY.md', 'topics/garden.md']);
    expect(git(dir, 'rev-list', '--count', 'HEAD^2', `^${base}`)).toBe('1'); // the view's commit never reaches history
    expect(git(dir, 'log', '--format=%s', '-3')).not.toContain('evidence view');
    const [run] = await curatorRuns(db.sql, 'root');
    expect(run?.manifest).toMatchObject({ numstat: expect.arrayContaining([{ path: 'topics/garden.md', added: 2, deleted: 1 }]), rewritten: [] });
  });
});
