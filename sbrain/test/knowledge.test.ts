// The knowledge repository (D-279, D-337): `sbrain serve` creates `<instance>/knowledge` as a git repository with the
// memory layout (MEMORY.md §8.1); `sbrain knowledge migrate` moves the step-2 dossiers to `topics/`; a person's file is
// found by its entity line. Then the search index over it (D-336), and the commit queue: a turn's edits, committed by
// orch, only those paths, one commit at a time (D-342).

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentWorkdir, readAgentDefinitions } from '../src/core/agents.js';
import { ensureKnowledgeRepo, ensurePersonFile, ensureProjectDir, findPersonFile, migrateKnowledge, personSlug }
  from '../src/harness/knowledge.js';
import { killAll, liveCount } from '../src/core/children.js';
import { planACredentials } from '../src/core/lanes.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { DeferJobError, runOneJob } from '../src/orch/jobs.js';
import { commitPaths, fileScope, git as git2, knowledgePaths, reindex, removeStaleIndexLock, splitSections } from '../src/orch/knowledge.js';
import { leadTurnStage, openAppThread, postOwnerMessage } from '../src/orch/ownerturn.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { createOwnerTurnPort } from '../src/serve/ownerturn.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'sbrain-knowledge-'));
const git = (dir: string, ...args: string[]): string =>
  spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).stdout.trim();

const LAYOUT = ['.sbrain/watermarks.json', 'MEMORY.md', 'SOUL.md', 'STYLE.md', 'USER.md', 'inbox/README.md', 'notes/.gitkeep', 'people/.gitkeep',
  'procedures/.gitkeep', 'projects/.gitkeep', 'research/.gitkeep', 'topics/.gitkeep'];

