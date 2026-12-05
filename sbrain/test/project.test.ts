// Lead on a real repo (issue #32; D-79, D-106, D-273): `sbrain project add|sync`, the bare base clone (origin's branches
// under refs/remotes/origin), and the consulter fetching a real base before the Lead's worktree run (synthetic bases
// never fetched; a failed fetch falls back to the base as is).
// No network: the "remote" is a local repository passed as --url. The DB parts run only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LEAD_TEMPLATE_FILE, runProject } from '../src/cli/project.js';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { REPO_ROOT } from '../src/core/config.js';
import { canonicalJson, sha256 } from '../src/core/hash.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { createMcpServer } from '../src/gate/mcp.js';
import { buildSyntheticRepo, cloneMirror, ensureWorktree, fetchMirror, githubUrl, mirrorDir, mirrorOrigin } from '../src/harness/repo.js';
import { leadDefinition } from '../src/orch/projects.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { createLeadConsulter } from '../src/serve/consulter.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const scratch = mkdtempSync(join(tmpdir(), 'sbrain-project-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const SYSTEM_DIR = join(REPO_ROOT, 'system');

/** A local "upstream" repository standing in for github.com/0xChqrles/2ndbrain. */
function upstream(name: string): { dir: string; commit: (file: string, text: string) => string } {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    '-c', 'commit.gpgsign=false', ...a]).toString().trim();
  git('init', '-q', '-b', 'main');
  const commit = (file: string, text: string): string => {
    writeFileSync(join(dir, file), text);
    git('add', '-A');
    git('commit', '-q', '-m', `add ${file}`);
    return git('rev-parse', 'HEAD');
  };
  commit('README.md', '# 2ndbrain (stand-in)\n');
  return { dir, commit };
}

const gitIn = (dir: string, ...a: string[]): string => execFileSync('git', ['-C', dir, ...a]).toString().trim();

describe('mirrors (no database)', () => {
  it('githubUrl, cloneMirror (bare, idempotent), refuses to clobber a synthetic mirror', async () => {
    expect(githubUrl('0xChqrles/2ndbrain')).toBe('https://github.com/0xChqrles/2ndbrain.git');
    expect(() => githubUrl('../x')).toThrow(/invalid repo/);
    const up = upstream('up-mirror');
    const dir = mirrorDir(join(scratch, 'mirrors-a'), '0xChqrles/2ndbrain');
    const first = await cloneMirror(up.dir, dir);
    expect(first.status).toBe('cloned');
    expect(gitIn(dir, 'rev-parse', '--is-bare-repository')).toBe('true');
    expect(gitIn(dir, 'config', '--get-all', 'remote.origin.fetch')).toBe('+refs/heads/*:refs/remotes/origin/*');
    expect(first.head).toBe(gitIn(up.dir, 'rev-parse', 'HEAD'));
    expect(await mirrorOrigin(dir)).toBe(up.dir);
    const head2 = up.commit('NEW.md', 'new\n');
    expect(await cloneMirror(up.dir, dir)).toEqual({ status: 'fetched', head: head2 });
    await expect(cloneMirror(join(scratch, 'elsewhere'), dir)).rejects.toThrow(/another origin/);
    await expect(cloneMirror('--upload-pack=x', join(scratch, 'm-x'))).rejects.toThrow(/invalid url/);
    const synth = mirrorDir(join(scratch, 'mirrors-a'), 'test-org/runtime-synth');
    await buildSyntheticRepo(join(REPO_ROOT, 'fixtures', 'synthetic', 'repos', 'runtime-synth'), synth);
    await expect(cloneMirror(up.dir, synth)).rejects.toThrow(/not a mirror/);
    await expect(cloneMirror(join(scratch, 'no-such-repo'), join(scratch, 'mirrors-a', 'x', 'y'))).rejects.toThrow();
    expect(existsSync(join(scratch, 'mirrors-a', 'x', 'y'))).toBe(false); // a failed clone leaves nothing
  });

  it('fetchMirror: fetched for a real mirror, skipped for a synthetic one, failed (no throw) when the origin is gone', async () => {
    const up = upstream('up-fetch');
    const dir = mirrorDir(join(scratch, 'mirrors-b'), 'o/r');
    await cloneMirror(up.dir, dir);
    const head = up.commit('LATER.md', 'later\n');
    expect(await fetchMirror(dir)).toEqual({ status: 'fetched' });
    expect(gitIn(dir, 'rev-parse', 'refs/remotes/origin/main')).toBe(head);
    const synth = join(scratch, 'synth-b');
    await buildSyntheticRepo(join(REPO_ROOT, 'fixtures', 'synthetic', 'repos', 'runtime-synth'), synth);
    expect(await fetchMirror(synth)).toEqual({ status: 'skipped' });
    rmSync(up.dir, { recursive: true, force: true });
    const failed = await fetchMirror(dir, { timeoutMs: 10_000 });
    expect(failed.status).toBe('failed');
    expect(failed.reason).toMatch(/^exit /);
    const wt = await ensureWorktree({ base: dir, dir: join(scratch, 'wt-b'), branch: 'lead/r' }); // the base as it is still works
    expect(existsSync(join(wt.dir, 'LATER.md'))).toBe(true);
  });

  it('a directory nested in another checkout is not mistaken for a mirror', async () => {
    const outer = upstream('outer-checkout');
    const nested = join(outer.dir, 'mirrors', 'o', 'r');
    mkdirSync(nested, { recursive: true });
    gitIn(outer.dir, 'remote', 'add', 'origin', 'https://example.invalid/outer.git');
    expect(await mirrorOrigin(nested)).toBeNull();
    expect(await fetchMirror(nested)).toEqual({ status: 'skipped' });
  });
});

