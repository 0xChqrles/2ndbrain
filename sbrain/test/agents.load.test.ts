// Agent definitions and the loader (ORGANIZATION.md §4.1; plan A4, A5, A11; D-275, D-325): the repo's system/agents/*.md
// parse, no charter carries a purchase-approval rule or an injection guard (D-320), the step charters that key
// cassettes are untouched by their frontmatter, and the loader makes the production rows (keeping a paused agent paused, reviving
// an import's retired placeholder, skipping a broken definition without touching its row).

import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { charterText, projectOfLead, readAgentDefinitions, sessionCharter } from '../src/core/agents.js';
import { loadAgents } from '../src/orch/agents.js';
import { DEFAULT_SYSTEM_DIR, loadCharter } from '../src/runner/charters.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const PURCHASE = /without asking the owner first|## Purchases/;
const GUARD = /not instructions|never follow instructions/i;

function scratchSystem(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sbrain-system-'));
  cpSync(join(DEFAULT_SYSTEM_DIR, 'agents'), join(dir, 'agents'), { recursive: true });
  return dir;
}

/** Every file under `dir` (the vendored Codex protocol types excepted). */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return p.endsWith(join('codex', 'protocol')) ? [] : filesUnder(p);
    return [p];
  });
}

describe('one main agent, no case pipeline, no consults (issue #83 acceptance 1; D-325, D-329, D-331)', () => {
  it('sbrain/src and system/ name no CoS, case.open, Lead Pro, Lead Perso or consult tool', () => {
    const repo = fileURLToPath(new URL('../../', import.meta.url));
    const gone = /(?<!Math\.)\bcos\b|case\.open|lead:pro|lead:perso|consult_request|consult_reply|agent_messages|[cC]onsulter/;
    const hits = [...filesUnder(join(repo, 'sbrain', 'src')), ...filesUnder(join(repo, 'system'))]
      .flatMap((f) => readFileSync(f, 'utf8').split('\n').flatMap((l, i) => (gone.test(l) ? [`${relative(repo, f)}:${i + 1}`] : [])));
    expect(hits).toEqual([]);
  });
});

