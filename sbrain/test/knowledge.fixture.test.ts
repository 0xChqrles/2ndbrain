// Smoke test of the synthetic knowledge fixture (issue #103, test/support/knowledge-fixture.ts): each variant builds,
// the search index follows the repository's HEAD, and memory_search (the agents' own path) finds what the variant is
// about, with no scope (the owner) and with the main agent's synthetic session scope. Runs only with
// SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { memorySearch, sessionScope } from '../src/gate/memory.js';
import { pairPath } from '../src/orch/relationships.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { buildKnowledgeFixture, type KnowledgeFixture } from './support/knowledge-fixture.js';

const MAIN = sessionScope({ agentId: 'main', domain: 'synthetic' });

describe.skipIf(!TEST_DB_URL)('the synthetic knowledge fixture', () => {
  let db: FreshDb | null = null;
  let fx: KnowledgeFixture | null = null;
  afterEach(async () => {
    fx?.cleanup();
    await db?.drop();
    fx = null;
    db = null;
  });
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  async function indexedPaths(): Promise<string[]> {
    const rows = await db!.sql<{ path: string }[]>`SELECT DISTINCT path FROM knowledge_files ORDER BY path`;
    return rows.map((r) => r.path);
  }
  async function indexHead(): Promise<string | undefined> {
    return (await db!.sql<{ head: string }[]>`SELECT head FROM knowledge_index`)[0]?.head;
  }

  it('release: the issue example, indexed and found by memory_search', async () => {
    db = await freshDb();
    const f = await buildKnowledgeFixture(db.sql, { variant: 'release' });
    fx = f;
    expect(await indexHead()).toBe(f.head);
    expect(f.head).toBe(f.commits.owner);
    const paths = await indexedPaths();
    for (const p of [f.projectPath, f.notePath, f.topicPath, f.archivePath, f.journalPath, f.pairPath, ...Object.values(f.profiles)]) {
      expect(paths).toContain(p);
    }
    expect(f.pairPath).toBe(pairPath([f.profiles.linked, f.profiles.samA]));
    // History: the project file changed in two dated sbrain commits; the owner's commit is by another author.
    const log = git(f.dir, 'log', '--format=%H %ae %cI', '--', f.projectPath).split('\n');
    expect(log.map((l) => l.split(' ')[0])).toEqual([f.commits.second, f.commits.first, f.commits.boot]);
    expect(git(f.dir, 'log', '-1', '--format=%ae', f.commits.owner)).toBe('owner@example.test');
    expect(git(f.dir, 'show', `${f.commits.first}:${f.projectPath}`)).not.toContain('July');
    // Erased in place, forgotten by forget (id only in the audit trace), unavailable: never searchable.
    const [er] = await db.sql<{ text: string | null; erased: boolean }[]>`
      SELECT text, erased_at IS NOT NULL AS erased FROM events WHERE id = ${f.events.erased}`;
    expect(er).toEqual({ text: null, erased: true });
    expect(await db.sql`SELECT 1 FROM events WHERE id = ANY(${[f.events.forgotten, f.unavailableId]}::uuid[])`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM audit_log WHERE event = 'memory.forget' AND payload->>'target' = ${f.events.forgotten}`)
      .toHaveLength(1);
    const samA = (await db.sql<{ text: string }[]>`
      SELECT string_agg(text, E'\n' ORDER BY section) AS text FROM knowledge_files WHERE path = ${f.profiles.samA}`)[0]?.text ?? '';
    for (const id of [f.events.erased, f.events.forgotten, f.unavailableId]) expect(samA).toContain(id);
    expect(samA).toContain(f.compact.line);
    // Claims: a current one; a superseded lineage and its owner correction.
    const claims = await db.sql<{ id: string; status: string; current: boolean; lineage_id: string }[]>`
      SELECT id::text, status, upper_inf(recorded) AS current, lineage_id::text FROM claims ORDER BY id`;
    const byId = new Map(claims.map((c) => [c.id, c]));
    expect(byId.get(f.claims.active)).toMatchObject({ status: 'inferred', current: true });
    expect(byId.get(f.claims.superseded)).toMatchObject({ status: 'superseded', current: false });
    expect(byId.get(f.claims.current)).toMatchObject({ status: 'confirmed', current: true,
      lineage_id: byId.get(f.claims.superseded)?.lineage_id });
    // The recorded turn: its manifest's recalled ids, the frozen pack.
    const [run] = await db.sql<{ recalled: string[] }[]>`SELECT context_manifest->'recalled' AS recalled FROM runs WHERE id = ${f.thread.runId}`;
    expect(run?.recalled).toEqual(f.thread.recalledIds);
    expect(f.thread.recalledIds.length).toBeGreaterThan(0);
    expect(f.thread.packItems).toContain('MEMORY.md');
    // The candidate: a commit on top of the live HEAD, not published.
    expect(git(f.dir, 'rev-parse', `${f.candidate.head}^`)).toBe(f.head);
    expect(git(f.dir, 'rev-parse', 'HEAD')).toBe(f.head);
    // memory_search, the agents' own path, finds the release entries both ways.
    for (const scope of [null, MAIN]) {
      const ids = (await memorySearch(db.sql, scope, 'juin June', 50)).map((h) => h.id);
      expect(ids).toContain(`${f.projectPath}#2`);
      expect(ids).toContain(f.events.proposedJune);
      expect(ids).toContain(f.events.agreedJuly);
      expect(ids.some((id) => id.startsWith(f.archivePath))).toBe(true);
      expect(ids).toContain(f.claims.current);
      expect(ids).not.toContain(f.claims.superseded);
      expect(ids).not.toContain(f.events.erased);
    }
  }, 60_000);

  it('empty: the boot layout only', async () => {
    db = await freshDb();
    fx = await buildKnowledgeFixture(db.sql, { variant: 'empty' });
    expect(await indexHead()).toBe(fx.head);
    expect(await indexedPaths()).toEqual(expect.arrayContaining(['MEMORY.md', 'SOUL.md', 'USER.md', 'STYLE.md']));
    expect((await indexedPaths()).some((p) => p.startsWith('people/') || p.startsWith('projects/'))).toBe(false);
    for (const t of ['events', 'claims', 'threads', 'messages', 'runs', 'entities']) {
      expect(await db.sql`SELECT 1 FROM ${db.sql(t)} LIMIT 1`).toHaveLength(0);
    }
  }, 60_000);

  it('project-only: projects/<slug>/ files and one source', async () => {
    db = await freshDb();
    const f = await buildKnowledgeFixture(db.sql, { variant: 'project-only' });
    fx = f;
    expect((await indexedPaths()).sort()).toEqual([f.notePath, f.projectPath].sort());
    const scopes = await db.sql<{ scope: string }[]>`SELECT DISTINCT scope FROM knowledge_files`;
    expect(scopes.map((s) => s.scope)).toEqual(['project:harbor']);
    const ids = (await memorySearch(db.sql, null, 'chunks import', 20)).map((h) => h.id);
    expect(ids).toEqual(expect.arrayContaining([...f.events, `${f.projectPath}#2`]));
  }, 60_000);

  it('multilingual: accents, Japanese and Greek stored and found as written', async () => {
    db = await freshDb();
    const f = await buildKnowledgeFixture(db.sql, { variant: 'multilingual' });
    fx = f;
    expect(await indexedPaths()).toEqual(expect.arrayContaining([f.topicPath, ...Object.values(f.profiles)]));
    const topic = (await db.sql<{ text: string }[]>`
      SELECT string_agg(text, E'\n' ORDER BY section) AS text FROM knowledge_files WHERE path = ${f.topicPath}`)[0]?.text ?? '';
    expect(topic).toContain(f.quotes.japanese);
    expect(topic).toContain(f.quotes.greek);
    for (const scope of [null, MAIN]) {
      const ids = (await memorySearch(db.sql, scope, 'juin June', 50)).map((h) => h.id);
      expect(ids).toEqual(expect.arrayContaining([f.events.juin, f.events.japanese, f.claim]));
      expect(ids.some((id) => id.startsWith(f.topicPath))).toBe(true);
    }
    // Unaccented search finds the accented spelling.
    expect((await memorySearch(db.sql, null, 'Zoe', 20)).map((h) => h.id)).toContain(`${f.profiles.zoe}#0`);
  }, 60_000);
});
