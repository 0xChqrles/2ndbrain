// The knowledge repository (plan A6; D-279): `sbrain serve` creates `<instance>/knowledge` as a git repository with
// `pro/` and `perso/`, where Lead Pro and Lead Perso work (agentWorkdir resolves their definitions' workdir there).

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentWorkdir, readAgentDefinitions } from '../src/core/agents.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { fileScope, reindex, splitSections } from '../src/orch/knowledge.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'sbrain-knowledge-'));
const git = (dir: string, ...args: string[]): string =>
  spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).stdout.trim();

describe('knowledge repository', () => {
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('creates the repository with pro/ and perso/ dossiers and one commit, then leaves it alone', () => {
    const dir = join(tmp, 'a', 'knowledge');
    const first = ensureKnowledgeRepo(dir);
    expect(first).toEqual({ created: ['README.md', 'pro/LEAD.md', 'perso/LEAD.md', '.git', 'HEAD'], error: null });
    expect(git(dir, 'log', '--format=%an %s')).toBe('sbrain Knowledge repository: README, pro/ and perso/ dossiers');
    expect(git(dir, 'ls-files').split('\n').sort()).toEqual(['README.md', 'perso/LEAD.md', 'pro/LEAD.md']);
    // An agent's edits and commits are never touched again.
    writeFileSync(join(dir, 'perso', 'LEAD.md'), '# Lead Perso\n\nDentist: Tuesday 9:30.\n');
    expect(ensureKnowledgeRepo(dir)).toEqual({ created: [], error: null });
    expect(readFileSync(join(dir, 'perso', 'LEAD.md'), 'utf8')).toMatch(/Dentist/);
    expect(git(dir, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('commits into a repository provision.sh only initialized, and never into one with history', () => {
    const dir = join(tmp, 'b');
    mkdirSync(dir, { recursive: true });
    spawnSync('git', ['-C', dir, 'init', '-q']);
    writeFileSync(join(dir, 'notes.md'), 'mine\n');
    expect(ensureKnowledgeRepo(dir).created).toEqual(['README.md', 'pro/LEAD.md', 'perso/LEAD.md', 'HEAD']);
    expect(git(dir, 'ls-files')).toContain('notes.md');
    rmSync(join(dir, 'pro'), { recursive: true });
    expect(ensureKnowledgeRepo(dir)).toEqual({ created: ['pro/LEAD.md'], error: null }); // the file is back, uncommitted
    expect(git(dir, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('the main agent works at the knowledge root; a workdir under knowledge/ resolves there', () => {
    const defs = readAgentDefinitions(SYSTEM_DIR).agents;
    const dirs = { knowledgeDir: '/srv/sbrain/home/knowledge', dataDir: '/srv/sbrain/home/data' };
    const workdir = (id: string): string => agentWorkdir(id, defs.find((d) => d.def.id === id)?.def.workdir, dirs);
    expect(workdir('main')).toBe('/srv/sbrain/home/knowledge');
    expect(agentWorkdir('x', 'knowledge/pro', dirs)).toBe('/srv/sbrain/home/knowledge/pro');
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