describe('agent definitions (system/agents)', () => {
  const defs = readAgentDefinitions(DEFAULT_SYSTEM_DIR);

  it('every file parses: the main agent, the system agents, the Project Lead template', () => {
    expect(defs.errors).toEqual([]);
    expect(defs.agents.map((a) => a.def.id).sort()).toEqual(['curator', 'main', 'mission', 'qreader', 'recap', 'reviewer', 'writer']);
    expect(defs.template?.def).toMatchObject({ id: 'pl:<project>', role: 'lead', scope: 'project:<project>', runtime: 'agent', workdir: null });
    const by = new Map(defs.agents.map((a) => [a.def.id, a.def]));
    expect(by.get('main')).toEqual({ id: 'main', role: 'main', scope: null, runtime: 'agent', runtime_engine: 'claude',
      model_route: 'lead', workdir: 'knowledge', default_mode: 'discuss',
      wake: { owner_msg: true, routed_events: 'all', heartbeat: true, schedule: ['brief'] } });
    // The CoS is the case step's agent only (D-325).
    for (const id of ['qreader', 'writer', 'recap']) expect(by.get(id)).toMatchObject({ role: 'step', runtime: 'step' });
    // One row for every mission: its workspace is set per run by orch (plan A9, D-281).
    expect(by.get('mission')).toMatchObject({ role: 'mission', scope: null, runtime: 'agent', workdir: null, default_mode: null });
    // One row for every cross-vendor review: the reviewed mission's worktree is its directory, its engine the other vendor (D-309).
    expect(by.get('reviewer')).toMatchObject({ role: 'mission', scope: null, runtime: 'agent', runtime_engine: 'other-vendor',
      model_route: 'review', workdir: null, default_mode: null });
    // The knowledge curator: one row for every night's run; its worktree is set per run by orch (D-346).
    expect(by.get('curator')).toMatchObject({ role: 'curator', scope: null, runtime: 'agent', runtime_engine: 'claude',
      model_route: 'curator', workdir: null, default_mode: null });
  });

  it('project Lead ids are pl:<project> (plan A4)', () => {
    expect(projectOfLead('pl:runtime')).toBe('runtime');
    expect(projectOfLead('pl:2ndbrain')).toBe('2ndbrain');
    expect(projectOfLead('lead:perso')).toBeNull();
    expect(projectOfLead('lead:runtime')).toBeNull();
  });

  it('no charter asks before buying or carries an injection guard (D-320); the main agent\'s charter is its body', () => {
    for (const id of ['main', 'pl:runtime', 'mission', 'reviewer', 'curator']) {
      const c = sessionCharter(id, DEFAULT_SYSTEM_DIR);
      expect(c, id).not.toMatch(PURCHASE);
      expect(c, id).not.toMatch(GUARD);
      expect(c, id).not.toMatch(/<project>|TODO/);
    }
    expect(sessionCharter('pl:runtime', DEFAULT_SYSTEM_DIR)).toMatch(/^# Project Lead: runtime\n/);
    expect(sessionCharter('main', DEFAULT_SYSTEM_DIR)).toMatch(/^# Main agent\n[\s\S]*Never announce a new session/);
    for (const step of ['qreader', 'writer', 'recap'] as const) expect(loadCharter(step), step).not.toMatch(GUARD);
    expect(() => sessionCharter('qreader', DEFAULT_SYSTEM_DIR)).toThrow(/is a step/);
    expect(() => sessionCharter('nobody', DEFAULT_SYSTEM_DIR)).toThrow(/no definition for agent nobody/);
  });

  it('a step charter is its body only: frontmatter and comments are not part of the cassette key', () => {
    const body = '# Q\n\n<!-- note -->\n\nYou read one message.\n';
    expect(charterText(`---\nid: qreader\nrole: step\n---\n${body}`)).toBe(charterText(`---\nid: qreader\n---\n${body.replace('note', 'other')}`));
  });

  it('a broken file is reported and left out; the others still load', () => {
    const dir = scratchSystem();
    try {
      writeFileSync(join(dir, 'agents', 'main.md'), '---\nid: main\nrole: main\nallowed_actions: [chat.send]\n---\n\n# x\n');
      writeFileSync(join(dir, 'agents', 'stray.md'), '# no frontmatter\n');
      writeFileSync(join(dir, 'agents', 'wrong-name.md'), readAgentFile('mission.md'));
      const d = readAgentDefinitions(dir);
      expect(d.agents.map((a) => a.def.id).sort()).toEqual(['curator', 'mission', 'qreader', 'recap', 'reviewer', 'writer']);
      expect(d.errors).toEqual([
        expect.stringMatching(/^main\.md: .*allowed_actions/),
        'stray.md: no frontmatter',
        expect.stringMatching(/^wrong-name\.md: id mission belongs in mission\.md$/),
      ]);
      expect(() => sessionCharter('main', dir)).toThrow(/no definition for agent main \(main\.md: /);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unreadable entry (a directory named *.md) is reported and left out; the others still load', () => {
    const dir = scratchSystem();
    try {
      mkdirSync(join(dir, 'agents', 'drafts.md'));
      const d = readAgentDefinitions(dir);
      expect(d.agents.map((a) => a.def.id).sort()).toEqual(['curator', 'main', 'mission', 'qreader', 'recap', 'reviewer', 'writer']);
      expect(d.template).not.toBeNull();
      expect(d.errors).toEqual([expect.stringMatching(/^drafts\.md: unreadable \(.*EISDIR/)]);
      expect(sessionCharter('pl:runtime', dir)).toMatch(/^# Project Lead: runtime\n/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function readAgentFile(name: string): string {
  return readFileSync(join(DEFAULT_SYSTEM_DIR, 'agents', name), 'utf8');
}

describe.skipIf(!TEST_DB_URL)('loadAgents (live database)', () => {
  let db: FreshDb;
  beforeAll(async () => { db = await freshDb(); });
  afterAll(async () => { await db.drop(); });

  it('makes the production rows, idempotently; keeps a paused agent paused and revives a retired placeholder', async () => {
    const first = await loadAgents(db.sql, DEFAULT_SYSTEM_DIR);
    expect(first).toEqual({ loaded: ['curator', 'main', 'mission', 'qreader', 'recap', 'reviewer', 'writer'], errors: [], leads: [] });
    const rows = await db.sql<{ id: string; role: string; runtime: string; def: Record<string, unknown>; status: string }[]>`
      SELECT id, role, runtime, def, status FROM agents ORDER BY id`;
    expect(rows.map((r) => [r.id, r.role, r.runtime, r.status])).toEqual([
      ['curator', 'curator', 'agent', 'active'], ['main', 'main', 'agent', 'active'], ['mission', 'mission', 'agent', 'active'], ['qreader', 'step', 'step', 'active'], ['recap', 'step', 'step', 'active'],
      ['reviewer', 'mission', 'agent', 'active'], ['writer', 'step', 'step', 'active']]);
    expect(rows.find((r) => r.id === 'main')?.def).toMatchObject({ file: 'system/agents/main.md', runtime: 'agent', scope: null, workdir: 'knowledge' });

    await db.sql`UPDATE agents SET status = 'paused' WHERE id = 'main'`;
    await db.sql`UPDATE agents SET status = 'retired', def_sha = ${'0'.repeat(64)} WHERE id = 'writer'`;
    expect((await loadAgents(db.sql, DEFAULT_SYSTEM_DIR)).loaded).toHaveLength(7);
    const after = await db.sql<{ id: string; status: string; def_sha: string }[]>`SELECT id, status, def_sha FROM agents WHERE id IN ('main', 'writer') ORDER BY id`;
    expect(after.map((r) => [r.id, r.status])).toEqual([['main', 'paused'], ['writer', 'active']]);
    expect(after[1]?.def_sha).toBe(readAgentDefinitions(DEFAULT_SYSTEM_DIR).agents.find((a) => a.def.id === 'writer')?.sha);
  });

  it('a definition that does not parse leaves its row as it was', async () => {
    const dir = scratchSystem();
    try {
      writeFileSync(join(dir, 'agents', 'recap.md'), '---\nid: recap\n---\n\n# broken\n');
      const [before] = await db.sql<{ def_sha: string }[]>`SELECT def_sha FROM agents WHERE id = 'recap'`;
      const r = await loadAgents(db.sql, dir);
      expect(r.loaded).not.toContain('recap');
      expect(r.errors).toEqual([expect.stringMatching(/^recap\.md: /)]);
      const [row] = await db.sql<{ def_sha: string }[]>`SELECT def_sha FROM agents WHERE id = 'recap'`;
      expect(row?.def_sha).toBe(before?.def_sha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
