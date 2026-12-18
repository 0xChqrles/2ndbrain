// The project context (D-437; orch/context.ts, `sbrain context`): on the synthetic evaluation (test/support/context-eval.ts)
// every one of the 15 questions has its facts in the context and nothing of the other project leaks; the same state
// gives the same bytes, later the same day too; knowledge/ and the repository are read from git objects, never a
// working tree; a forgotten message leaves the next build; a large repository gives its root docs, its directories and
// its Markdown paths instead of every file; a project known only from knowledge/ works; the CLI writes a file, prints
// JSON, refuses under a halt and names an unknown project. Synthetic data only. Runs only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runContext, type ContextIo } from '../src/cli/context.js';
import { m0Registry } from '../src/gate/actions.js';
import { forget } from '../src/gate/forget.js';
import { buildProjectContext, TREE_FILES, UnknownProject, WHOLE_DOCS_BYTES, type ContextDeps, shown } from '../src/orch/context.js';
import { reindex } from '../src/orch/knowledge.js';
import { commit, NOW, put, renderScore, scoreContext, seedContextEval, ZONE, type Seeded } from './support/context-eval.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

describe.skipIf(!TEST_DB_URL)('the project context (live database)', () => {
  let db: FreshDb;
  let s: Seeded;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-context-test-')));
  const deps = (now = NOW): ContextDeps => ({ sql: db.sql, knowledgeDir: s.knowledgeDir, mirrorsDir: s.mirrorsDir, now, timeZone: ZONE });

  beforeAll(async () => {
    db = await freshDb();
    s = await seedContextEval(db.sql, root);
  });
  afterAll(async () => {
    rmSync(root, { recursive: true, force: true });
    await db.drop();
  });

  it('holds the facts of all 15 questions, and nothing of the other project', async () => {
    const c = await buildProjectContext(deps(), 'kestrel');
    const score = scoreContext(c.text);
    expect(score.found, renderScore(score)).toBe(15);
    expect(score.leaked).toEqual([]);
    // Its parts, in order.
    const order = ['<file path="USER.md">', '<priorities path="MEMORY.md">', '<file path="projects/kestrel/PROJECT.md">',
      '<file path="projects/kestrel/customers.md">', '<tree>', '<repo name="example-org/kestrel"', '<doc repo="example-org/kestrel" path="README.md">',
      '<repo_tree', '<repo_commits', '<person path="people/marta-ilves.md">', '<standing_state>', '<decisions>', '<messages project="kestrel">',
      '<situation', '<note path="projects/kestrel/notes/2026-12-17/mission-dupes.md">', `<thread id="${s.ids['leadThread']}"`]
      .map((x) => { const i = c.text.indexOf(x); expect(i, x).toBeGreaterThanOrEqual(0); return i; });
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // USER.md's essentials only; MEMORY.md's Now only; a person's essentials; nobody unrelated.
    expect(c.text).not.toContain('Long past.');
    expect(c.text).not.toContain('The old dashboard');
    expect(c.text).not.toContain('Joined in 2025');
    expect(c.text).not.toContain('omar-haddad');
    expect(c.text).not.toContain('Warm, brief, exact.'); // SOUL.md is the main agent's voice, not a session's
    expect(c.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(c.repoHead).toMatch(/^[0-9a-f]{40}$/);
    expect(c.items).toContain('repo:example-org/kestrel:docs/deploy.md');
    expect(c.items).toContain(s.ids['stagingFixed']);
  });

  it('gives the same bytes for the same state, later the same day too', async () => {
    const a = await buildProjectContext(deps(), 'kestrel');
    const b = await buildProjectContext(deps(new Date(NOW.getTime() + 3 * 3_600_000)), 'kestrel');
    expect(b.text).toBe(a.text);
    expect(b.hash).toBe(a.hash);
  });

  it('reads knowledge/ and the repository from git objects: what is not committed is not in it', async () => {
    put(s.knowledgeDir, 'projects/kestrel/customers.md', '# Customers\n\nHALF WRITTEN by a session\n');
    const repo = join(s.mirrorsDir, 'example-org', 'kestrel');
    put(repo, 'README.md', '# Kestrel\n\nUNCOMMITTED README\n');
    const c = await buildProjectContext(deps(), 'kestrel');
    expect(c.text).not.toContain('HALF WRITTEN');
    expect(c.text).not.toContain('UNCOMMITTED README');
    expect(c.text).toContain('renews in March');
    execFileSync('git', ['-C', s.knowledgeDir, 'checkout', '-q', '--', '.']);
    execFileSync('git', ['-C', repo, 'checkout', '-q', '--', '.']);
  });

  it('a forgotten message leaves the next build', async () => {
    const before = await buildProjectContext(deps(), 'kestrel');
    expect(before.text).toContain('4,000 readings per second');
    const r = await forget(db.sql, { registry: m0Registry(), timeZone: ZONE }, { kind: 'event', target: s.ids['loadtest']!, channel: 'cli' });
    expect(r.ok).toBe(true);
    const after = await buildProjectContext(deps(), 'kestrel');
    expect(after.text).not.toContain('4,000 readings per second');
    expect(after.items).not.toContain(s.ids['loadtest']);
  });

  it('leaves bulk mail that names the project out, and shows the start of a long message', async () => {
    const add = async (text: string, extra: Record<string, unknown>): Promise<string> => {
      const [r] = await db.sql<{ id: string }[]>`
        INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
        VALUES ('slack-work', 'work', 'in', ${`bulk:${text.length}:${Object.keys(extra).length}`}, 1, '2026-12-17T07:00:00Z',
          ${`bulk:${text.length}`}, ${text}, '\x01', 'external') RETURNING id::text`;
      await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${r!.id}, 'normalize', ${db.sql.json({ kind: 'message',
        conversation: { key: 'c', type: 'channel', title: '#news' }, author: null, mentions_owner: false, badges: [], forwarded: null,
        attachments: [], invalidated: [], ...extra })})`;
      return r!.id;
    };
    const promo = await add('Kestrel sale: 40% off every falconry glove this week only.', { no_triage: 'promotions' });
    const long = await add(`Kestrel release notes.\n\n\n\n   \n${'A changed line of the long log. '.repeat(200)}THE-VERY-END`, {});
    const c = await buildProjectContext(deps(), 'kestrel');
    expect(c.items).not.toContain(promo);
    expect(c.text).not.toContain('falconry glove');
    expect(c.items).toContain(long);
    expect(c.text).toContain('Kestrel release notes.\n  \n  A changed line');
    expect(c.text).not.toContain('THE-VERY-END');
    expect(c.text).toMatch(/\[…\] \(\+\d+ characters\)/);
    expect(shown('short\n\n\n\nnote  \n')).toBe('short\n\nnote');
  });

  it('a large repository: its root docs whole, its directories and Markdown paths, its commits', async () => {
    const repo = join(s.mirrorsDir, 'example-org', 'heron');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    put(repo, 'README.md', '# Heron\n\nHeron renders tide charts.\n');
    put(repo, 'CONTRIBUTING.md', '# Contributing\n\nOpen a pull request against main.\n');
    put(repo, 'docs/spec/big.md', `# Big spec\n\nDEEP SPEC TEXT\n${'x'.repeat(WHOLE_DOCS_BYTES)}\n`);
    for (let i = 0; i < TREE_FILES + 10; i++) put(repo, `src/charts/gen/f${String(i).padStart(4, '0')}.ts`, `export const n = ${i};\n`);
    commit(repo, 'Import heron', '2026-12-05T09:00:00Z');
    await db.sql`INSERT INTO entities (kind, name, status, attrs) VALUES ('project', 'heron', 'active', ${db.sql.json({ repo: 'example-org/heron', domain: 'work' })})`;
    await db.sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) SELECT id, 'project', 'heron' FROM entities WHERE name = 'heron' AND kind = 'project'`;
    const c = await buildProjectContext(deps(), 'heron');
    expect(c.text).toContain('Heron renders tide charts.');
    expect(c.text).toContain('Open a pull request against main.');
    expect(c.text).not.toContain('DEEP SPEC TEXT');
    expect(c.text).toContain('Its root Markdown files follow, whole');
    const tree = /<repo_tree[^>]*directories_to_depth="3">\n([^]*?)\n<\/repo_tree>/.exec(c.text)?.[1] ?? '';
    expect(tree.split('\n')).toEqual(['CONTRIBUTING.md', 'README.md', 'docs/ (1 files)', 'docs/spec/ (1 files)', 'docs/spec/big.md',
      `src/ (${TREE_FILES + 10} files)`, `src/charts/ (${TREE_FILES + 10} files)`, `src/charts/gen/ (${TREE_FILES + 10} files)`]);
    expect(c.text).toContain('Dana Field: Import heron');
    // Known only from the database: no memory files, nothing invented.
    expect(c.text).not.toContain('<file path="projects/heron/PROJECT.md">');
  });

  it('a project known only from knowledge/, and an unknown one', async () => {
    put(s.knowledgeDir, 'projects/plover/PROJECT.md', '# Plover\n\nA side project: a bird-count app.\n');
    commit(s.knowledgeDir, 'plover', '2026-12-17T21:00:00Z');
    await reindex(db.sql, s.knowledgeDir);
    const c = await buildProjectContext(deps(), 'plover');
    expect(c.text).toContain('A side project: a bird-count app.');
    expect(c.repoHead).toBeNull();
    await expect(buildProjectContext(deps(), 'nosuch')).rejects.toBeInstanceOf(UnknownProject);
    await expect(buildProjectContext(deps(), '../etc')).rejects.toBeInstanceOf(UnknownProject);
  });

  it('the CLI: prints it, writes a file, prints JSON, refuses under a halt, names an unknown project', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const sentinel = join(root, 'HALT');
    const io: ContextIo = { out: (t) => out.push(t), err: (l) => err.push(l), knowledgeDir: s.knowledgeDir, mirrorsDir: s.mirrorsDir,
      timeZone: ZONE, now: () => NOW, haltSentinel: sentinel };
    const built = await buildProjectContext(deps(), 'kestrel');
    expect(await runContext(['kestrel'], db.sql, io)).toBe(0);
    expect(out.join('')).toBe(`${built.text}\n`);
    out.length = 0;
    const file = join(root, 'kestrel.md');
    expect(await runContext(['kestrel', '--out', file, '--json'], db.sql, io)).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(`${built.text}\n`);
    const j = JSON.parse(out.join('')) as { hash: string; bytes: number; file: string; text?: string };
    expect(j).toMatchObject({ hash: built.hash, bytes: Buffer.byteLength(built.text), file });
    expect(j.text).toBeUndefined();
    out.length = 0;
    expect(await runContext(['nosuch'], db.sql, io)).toBe(1);
    expect(err.at(-1)).toContain('no project nosuch');
    expect(await runContext([], db.sql, io)).toBe(64);
    writeFileSync(sentinel, '');
    const halted = join(root, 'halted.md');
    expect(await runContext(['kestrel', '--out', halted], db.sql, io)).toBe(75);
    expect(out).toEqual([]);
    expect(existsSync(halted)).toBe(false);
    rmSync(sentinel);
  });
});