describe('knowledge repository', () => {
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('a fresh directory gets the layout and one commit; then it is left alone', () => {
    const dir = join(tmp, 'a', 'knowledge');
    const first = ensureKnowledgeRepo(dir, { projects: ['atlas'] });
    expect(first).toEqual({ created: ['SOUL.md', 'USER.md', 'MEMORY.md', 'STYLE.md', '.sbrain/watermarks.json', 'inbox/README.md', 'notes/', 'people/',
      'topics/', 'procedures/', 'research/', 'projects/', 'projects/atlas/PROJECT.md', '.git', 'HEAD'], error: null });
    expect(git(dir, 'log', '--format=%an %s')).toBe('sbrain Knowledge repository: the memory layout');
    expect(git(dir, 'ls-files').split('\n').sort()).toEqual([...LAYOUT, 'projects/atlas/PROJECT.md'].sort());
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toMatch(/\n## Now\n\n## Dormant\n$/);
    expect(readFileSync(join(dir, 'projects', 'atlas', 'PROJECT.md'), 'utf8')).toMatch(/^# atlas\n[\s\S]*## Now\n\n## Dormant\n$/);
    expect(JSON.parse(readFileSync(join(dir, '.sbrain', 'watermarks.json'), 'utf8'))).toEqual({});
    // An agent's edits and commits are never touched again.
    writeFileSync(join(dir, 'MEMORY.md'), '# Memory\n\n## Now\n- Dentist: Tuesday 9:30.\n');
    expect(ensureKnowledgeRepo(dir, { projects: ['atlas'] })).toEqual({ created: [], error: null });
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toMatch(/Dentist/);
    expect(git(dir, 'rev-list', '--count', 'HEAD')).toBe('1');
    // A project added later gets its folder, uncommitted, like an agent's edit; a second call creates nothing.
    expect(ensureProjectDir(dir, 'beacon')).toBe('projects/beacon/PROJECT.md');
    expect(ensureProjectDir(dir, 'beacon')).toBeNull();
  });

  it('commits into a repository provision.sh only initialized, and never into one with history', () => {
    const dir = join(tmp, 'b');
    mkdirSync(dir, { recursive: true });
    spawnSync('git', ['-C', dir, 'init', '-q']);
    writeFileSync(join(dir, 'notes.md'), 'mine\n');
    expect(ensureKnowledgeRepo(dir).created).toContain('HEAD');
    expect(git(dir, 'ls-files')).toContain('notes.md');
    rmSync(join(dir, 'STYLE.md'));
    expect(ensureKnowledgeRepo(dir)).toEqual({ created: ['STYLE.md'], error: null }); // the file is back, uncommitted
    expect(git(dir, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('knowledge migrate moves the two step-2 dossiers to topics/ with git mv, once', () => {
    const dir = join(tmp, 'm');
    mkdirSync(join(dir, 'pro'), { recursive: true });
    mkdirSync(join(dir, 'perso'), { recursive: true });
    writeFileSync(join(dir, 'pro', 'LEAD.md'), '# Lead Pro\n\nQuarterly review on Friday.\n');
    writeFileSync(join(dir, 'perso', 'LEAD.md'), '# Lead Perso\n\nDentist: Tuesday 9:30.\n');
    expect(ensureKnowledgeRepo(dir).error).toBeNull(); // the step-2 repository, committed with its dossiers
    writeFileSync(join(dir, 'perso', 'LEAD.md'), '# Lead Perso\n\nDentist: Tuesday 9:30.\nGym: Thursday.\n'); // uncommitted edit
    writeFileSync(join(dir, 'scratch.md'), 'an agent\'s pending edit\n');
    const r = migrateKnowledge(dir);
    expect(r).toEqual({ moved: [{ from: 'pro/LEAD.md', to: 'topics/work.md' }, { from: 'perso/LEAD.md', to: 'topics/personal.md' }],
      skipped: [], error: null });
    expect(readFileSync(join(dir, 'topics', 'personal.md'), 'utf8')).toMatch(/Gym/);
    expect(existsSync(join(dir, 'pro'))).toBe(false);
    expect(existsSync(join(dir, 'perso'))).toBe(false);
    expect(git(dir, 'rev-list', '--count', 'HEAD')).toBe('2');
    const shown = git(dir, 'show', '--name-status', '--format=%s', 'HEAD');
    expect(shown).toMatch(/^Knowledge: the Lead dossiers move to topics\//);
    expect(shown).toMatch(/^R100\tpro\/LEAD\.md\ttopics\/work\.md$/m);
    expect(shown).toMatch(/^R\d+\tperso\/LEAD\.md\ttopics\/personal\.md$/m); // a rename, with the pending edit
    expect(git(dir, 'status', '--porcelain')).toBe('?? scratch.md'); // the move only; other edits stay pending
    expect(migrateKnowledge(dir)).toEqual({ moved: [], skipped: [], error: null });
    expect(git(dir, 'rev-list', '--count', 'HEAD')).toBe('2');
  });

  it('a person\'s file is found by its entity line, never by its name; a collision gets a suffix', () => {
    const dir = join(tmp, 'p');
    ensureKnowledgeRepo(dir);
    const sam = '0190e7a0-0000-7000-8000-0000000000a1';
    const other = '0190e7a0-0000-7000-8000-0000000000a2';
    expect(personSlug('Zoë Ångström-Lee')).toBe('zoe-angstrom-lee');
    expect(personSlug('  ')).toBe('person');
    expect(findPersonFile(dir, sam)).toBeNull();
    expect(ensurePersonFile(dir, sam, 'Sam Doe')).toBe('people/sam-doe.md');
    expect(readFileSync(join(dir, 'people', 'sam-doe.md'), 'utf8')).toBe(`sbrain-entity: ${sam}\n# Sam Doe\n`);
    expect(ensurePersonFile(dir, sam, 'Samuel Doe')).toBe('people/sam-doe.md'); // a new name finds the same file
    expect(ensurePersonFile(dir, other, 'Sam Doe')).toBe('people/sam-doe-2.md');
    // An agent may rename the file: the entity line still finds it.
    spawnSync('mv', [join(dir, 'people', 'sam-doe.md'), join(dir, 'people', 'sam.md')]);
    expect(findPersonFile(dir, sam.toUpperCase())).toBe('people/sam.md');
  });

  it('the main agent works at the knowledge root; a workdir under knowledge/ resolves there', () => {
    const defs = readAgentDefinitions(SYSTEM_DIR).agents;
    const dirs = { knowledgeDir: '/srv/sbrain/home/knowledge', dataDir: '/srv/sbrain/home/data' };
    const workdir = (id: string): string => agentWorkdir(id, defs.find((d) => d.def.id === id)?.def.workdir, dirs);
    expect(workdir('main')).toBe('/srv/sbrain/home/knowledge');
    expect(agentWorkdir('x', 'knowledge/projects/atlas', dirs)).toBe('/srv/sbrain/home/knowledge/projects/atlas');
    expect(agentWorkdir('x', null, dirs)).toBe('/srv/sbrain/home/data/agents/x');
  });
});

describe('knowledge search index: sections', () => {
  it('splits at ## headings outside code fences; a blank head is left out, numbers stay positional', () => {
    expect(splitSections('## One\nfirst\n\n## Two ##\nsecond\n```\n## not a heading\n```\n### three stays in two\n'))
      .toEqual([
        { section: 1, heading: 'One', text: '## One\nfirst' },
        { section: 2, heading: 'Two', text: '## Two ##\nsecond\n```\n## not a heading\n```\n### three stays in two' },
      ]);
    expect(splitSections('# Title\nintro\n## A\na')).toEqual([
      { section: 0, heading: null, text: '# Title\nintro' }, { section: 1, heading: 'A', text: '## A\na' }]);
    expect(splitSections('')).toEqual([]);
    expect(fileScope('projects/atlas/notes/x.md')).toBe('project:atlas');
    expect(fileScope('people/sam.md')).toBe('main');
  });
});

describe.skipIf(!TEST_DB_URL)('knowledge search index: reindex (live database)', () => {
  let db: FreshDb;
  const dir = join(tmp, 'index');
  const commit = (msg: string): void => {
    spawnSync('git', ['-C', dir, 'add', '-A']);
    spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg]);
  };
  const rows = async () => db.sql<{ path: string; section: number; scope: string }[]>`
    SELECT path, section, scope FROM knowledge_files ORDER BY path, section`;
  beforeAll(async () => { db = await freshDb(); });
  afterAll(async () => { await db.drop(); });

  it('indexes HEAD, is idempotent, and follows an edit, a rename and a delete', async () => {
    expect(await reindex(db.sql, join(tmp, 'nowhere'))).toEqual({ head: null, paths: 0, full: false });
    mkdirSync(join(dir, 'projects', 'atlas'), { recursive: true });
    spawnSync('git', ['-C', dir, 'init', '-q']);
    expect(await reindex(db.sql, dir)).toEqual({ head: null, paths: 0, full: false }); // no commit yet
    writeFileSync(join(dir, 'MEMORY.md'), '# Memory\n\n## Now\nThe offsite.\n');
    writeFileSync(join(dir, 'projects', 'atlas', 'PROJECT.md'), '## Goal\nShip v2.\n');
    mkdirSync(join(dir, '.sbrain'));
    writeFileSync(join(dir, '.sbrain', 'watermarks.json'), '{}\n');
    writeFileSync(join(dir, 'logo.bin'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    commit('one');
    const first = await reindex(db.sql, dir);
    expect(first).toMatchObject({ full: true, paths: 4 });
    expect(await rows()).toEqual([
      { path: 'MEMORY.md', section: 0, scope: 'main' }, { path: 'MEMORY.md', section: 1, scope: 'main' },
      { path: 'projects/atlas/PROJECT.md', section: 1, scope: 'project:atlas' }]);
    // A second pass at the same HEAD reads nothing and changes nothing.
    expect(await reindex(db.sql, dir)).toEqual({ head: first.head, paths: 0, full: false });
    expect(await rows()).toHaveLength(3);

    // An edit, a rename and a delete in one commit: only those paths are re-read.
    writeFileSync(join(dir, 'MEMORY.md'), '# Memory\n\n## Now\nThe offsite.\n\n## Dormant\nThe old site.\n');
    spawnSync('git', ['-C', dir, 'mv', 'projects/atlas/PROJECT.md', 'projects/atlas/README.md']);
    const ev = '0193a5b0-0000-7000-8000-00000000000e';
    const cl = '0193a5b0-0000-7000-8000-00000000000c';
    writeFileSync(join(dir, 'notes.md'), `## Note\nA note [ev ${ev}], read with [cl ${cl}].\n`);
    commit('two');
    const two = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    expect(await reindex(db.sql, dir)).toMatchObject({ head: two, full: false, paths: 4 });
    // A section's citations are its ledger rows (D-376), rebuilt with the index.
    const ledger = () => db.sql`SELECT item_id, on_kind, on_id, role FROM derived_from WHERE item_kind = 'file' ORDER BY on_kind`;
    expect(await ledger()).toEqual([{ item_id: 'notes.md#1', on_kind: 'claim', on_id: cl, role: 'basis' },
      { item_id: 'notes.md#1', on_kind: 'event', on_id: ev, role: 'source' }]);
    rmSync(join(dir, 'notes.md'));
    commit('three');
    expect(await reindex(db.sql, dir)).toMatchObject({ full: false, paths: 1 });
    expect(await ledger()).toEqual([]);
    expect(await rows()).toEqual([
      { path: 'MEMORY.md', section: 0, scope: 'main' }, { path: 'MEMORY.md', section: 1, scope: 'main' },
      { path: 'MEMORY.md', section: 2, scope: 'main' }, { path: 'projects/atlas/README.md', section: 1, scope: 'project:atlas' }]);
    // A row keeps the commit it was read at: MEMORY.md last changed in the second.
    expect(await db.sql`SELECT DISTINCT commit FROM knowledge_files WHERE path = 'MEMORY.md'`).toEqual([{ commit: two }]);
    const head = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();

    // An index built from a commit git no longer knows is rebuilt whole.
    await db.sql`UPDATE knowledge_index SET head = ${'f'.repeat(40)}`;
    expect(await reindex(db.sql, dir)).toMatchObject({ head, full: true, paths: 4 });
    expect(await rows()).toHaveLength(4);
  });
});

describe('the commit queue (D-342)', () => {
  const repo = (name: string): string => {
    const dir = join(tmp, 'commits', name);
    expect(ensureKnowledgeRepo(dir).error).toBeNull();
    return dir;
  };
  const subjects = (dir: string): string[] => git(dir, 'log', '--format=%s').split('\n');

  it('keeps a turn\'s paths inside the repository, relative, never under .git', () => {
    const dir = join(tmp, 'paths', 'knowledge');
    expect(knowledgePaths(dir, [join(dir, 'people/sam.md'), join(dir, 'topics', '..', 'MEMORY.md'), join(tmp, 'paths', 'elsewhere.md'),
      join(dir, '.git', 'config'), dir, join(dir, 'people/sam.md'), '/etc/passwd'])).toEqual(['MEMORY.md', 'people/sam.md']);
    expect(knowledgePaths(dir, [])).toEqual([]);
  });

  it('commits only the turn\'s paths; another session\'s edits, staged or not, stay out', async () => {
    const dir = repo('only');
    writeFileSync(join(dir, 'MEMORY.md'), '# Memory\n\n## Now\n- the turn\'s edit\n');
    mkdirSync(join(dir, 'people'), { recursive: true });
    writeFileSync(join(dir, 'people', 'sam.md'), '# Sam\n');
    writeFileSync(join(dir, 'USER.md'), '# User\nanother session, unstaged\n');
    writeFileSync(join(dir, 'STYLE.md'), '# Style\nanother session, staged\n');
    spawnSync('git', ['-C', dir, 'add', 'STYLE.md']);
    rmSync(join(dir, 'research', '.gitkeep'));
    const c = await commitPaths(dir, ['MEMORY.md', 'people/sam.md', 'research/.gitkeep', 'topics/never-written.md'], 'thread t turn 1');
    expect(c).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(subjects(dir)[0]).toBe('thread t turn 1');
    expect(git(dir, 'show', '--name-status', '--format=', 'HEAD').split('\n').sort())
      .toEqual(['A\tpeople/sam.md', 'D\tresearch/.gitkeep', 'M\tMEMORY.md']);
    // The other session's files: unchanged in the index and the tree, uncommitted.
    expect(git(dir, 'status', '--porcelain', '--', 'USER.md', 'STYLE.md')).toBe('M  STYLE.md\n M USER.md'.trim());
    // Nothing left to commit: a re-run is a success that makes no commit.
    expect(await commitPaths(dir, ['MEMORY.md', 'people/sam.md'], 'thread t turn 1')).toBeNull();
    expect(await commitPaths(dir, [], 'empty')).toBeNull();
    expect(await commitPaths(join(tmp, 'commits', 'not-a-repo'), ['x.md'], 'none')).toBeNull();
    // An edit put back as it was at HEAD is nothing to commit either.
    const before = readFileSync(join(dir, 'MEMORY.md'), 'utf8');
    writeFileSync(join(dir, 'MEMORY.md'), 'scratch');
    spawnSync('git', ['-C', dir, 'add', 'MEMORY.md']);
    writeFileSync(join(dir, 'MEMORY.md'), before);
    expect(await commitPaths(dir, ['MEMORY.md'], 'undone')).toBeNull();
    expect(subjects(dir)).toHaveLength(2);
  });

  it('two commits at once both land, one after the other (acceptance 12, first half)', async () => {
    const dir = repo('two');
    writeFileSync(join(dir, 'USER.md'), '# User\none\n');
    writeFileSync(join(dir, 'STYLE.md'), '# Style\ntwo\n');
    const [a, b] = await Promise.all([commitPaths(dir, ['USER.md'], 'thread a turn 1'), commitPaths(dir, ['STYLE.md'], 'thread b turn 1')]);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(subjects(dir).slice(0, 2).sort()).toEqual(['thread a turn 1', 'thread b turn 1']);
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('another git holding index.lock defers the job; boot recovery removes a stale one', async () => {
    const dir = repo('locked');
    writeFileSync(join(dir, 'USER.md'), '# User\nlocked\n');
    writeFileSync(join(dir, '.git', 'index.lock'), '');
    await expect(commitPaths(dir, ['USER.md'], 'locked')).rejects.toBeInstanceOf(DeferJobError);
    expect(removeStaleIndexLock(dir)).toBe(true);
    expect(removeStaleIndexLock(dir)).toBe(false);
    expect(await commitPaths(dir, ['USER.md'], 'unlocked')).not.toBeNull();
  });

  it('a git child is registered: a halt kills it', async () => {
    const dir = repo('halt');
    const before = liveCount();
    const run = git2(dir, ['-c', 'alias.hold=!sleep 5 </dev/null >/dev/null 2>&1', 'hold']);
    for (let i = 0; i < 100 && liveCount() === before; i++) await new Promise((r) => setTimeout(r, 10));
    expect(liveCount()).toBe(before + 1);
    const t0 = Date.now();
    killAll();
    expect(await run).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});

describe.skipIf(!TEST_DB_URL)('the commit queue: per-turn commits (live database)', () => {
  let db: FreshDb;
  const scratch = mkdtempSync(join(tmpdir(), 'sbrain-commit-turn-'));
  const dir = join(scratch, 'knowledge');
  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('main', 'main', 'agent', ${db.sql.json({ workdir: 'knowledge', default_mode: 'quick' })}, ${'0'.repeat(64)})
      ON CONFLICT (id) DO NOTHING`;
    expect(ensureKnowledgeRepo(dir).error).toBeNull();
    await reindex(db.sql, dir);
  });
  afterAll(async () => {
    rmSync(scratch, { recursive: true, force: true });
    await db.drop();
  });

  it('an owner turn\'s Write and Edit calls become one knowledge.commit job with the reply; the job commits them and reindexes', async () => {
    // A stand-in Claude CLI: a Write inside the repository, an Edit outside it, then the reply.
    const inside = join(dir, 'people', 'sam.md');
    const outside = join(scratch, 'elsewhere.md');
    const js = join(scratch, 'claude-edit.cjs');
    writeFileSync(js, `
      const fs = require('node:fs');
      let input = '';
      process.stdin.on('data', (c) => { input += c; });
      process.stdin.on('end', () => {
        fs.mkdirSync(${JSON.stringify(join(dir, 'people'))}, { recursive: true });
        fs.writeFileSync(${JSON.stringify(inside)}, '# Sam\\n\\n## Now\\n- prefers mornings\\n');
        fs.writeFileSync(${JSON.stringify(outside)}, 'not memory\\n');
        const line = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
        line({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
        line({ type: 'assistant', message: { id: 'm1', content: [
          { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: ${JSON.stringify(inside)}, content: 'x' } },
          { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: ${JSON.stringify(outside)}, old_string: 'a', new_string: 'b' } },
          { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'ls' } }] } });
        line({ type: 'result', subtype: 'success', is_error: false, result: 'Noted Sam.' });
      });`);
    const bin = join(scratch, 'claude-edit');
    writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`);
    chmodSync(bin, 0o755);
    // Another session's edit, uncommitted: it stays out of the turn's commit.
    writeFileSync(join(dir, 'USER.md'), '# User\nanother session\n');
    const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
    const port = createOwnerTurnPort({ sql: db.sql, engine: { kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:1',
      credentials: planACredentials('sk-ant-oat01-fake-test-token'), claudeBin: bin }, mcpUrl: 'http://127.0.0.1:1/mcp',
    mirrorsDir: join(scratch, 'mirrors'), worktreesDir: join(scratch, 'worktrees'), knowledgeDir: dir, dataDir: join(scratch, 'data'),
    systemDir: SYSTEM_DIR });
    const opened = await openAppThread(db.sql, gate, { agentId: 'main', mode: 'quick' });
    if (!opened.ok) throw new Error(opened.reason);
    const m = await postOwnerMessage(db.sql, opened.threadId, { text: 'Sam prefers mornings.', now: new Date() });
    if (!m.ok) throw new Error(m.reason);
    await leadTurnStage({ sql: db.sql, gate, ownerTurn: port, knowledgeDir: dir }, opened.threadId, m.messageId);
    await db.sql`UPDATE jobs SET status = 'done' WHERE task = 'lead.turn'`;
    const jobs = await db.sql<{ payload: { paths: string[]; message: string }; job_key: string }[]>`
      SELECT payload, job_key FROM jobs WHERE task = 'knowledge.commit'`;
    expect(jobs).toEqual([{ payload: { paths: ['people/sam.md'], message: `thread ${opened.threadId} turn 1` },
      job_key: `knowledge:commit:turn:${m.messageId}` }]);
    const [run] = await db.sql<{ touched: string[] }[]>`SELECT output->'touched' AS touched FROM runs WHERE trigger_kind = 'message'`;
    expect(run?.touched).toEqual([inside, outside]);

    // The job (serve's handler): the commit, then the index at the new HEAD.
    const deps = { sql: db.sql, gate, now: () => new Date(), steps: {}, knowledgeDir: dir } as unknown as OrchDeps;
    const commit = pipelineHandlers(deps)['knowledge.commit'];
    if (!commit) throw new Error('no knowledge.commit handler');
    const handlers = { 'knowledge.commit': commit };
    expect(await runOneJob(db.sql, { handlers })).toBe('done');
    expect(git(dir, 'log', '-1', '--format=%s')).toBe(`thread ${opened.threadId} turn 1`);
    expect(git(dir, 'show', '--name-only', '--format=', 'HEAD')).toBe('people/sam.md');
    expect(git(dir, 'status', '--porcelain')).toBe('M USER.md');
    const [idx] = await db.sql<{ head: string }[]>`SELECT head FROM knowledge_index`;
    expect(idx?.head).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(await db.sql`SELECT path FROM knowledge_files WHERE path = 'people/sam.md' AND section = 1`).toEqual([{ path: 'people/sam.md' }]);

    // An index.lock defers the job without spending an attempt; once it is gone, a re-run is a no-op.
    await db.sql`INSERT INTO jobs (task, payload, job_key) SELECT task, payload, job_key FROM jobs WHERE task = 'knowledge.commit'`;
    writeFileSync(join(dir, '.git', 'index.lock'), '');
    writeFileSync(inside, '# Sam\n\n## Now\n- prefers afternoons\n');
    expect(await runOneJob(db.sql, { handlers })).toBe('retry');
    expect(await db.sql`SELECT status, attempts FROM jobs WHERE task = 'knowledge.commit' AND status <> 'done'`)
      .toEqual([{ status: 'queued', attempts: 0 }]);
    rmSync(join(dir, '.git', 'index.lock'));
    await db.sql`UPDATE jobs SET run_at = now() WHERE status = 'queued'`;
    expect(await runOneJob(db.sql, { handlers })).toBe('done');
    expect(git(dir, 'rev-list', '--count', 'HEAD')).toBe('3');
  });
});