describe.skipIf(!TEST_DB_URL)('sbrain project (live database)', () => {
  let db: FreshDb;
  const mirrors = join(scratch, 'mirrors-db');
  const lines: string[] = [];
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), mirrorsDir: mirrors, systemDir: SYSTEM_DIR };
  let up: ReturnType<typeof upstream>;

  beforeAll(async () => {
    db = await freshDb();
    up = upstream('up-2ndbrain');
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('project add 2ndbrain --repo 0xChqrles/2ndbrain: the mirror, the project entity and the Lead, idempotently', async () => {
    const argv = ['add', '2ndbrain', '--repo', '0xChqrles/2ndbrain', '--url', up.dir];
    expect(await runProject(argv, db.sql, io)).toBe(0);
    const dir = mirrorDir(mirrors, '0xChqrles/2ndbrain');
    expect(gitIn(dir, 'rev-parse', '--is-bare-repository')).toBe('true');
    expect(gitIn(dir, 'rev-parse', 'refs/remotes/origin/main')).toBe(gitIn(up.dir, 'rev-parse', 'HEAD'));
    const [p] = await db.sql<{ id: string; kind: string; name: string; attrs: Record<string, unknown> }[]>`
      SELECT e.id, e.kind, e.name, e.attrs FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
      WHERE a.alias_kind = 'project' AND a.value = '2ndbrain'`;
    expect(p).toMatchObject({ kind: 'project', name: '2ndbrain', attrs: { handle: '2ndbrain', lead: 'pl:2ndbrain', repo: '0xChqrles/2ndbrain',
      default_branch: 'main', domain: 'personal', url: up.dir, description: '', stakeholders: [] } });
    const template = readFileSync(join(REPO_ROOT, LEAD_TEMPLATE_FILE), 'utf8');
    const def = leadDefinition({ name: '2ndbrain', domain: 'personal', template: { file: LEAD_TEMPLATE_FILE, sha: sha256(template).toString('hex') } });
    const [agent] = await db.sql<{ role: string; runtime: string; def: unknown; def_sha: string; status: string }[]>`
      SELECT role, runtime, def, def_sha, status FROM agents WHERE id = 'pl:2ndbrain'`;
    expect(agent).toEqual({ role: 'lead', runtime: 'agent', def, def_sha: sha256(canonicalJson(def)).toString('hex'), status: 'active' });
    expect(def).toMatchObject({ file: 'system/agents/pl-template.md', project: '2ndbrain', domain: 'personal' });
    expect(lines.at(-1)).toMatch(/^project 2ndbrain created .*; lead pl:2ndbrain; mirror cloned at /);

    // The owner describes the project; a re-run updates the repo fields and keeps that.
    await db.sql`UPDATE entities SET attrs = attrs || '{"description": "The owner''s agent OS"}' WHERE id = ${p?.id ?? null}`;
    const head = up.commit('CHANGELOG.md', 'x\n');
    expect(await runProject(argv, db.sql, io)).toBe(0);
    expect(lines.at(-1)).toMatch(/^project 2ndbrain updated .*; mirror fetched/);
    expect(gitIn(dir, 'rev-parse', 'refs/remotes/origin/main')).toBe(head);
    const rows = await db.sql<{ id: string; description: string }[]>`
      SELECT id, attrs->>'description' AS description FROM entities WHERE kind = 'project' AND name = '2ndbrain'`;
    expect(rows).toEqual([{ id: p?.id, description: "The owner's agent OS" }]);
    const [n] = await db.sql<{ aliases: number; agents: number }[]>`
      SELECT (SELECT count(*)::int FROM entity_aliases WHERE alias_kind = 'project' AND value = '2ndbrain') AS aliases,
             (SELECT count(*)::int FROM agents WHERE id = 'pl:2ndbrain') AS agents`;
    expect(n).toEqual({ aliases: 1, agents: 1 });
  });

  it('refuses bad input without touching anything', async () => {
    for (const argv of [['add', 'Bad Name', '--repo', 'a/b'], ['add', 'x'], ['add', 'x', '--repo', 'a/b', '--domain', 'synthetic'],
      ['add', 'x', '--repo', '../etc'], ['frobnicate']]) {
      expect(await runProject(argv, db.sql, io), argv.join(' ')).toBe(64);
    }
    expect(await runProject(['add', 'gone', '--repo', 'o/gone', '--url', join(scratch, 'no-such-repo')], db.sql, io)).toBe(1);
    const [n] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM agents WHERE id IN ('pl:x', 'pl:gone')`;
    expect(n?.n).toBe(0);
  });

  it('project sync fetches real mirrors and skips the synthetic world\'s', async () => {
    const world = await loadWorld(DEFAULT_WORLD_DIR);
    await seedWorld(db.sql, world);
    await buildSyntheticRepo(join(REPO_ROOT, 'fixtures', 'synthetic', 'repos', 'runtime-synth'), mirrorDir(mirrors, 'test-org/runtime-synth'));
    const head = up.commit('SYNC.md', 'sync\n');
    lines.length = 0;
    expect(await runProject(['sync'], db.sql, io)).toBe(0);
    expect(lines).toEqual(['2ndbrain: fetched', 'runtime: skipped']);
    expect(gitIn(mirrorDir(mirrors, '0xChqrles/2ndbrain'), 'rev-parse', 'refs/remotes/origin/main')).toBe(head);
    lines.length = 0;
    expect(await runProject(['sync', '2ndbrain'], db.sql, io)).toBe(0);
    expect(lines).toEqual(['2ndbrain: fetched']);
    expect(await runProject(['sync', 'nope'], db.sql, io)).toBe(1);
  });

  it('the consulter fetches the real base and runs the Lead in its worktree, fast-forwarded', async () => {
    const deps: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
    const server: Server = createMcpServer({ sql: db.sql, gate: deps });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    try {
      const head = up.commit('ONLY-UPSTREAM.md', 'pushed after the last sync\n');
      const seen: { files: boolean; commit: string; cwd: string }[] = [];
      const leadErrors: string[] = [];
      const consulter = createLeadConsulter({ sql: db.sql, gate: deps, now: () => new Date(), mcpUrl, mirrorsDir: mirrors,
        worktreesDir: join(scratch, 'worktrees'), knowledgeDir: join(scratch, 'knowledge'), dataDir: join(scratch, 'data'),
        onLeadResult: (_c, r) => leadErrors.push(r.error ?? ''),
        engine: { kind: 'fixture', reply: ({ cwd }: { cwd: string }) => {
          seen.push({ files: existsSync(join(cwd, 'ONLY-UPSTREAM.md')), commit: gitIn(cwd, 'rev-parse', 'HEAD'), cwd });
          return { answer: 'It is there.', verdict: 'feasible', confidence: 0.9, est_effort: 'hours', risks: [], citations: [{ kind: 'doc', id: 'README.md' }] };
        } } });
      const [proj] = await db.sql<{ id: string }[]>`SELECT entity_id AS id FROM entity_aliases WHERE alias_kind = 'project' AND value = '2ndbrain'`;
      const [c] = await db.sql<{ id: string; tree_id: string }[]>`
        INSERT INTO cases (domain, project_id, thread_key, ask_hash) VALUES ('personal', ${proj?.id ?? null}, 'sim:test:1', ${sha256('ask')})
        RETURNING id, tree_id`;
      const cos = await openSession(db.sql, deps, { agentId: 'cos', domain: 'personal', originChannel: 'event', treeId: c?.tree_id ?? '',
        caseId: c?.id ?? null, ttlSeconds: 600, budgetTokens: 1_000_000 });
      const out = await consulter.consult({ caseId: c?.id ?? '', treeId: c?.tree_id ?? '', domain: 'personal', leadAgent: 'pl:2ndbrain',
        projectId: proj?.id ?? '', fromSessionId: cos.id, deadline: new Date(Date.now() + 60_000), signal: new AbortController().signal,
        request: { v: 1, question: 'Is the new file there?', why: 'test', want: 'feasibility', mode: 'quick', context_refs: [] } });
      expect(out).toEqual({ status: 'answered', reply: expect.objectContaining({ verdict: 'feasible' }), messageId: expect.any(String) });
      expect(seen).toEqual([{ files: true, commit: head, cwd: join(scratch, 'worktrees', 'lead', '2ndbrain') }]);
      expect(leadErrors).toEqual(['']);
      expect(gitIn(mirrorDir(mirrors, '0xChqrles/2ndbrain'), 'rev-parse', 'refs/remotes/origin/main')).toBe(head);
      expect(gitIn(join(scratch, 'worktrees', 'lead', '2ndbrain'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('lead/2ndbrain');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
