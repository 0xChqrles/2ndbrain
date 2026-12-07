// The knowledge repository (plan A6; D-279): `sbrain serve` creates `<instance>/knowledge` as a git repository with
// `pro/` and `perso/`, where Lead Pro and Lead Perso work (agentWorkdir resolves their definitions' workdir there).

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { agentWorkdir, readAgentDefinitions } from '../src/core/agents.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';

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
