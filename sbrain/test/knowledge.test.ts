// The knowledge repository (D-279, D-337): `sbrain serve` creates `<instance>/knowledge` as a git repository with the
// memory layout (MEMORY.md §8.1); `sbrain knowledge migrate` moves the step-2 dossiers to `topics/`; a person's file is
// found by its entity line. Then the search index over it (D-336).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentWorkdir, readAgentDefinitions } from '../src/core/agents.js';
import { ensureKnowledgeRepo, ensurePersonFile, ensureProjectDir, findPersonFile, migrateKnowledge, personSlug }
  from '../src/harness/knowledge.js';
import { fileScope, reindex, splitSections } from '../src/orch/knowledge.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'sbrain-knowledge-'));
const git = (dir: string, ...args: string[]): string =>
  spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).stdout.trim();

const LAYOUT = ['.sbrain/watermarks.json', 'MEMORY.md', 'SOUL.md', 'STYLE.md', 'USER.md', 'notes/.gitkeep', 'people/.gitkeep',
  'procedures/.gitkeep', 'projects/.gitkeep', 'research/.gitkeep', 'topics/.gitkeep'];

describe('knowledge repository', () => {
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('a fresh directory gets the layout and one commit; then it is left alone', () => {
    const dir = join(tmp, 'a', 'knowledge');
    const first = ensureKnowledgeRepo(dir, { projects: ['atlas'] });
    expect(first).toEqual({ created: ['SOUL.md', 'USER.md', 'MEMORY.md', 'STYLE.md', '.sbrain/watermarks.json', 'notes/', 'people/',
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
    writeFileSync(join(dir, 'notes.md'), '## Note\nA note.\n');
    commit('two');
    const two = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    expect(await reindex(db.sql, dir)).toMatchObject({ head: two, full: false, paths: 4 });
    rmSync(join(dir, 'notes.md'));
    commit('three');
    expect(await reindex(db.sql, dir)).toMatchObject({ full: false, paths: 1 });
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
