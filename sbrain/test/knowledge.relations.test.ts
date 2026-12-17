// The Knowledge section's relationships, timeline, revisions and rebuild candidate (issue #103, part B:
// src/cockpit/web/knowledge/relations.ts), on the synthetic fixtures (test/support/knowledge-fixture.ts): observed,
// reported and inferred entries kept apart with the reporter preserved, a list usable without the graph, graph nodes and
// edges leading to dated evidence, the two clocks (happened vs learned), journal states, section summaries and the raw
// diff, a renamed profile's history (`git log --follow`), and a candidate labelled, told complete from incomplete,
// compared with live, and left alone with live memory: viewing writes nothing. Runs only with SBRAIN_TEST_DATABASE_URL.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { KnowledgeDeps, KnowledgeRequest, KnowledgeResponse } from '../src/cockpit/web/knowledge/context.js';
import { KnowledgeHttpError } from '../src/cockpit/web/knowledge/context.js';
import { routes, sectionChanges } from '../src/cockpit/web/knowledge/relations.js';
import { COMMIT_IDENTITY, reindex } from '../src/orch/knowledge.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { buildKnowledgeFixture, FIXTURE_ZONE, OWNER_IDENTITY, type ReleaseFixture } from './support/knowledge-fixture.js';

function request(pathAndQuery: string): KnowledgeRequest {
  const url = new URL(`http://cockpit.test${pathAndQuery}`);
  return { method: 'GET', path: url.pathname, url, body: null, csrf: 'csrf', deviceId: 'device', timeZone: FIXTURE_ZONE, notice: null };
}

async function get(deps: KnowledgeDeps, pathAndQuery: string): Promise<{ status: number; body: string; title: string }> {
  const r: KnowledgeResponse | null = await routes(deps, request(pathAndQuery));
  if (r === null) throw new Error(`not routed: ${pathAndQuery}`);
  if (r.kind !== 'page') throw new Error('unexpected redirect');
  // CSP: no inline style attribute, no inline script, in any page this module renders.
  expect(r.body).not.toMatch(/\sstyle=/);
  expect(r.body).not.toMatch(/<script/i);
  return { status: r.status ?? 200, body: r.body, title: r.title };
}

async function status(deps: KnowledgeDeps, pathAndQuery: string): Promise<number> {
  try {
    return (await get(deps, pathAndQuery)).status;
  } catch (e) {
    if (e instanceof KnowledgeHttpError) return e.status;
    throw e;
  }
}

const q = (o: Record<string, string>): string => new URLSearchParams(o).toString();
const escAttr = (s: string): string => s.replace(/&/g, '&amp;');
const git = (dir: string, ...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const gitAt = (dir: string, identity: readonly string[], at: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...identity, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } }).trim();

/** The column of a timeline page for one clock. */
function clock(body: string, which: 'happened' | 'learned'): string {
  const at = body.indexOf(`data-clock="${which}"`);
  expect(at).toBeGreaterThan(-1);
  const end = body.indexOf('</section>', at);
  return body.slice(at, end);
}

/** The timeline item that mentions `needle`. */
function itemWith(col: string, needle: string): string {
  const item = col.split('<div class="k-tl-item"').find((x) => x.includes(needle));
  expect(item, needle).toBeDefined();
  return item ?? '';
}

/** Everything a viewer could change: HEAD, the working tree's files, git's index, the DB index, the candidate. */
async function snapshot(fx: ReleaseFixture | { dir: string; dataDir: string; sql: FreshDb['sql'] }): Promise<unknown> {
  const files: Record<string, string> = {};
  const walk = (root: string, skipGit: boolean): void => {
    for (const name of readdirSync(root)) {
      const p = join(root, name);
      if (skipGit && name === '.git') continue;
      if (statSync(p).isDirectory()) walk(p, skipGit);
      else files[relative(fx.dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(fx.dir, true);
  const data: Record<string, string> = {};
  const walkData = (root: string): void => {
    for (const name of readdirSync(root)) {
      const p = join(root, name);
      if (name === '.git') continue;
      if (statSync(p).isDirectory()) walkData(p);
      else data[relative(fx.dataDir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walkData(fx.dataDir);
  const index = readFileSync(join(fx.dir, '.git', 'index'));
  const [ix] = await fx.sql<{ head: string; at: Date }[]>`SELECT head, at FROM knowledge_index`;
  const [kf] = await fx.sql<{ n: number; h: string }[]>`
    SELECT count(*)::int AS n, md5(string_agg(path || '#' || section || ':' || text || commit || changed_at::text, '|' ORDER BY path, section)) AS h
    FROM knowledge_files`;
  const refs = git(fx.dir, 'for-each-ref', '--format=%(refname) %(objectname)');
  const worktrees = git(fx.dir, 'worktree', 'list', '--porcelain');
  return { head: git(fx.dir, 'rev-parse', 'HEAD'), files, data, gitIndex: createHash('sha256').update(index).digest('hex'), ix, kf, refs, worktrees };
}

describe.skipIf(!TEST_DB_URL)('knowledge relations, timeline, history and candidate (release fixture)', () => {
  let db: FreshDb;
  let fx: ReleaseFixture;
  let deps: KnowledgeDeps;
  beforeAll(async () => {
    db = await freshDb();
    fx = await buildKnowledgeFixture(db.sql, { variant: 'release' });
    deps = fx.deps();
  }, 60_000);
  afterAll(async () => {
    fx?.cleanup();
    await db?.drop();
  });

  it('lists a profile\'s connections with observed, reported and inferred entries kept apart, without any graph', async () => {
    const { body } = await get(deps, `/knowledge/relations?${q({ path: fx.profiles.samA })}`);
    expect(body).not.toContain('<svg');
    // The other person, linked by their own profile path (resolved through the file header, not by name).
    expect(body).toContain(escAttr(`/knowledge/relations?${q({ path: fx.profiles.linked })}`));
    expect(body).toContain('Lina Park');
    const entries = body.split('<li class="k-rel-entry"').slice(1);
    expect(entries.map((e) => /data-kind="(\w+)"/.exec(e)?.[1]).sort()).toEqual(['inferred', 'observed', 'reported']);
    const reported = entries.find((e) => e.includes('data-kind="reported"')) ?? '';
    // The text exactly as written: the reporter stays named in it.
    expect(reported).toContain('Sam Rivera reports that Lina Park is moving to the Berlin office.');
    expect(reported).toContain('the reporter is named in the text');
    expect(reported).toContain(`/knowledge/record?id=${fx.events.report}`);
    // Dated evidence: 2026-11-26T08:00Z is 09:00 in Paris; the observed entry cites both messages of the exchange.
    expect(reported).toContain('2026-11-26 09:00 · slack-demo');
    const observed = entries.find((e) => e.includes('data-kind="observed"')) ?? '';
    expect(observed).toContain('<span class="k-date">2026-11-25</span>');
    for (const id of fx.events.exchange) expect(observed).toContain(`/knowledge/record?id=${id}`);
    expect(observed).toContain('Lina Park asked Sam Rivera to review the Aurora QA plan; he reviewed it.');
    const inferred = entries.find((e) => e.includes('data-kind="inferred"')) ?? '';
    expect(inferred).toContain('k-warn');
    expect(inferred).toContain('appear to work closely');
    // The same file from the other side: same entries, same wording (an unordered pair).
    const other = await get(deps, `/knowledge/relations?${q({ path: fx.profiles.linked })}`);
    expect(other.body).toContain('Sam Rivera reports that Lina Park is moving to the Berlin office.');
    expect(other.body).toContain(escAttr(`/knowledge/relations?${q({ path: fx.profiles.samA })}`));
    // A kind filter keeps only that kind.
    const only = await get(deps, `/knowledge/relations?${q({ path: fx.profiles.samA, kind: 'reported' })}`);
    expect(only.body.split('<li class="k-rel-entry"').slice(1).map((e) => /data-kind="(\w+)"/.exec(e)?.[1])).toEqual(['reported']);
  });

  it('renders the graph centered on the profile, with undirected edges and nodes linking to dated evidence', async () => {
    const { body } = await get(deps, `/knowledge/relations?${q({ path: fx.profiles.samA, view: 'graph' })}`);
    expect(body).toContain('<svg');
    expect(body).not.toMatch(/marker-end|marker-start|<marker/);
    expect(body).toContain('1 observed · 1 reported · 1 inferred');
    // The node opens the neighbour's own graph; the edge opens the pair's entries in the list.
    expect(body).toContain(`<a href="${escAttr(`/knowledge/relations?${q({ path: fx.profiles.linked, view: 'graph' })}`)}" class="k-g-link">`);
    const anchor = `pair-${fx.pairPath.replace('relationships/', '').replace('.md', '')}`;
    const edge = new RegExp(`<a href="([^"]+#${anchor})" class="k-g-link">`).exec(body);
    expect(edge).not.toBeNull();
    const target = (edge?.[1] ?? '').replace(/&amp;/g, '&');
    const [path] = target.split('#');
    const list = await get(deps, path ?? '');
    expect(list.body).not.toContain('<svg');
    const section = list.body.slice(list.body.indexOf(`id="${anchor}"`));
    expect(section).toContain(`/knowledge/record?id=${fx.events.report}`);
    expect(section).toContain('2026-11-26 09:00');
    // The centre links to its identity page; the edge's title names both people and the date span.
    expect(body).toContain(escAttr(`/knowledge/person?${q({ path: fx.profiles.samA })}`));
    expect(body).toMatch(/<title>Sam Rivera and Lina Park: 1 observed · 1 reported · 1 inferred \(2026-11-25 to 2026-11-26\)<\/title>|<title>Lina Park and Sam Rivera: 1 observed · 1 reported · 1 inferred \(2026-11-25 to 2026-11-26\)<\/title>/);
    // Neighbours are also a plain list below the graph, for keyboard and screen readers.
    expect(body).toContain('<h2>Neighbours</h2>');
  });

  it('lists the people with relationship records, says when a profile has none, and refuses a path that is not a profile', async () => {
    const all = await get(deps, '/knowledge/relations');
    expect(all.body).toContain('Lina Park');
    expect(all.body).toContain('1 connection');
    const none = await get(deps, `/knowledge/relations?${q({ path: fx.profiles.samB })}`);
    expect(none.body).toContain('No relationship records name this profile');
    expect(await status(deps, `/knowledge/relations?${q({ path: fx.projectPath })}`)).toBe(400);
    expect(await status(deps, `/knowledge/relations?${q({ path: '../etc/passwd' })}`)).toBe(400);
    // At an older revision the relationship file did not exist yet (it came with the second commit).
    const old = await get(deps, `/knowledge/relations?${q({ path: fx.profiles.samA, rev: fx.commits.first })}`);
    expect(old.body).toContain(`revision ${fx.commits.first.slice(0, 8)}`);
    expect(old.body).toContain('No relationship records name this profile');
    expect(await status(deps, `/knowledge/relations?${q({ path: fx.profiles.samA, rev: 'not-a-rev' })}`)).toBe(400);
    const cand = await get(deps, `/knowledge/relations?${q({ path: fx.profiles.samA, rev: 'candidate' })}`);
    expect(cand.body).toContain(`rebuild candidate ${fx.candidate.head.slice(0, 8)} (not published)`);
    expect(cand.body).toContain('Sam Rivera reports that Lina Park');
  });

  it('keeps the two clocks apart: the records a decision cites happened, the commits and claims are learned', async () => {
    const { body } = await get(deps, `/knowledge/timeline?${q({ path: fx.projectPath })}`);
    const happened = clock(body, 'happened');
    const learned = clock(body, 'learned');
    // E1 (2026-11-18 09:30Z, 10:30 Paris) proposed June; E2 (2026-12-02 16:00Z, 17:00 Paris) agreed July.
    const june = itemWith(happened, `/knowledge/record?id=${fx.events.proposedJune}`);
    expect(june).toContain('10:30');
    expect(june).toContain('Proposal: we could move the Aurora release to June, if QA agrees.');
    expect(itemWith(happened, `/knowledge/record?id=${fx.events.agreedJuly}`)).toContain('ships in July, not June');
    expect(happened.indexOf('2026-12-02')).toBeLessThan(happened.indexOf('2026-11-18')); // newest first
    // The commits that wrote and revised the decision, by sbrain, at their own times.
    for (const c of [fx.commits.boot, fx.commits.first, fx.commits.second]) {
      expect(learned).toContain(c.slice(0, 8));
      expect(happened).not.toContain(c.slice(0, 8));
    }
    expect(itemWith(learned, fx.commits.second.slice(0, 8))).toContain('sbrain edit');
    expect(itemWith(learned, fx.commits.first.slice(0, 8))).toContain('19:00'); // 18:00Z
    // Claims: recorded times; the corrected one superseded, the owner's correction active.
    const claim = (id: string): string => itemWith(learned, `/knowledge/record?id=${id}">open`);
    expect(claim(fx.claims.superseded)).toContain('k-muted">superseded');
    expect(claim(fx.claims.superseded)).toContain('The Aurora release moves to June.');
    expect(claim(fx.claims.current)).toContain('k-ok">active');
    expect(claim(fx.claims.current)).toContain(`replaces <a href="/knowledge/record?id=${fx.claims.superseded}"`);
    expect(happened).not.toContain(`/knowledge/record?id=${fx.claims.current}`);
    // The owner's edit of MEMORY.md is labelled as the owner's.
    const mem = await get(deps, `/knowledge/timeline?${q({ path: 'MEMORY.md' })}`);
    expect(itemWith(clock(mem.body, 'learned'), fx.commits.owner.slice(0, 8))).toContain('owner edit');
  });

  it('shows journal entries archived, active and open in context, as of the configured day', async () => {
    const { body } = await get(deps, `/knowledge/timeline?${q({ path: fx.journalPath })}`);
    const happened = clock(body, 'happened');
    const state = (id: string): string => itemWith(happened, `>${id}<`);
    expect(state(fx.journal.archived)).toContain('archived');
    expect(state(fx.journal.active)).toContain('k-ok">active');
    expect(state(fx.journal.open)).toContain('k-info">open');
    // Stored French text as written, its evidence a dated record link.
    expect(state(fx.journal.open)).toContain('Lina attend son badge pour le bureau de Berlin.');
    expect(state(fx.journal.open)).toContain(`/knowledge/record?id=${fx.events.journal.badge}`);
    expect(body).toContain('Journal states as of 2026-12-10');
    // The same states on the whole timeline.
    const all = await get(deps, '/knowledge/timeline');
    expect(itemWith(clock(all.body, 'happened'), `>${fx.journal.active}<`)).toContain('active');
  });

  it('filters the whole timeline by date range and kind, and shows erased or unavailable citations as such', async () => {
    const day = await get(deps, `/knowledge/timeline?${q({ from: '2026-12-02', to: '2026-12-02' })}`);
    const happened = clock(day.body, 'happened');
    expect(happened).toContain(`/knowledge/record?id=${fx.events.agreedJuly}`);
    expect(happened).not.toContain(`/knowledge/record?id=${fx.events.proposedJune}`);
    expect(clock(day.body, 'learned')).toContain(fx.commits.second.slice(0, 8));
    expect(clock(day.body, 'learned')).not.toContain(fx.commits.owner.slice(0, 8));
    const claims = await get(deps, `/knowledge/timeline?${q({ kind: 'claim' })}`);
    expect(clock(claims.body, 'happened')).toContain('Nothing here');
    expect(clock(claims.body, 'learned')).toContain(`/knowledge/record?id=${fx.claims.active}`);
    expect(clock(claims.body, 'learned')).not.toContain('k-badge k-muted">revision');
    // Sam's profile cites an erased record, a forgotten one and an id unknown here: never their text.
    const sam = await get(deps, `/knowledge/timeline?${q({ path: fx.profiles.samA })}`);
    expect(sam.body).not.toContain('family appointment on Friday');
    expect(sam.body).not.toContain('two weeks off');
    expect(itemWith(clock(sam.body, 'happened'), `/knowledge/record?id=${fx.events.erased}`)).toContain('erased evidence');
    const undated = sam.body.slice(sam.body.indexOf('Cited records with no date here'));
    expect(undated).toContain(`/knowledge/record?id=${fx.events.forgotten}`);
    expect(undated).toContain(`/knowledge/record?id=${fx.unavailableId}`);
    expect(undated).toContain('not available in this instance');
    // A relationship entry is dated by the date it was written with; a person's timeline shows their pairs.
    expect(itemWith(clock(sam.body, 'happened'), 'Sam Rivera reports that Lina Park')).toContain('reported');
  });

  it('summarizes added, changed and removed sections between revisions and links to the raw diff', async () => {
    const { body } = await get(deps, `/knowledge/history?${q({ path: fx.projectPath })}`);
    // Default: the newest revision against the one before it.
    expect(body).toContain(`A: <code>${fx.commits.first.slice(0, 8)}</code>`);
    expect(body).toContain(`B: <code>${fx.commits.second.slice(0, 8)}</code>`);
    const summary = body.slice(body.indexOf('class="k-changes"'), body.indexOf('<h2>Revisions</h2>'));
    expect(summary).toContain('changed (2)');
    expect(summary).toContain('## Now');
    expect(summary).toContain('## Decisions');
    expect(summary).not.toContain('removed');
    for (const c of [fx.commits.boot, fx.commits.first, fx.commits.second]) expect(body).toContain(c.slice(0, 8));
    expect(body).toContain(escAttr(`/knowledge/history?${q({ path: fx.projectPath, a: fx.commits.first, b: fx.commits.second, diff: '1' })}`));
    const diff = await get(deps, `/knowledge/history?${q({ path: fx.projectPath, a: fx.commits.first, b: fx.commits.second, diff: '1' })}`);
    expect(diff.body).toContain('<pre class="k-diff">');
    expect(diff.body).toContain('<span class="k-dadd">+- 2026-12-02 · Release agreed for July; June was only proposed');
    // Owner edits are labelled; the boot commit has the file's first version (everything added).
    const mem = await get(deps, `/knowledge/history?${q({ path: 'MEMORY.md' })}`);
    expect(mem.body).toContain('owner edit');
    const first = await get(deps, `/knowledge/history?${q({ path: fx.projectPath, b: fx.commits.boot })}`);
    expect(first.body).toContain('nothing (the file did not exist)');
    expect(first.body).toContain('added (');
    expect(await status(deps, `/knowledge/history?${q({ path: fx.projectPath, a: 'deadbeef' })}`)).toBe(400);
    expect(await status(deps, `/knowledge/history?${q({ path: 'people/nobody.md' })}`)).toBe(404);
    expect(await status(deps, '/knowledge/history')).toBe(400);
    expect(await status(deps, `/knowledge/history?${q({ path: '--output=/tmp/x' })}`)).toBe(400);
  });

  it('says history needs the repository when the instance has none', async () => {
    const { body } = await get({ ...deps, knowledgeDir: null }, `/knowledge/history?${q({ path: fx.projectPath })}`);
    expect(body).toContain('History needs the knowledge repository');
    // The timeline still works from the index.
    const tl = await get({ ...deps, knowledgeDir: null }, `/knowledge/timeline?${q({ path: fx.projectPath })}`);
    expect(clock(tl.body, 'happened')).toContain(`/knowledge/record?id=${fx.events.proposedJune}`);
  });

  it('labels the candidate, compares it with live per path, and leaves live HEAD, working tree and index unchanged', async () => {
    const before = await snapshot(fx);
    const { body } = await get(deps, '/knowledge/candidate');
    expect(body).toContain('rebuild candidate (not published)');
    expect(body).toContain('k-ok">complete');
    expect(body).toContain(`Live HEAD <code>${fx.head.slice(0, 8)}</code> → candidate <code>${fx.candidate.head.slice(0, 8)}</code>`);
    expect(body).toContain('2 files differ');
    for (const p of fx.candidate.changed) expect(body).toContain(escAttr(`/knowledge/candidate?${q({ path: p })}`));
    expect(body).toContain('only in the candidate'); // topics/vendor.md
    expect(body).toContain(escAttr(`/knowledge/doc?${q({ path: 'topics/vendor.md', rev: fx.candidate.head })}`));
    expect(body).toContain('Records per source');
    expect(body).toContain('passed: no');
    const one = await get(deps, `/knowledge/candidate?${q({ path: fx.profiles.renamed })}`);
    expect(one.body).toContain('changed (2)'); // the title (text before the first heading) and ## Essentials
    expect(one.body).toContain('<span class="k-dadd">+# Alex Martin</span>');
    expect(one.body).toContain('<span class="k-ddel">-# Alex Moreau</span>');
    expect(await snapshot(fx)).toEqual(before);
    expect(git(fx.dir, 'status', '--porcelain')).toBe('');
  });
});

describe.skipIf(!TEST_DB_URL)('knowledge relations: candidates made like rebuild.ts, renames, other instances', () => {
  let db: FreshDb | null = null;
  let cleanup: (() => void) | null = null;
  afterEach(async () => {
    cleanup?.();
    await db?.drop();
    cleanup = null;
    db = null;
  });

  it('tells an incomplete candidate from a complete one, and notes when live moved since its base', async () => {
    db = await freshDb();
    const fx = await buildKnowledgeFixture(db.sql, { variant: 'project-only' });
    cleanup = fx.cleanup;
    const deps = fx.deps();
    expect((await get(deps, '/knowledge/candidate')).body).toContain('No candidate');
    expect((await get({ ...deps, dataDir: null }, '/knowledge/candidate')).body).toContain('No candidate');
    // As orch/rebuild.ts makes one: <dataDir>/rebuild/candidate-*, a detached worktree of the live HEAD, status.json.
    const root = join(fx.dataDir, 'rebuild');
    mkdirSync(root, { recursive: true });
    const wt = mkdtempSync(join(root, 'candidate-'));
    const base = fx.head;
    git(fx.dir, 'worktree', 'add', '-q', '--detach', wt, base);
    const write = (s: object): void => writeFileSync(join(root, 'status.json'), JSON.stringify({ base, totals: { 'github-demo': 2 }, pages: 4, ...s }));
    write({ phase: 'extraction', complete: 1, observations: 3 });
    const inc = await get(deps, '/knowledge/candidate');
    expect(inc.body).toContain('rebuild candidate (not published)');
    expect(inc.body).toContain('k-warn">incomplete');
    expect(inc.body).toContain('1 of 4 extracted');
    expect(inc.body).toContain('Nothing to compare yet');
    write({ phase: 'awaiting sources', complete: 4, observations: 3, missing: ['mail-demo'] });
    const waiting = await get(deps, '/knowledge/candidate');
    expect(waiting.body).toContain('incomplete');
    expect(waiting.body).toContain('Waiting for sources');
    expect(waiting.body).toContain('mail-demo');
    // The rebuild commits its candidate in the worktree (shared object store), then scores it.
    writeFileSync(join(wt, fx.projectPath), `${readFileSync(join(wt, fx.projectPath), 'utf8')}\n## Risks\n\n- Chunk size untested above 10 GB\n`);
    gitAt(wt, COMMIT_IDENTITY, '2026-12-09T03:00:00Z', 'add', '-A');
    gitAt(wt, COMMIT_IDENTITY, '2026-12-09T03:00:00Z', 'commit', '-q', '--no-verify', '-m', 'Reconstruct memory from verified archive pages');
    const head = git(wt, 'rev-parse', 'HEAD');
    write({ phase: 'compare', head, wt, profiles: 0, pairs: 0, observations: 3, unchanged: true,
      scores: { baseline: [{ passed: true }], candidate: [{ passed: true }], bindings: true, passed: true } });
    const before = await snapshot(fx);
    const done = await get(deps, '/knowledge/candidate');
    expect(done.body).toContain('k-ok">complete');
    expect(done.body).toContain('candidate 1 of 1 · live 1 of 1 · bindings kept: yes · passed: yes');
    expect(done.body).toContain('1 file differ');
    const one = await get(deps, `/knowledge/candidate?${q({ path: fx.projectPath })}`);
    expect(one.body).toContain('added (1)');
    expect(one.body).toContain('## Risks');
    expect(await snapshot(fx)).toEqual(before);
    write({ phase: 'compare', wt });
    expect((await get(deps, '/knowledge/candidate')).body).toContain('k-warn">incomplete'); // compare without a commit
    write({ phase: 'ready', head, wt });
    expect((await get(deps, '/knowledge/candidate')).body).toContain('k-ok">complete');
    // The owner edits live after the candidate started: the comparison says so.
    writeFileSync(join(fx.dir, 'MEMORY.md'), '# Memory\n\n## Now\n\n- Harbor first\n');
    gitAt(fx.dir, OWNER_IDENTITY, '2026-12-09T08:00:00Z', 'add', '-A');
    gitAt(fx.dir, OWNER_IDENTITY, '2026-12-09T08:00:00Z', 'commit', '-q', '--no-verify', '-m', 'Owner note');
    const moved = await get(deps, '/knowledge/candidate');
    expect(moved.body).toContain('live moved');
    expect(moved.body).toContain('only in live'); // MEMORY.md exists only in live now
    writeFileSync(join(root, 'status.json'), '{ not json');
    expect((await get(deps, '/knowledge/candidate')).body).toContain('unreadable status');
  }, 60_000);

  it('follows a renamed profile through its history (git log --follow)', async () => {
    db = await freshDb();
    const fx = await buildKnowledgeFixture(db.sql, { variant: 'release' });
    cleanup = fx.cleanup;
    const deps = fx.deps();
    const renamed = 'people/alex-martin.md';
    gitAt(fx.dir, COMMIT_IDENTITY, '2026-12-04T18:00:00Z', 'mv', fx.profiles.renamed, renamed);
    gitAt(fx.dir, COMMIT_IDENTITY, '2026-12-04T18:00:00Z', 'commit', '-q', '--no-verify', '-m', 'Alex: renamed profile');
    const moved = git(fx.dir, 'rev-parse', 'HEAD');
    const text = readFileSync(join(fx.dir, renamed), 'utf8').replace(/## Essentials[\s\S]*$/, `## History\n\n- Asked to decide the release date at the review · evidence ${fx.events.agreedJuly}\n`);
    writeFileSync(join(fx.dir, renamed), text);
    gitAt(fx.dir, COMMIT_IDENTITY, '2026-12-05T18:00:00Z', 'commit', '-q', '--no-verify', '-am', 'Alex: history');
    const edited = git(fx.dir, 'rev-parse', 'HEAD');
    await reindex(db.sql, fx.dir);
    const { body } = await get(deps, `/knowledge/history?${q({ path: renamed })}`);
    // Three revisions: the edit, the rename, and the first version under the old name.
    for (const c of [edited, moved, fx.commits.first]) expect(body).toContain(c.slice(0, 8));
    expect(body).toContain(`(as ${fx.profiles.renamed})`);
    expect(body).toContain(escAttr(`/knowledge/doc?${q({ path: fx.profiles.renamed, rev: fx.commits.first })}`));
    const summary = body.slice(body.indexOf('class="k-changes"'), body.indexOf('<h2>Revisions</h2>'));
    expect(summary).toContain('added (1)');
    expect(summary).toContain('## History');
    expect(summary).toContain('removed (1)');
    expect(summary).toContain('## Essentials');
    // Across the rename itself nothing changed; the raw diff names both paths.
    const across = await get(deps, `/knowledge/history?${q({ path: renamed, a: fx.commits.first, b: moved, diff: '1' })}`);
    expect(across.body).toContain('No section changed.');
    expect(across.body).toContain(`rename from ${fx.profiles.renamed}`);
    const tl = await get(deps, `/knowledge/timeline?${q({ path: renamed })}`);
    expect(itemWith(clock(tl.body, 'learned'), fx.commits.first.slice(0, 8))).toContain(`as ${fx.profiles.renamed}`);
  }, 60_000);

  it('works on an empty, a project-only and a multilingual instance, showing stored scripts as written', async () => {
    db = await freshDb();
    const empty = await buildKnowledgeFixture(db.sql, { variant: 'empty' });
    cleanup = empty.cleanup;
    const ed = empty.deps();
    expect((await get(ed, '/knowledge/relations')).body).toContain('No relationship records');
    const tl = await get(ed, '/knowledge/timeline');
    expect(clock(tl.body, 'happened')).toContain('Nothing here');
    expect(clock(tl.body, 'learned')).toContain('sbrain edit'); // the boot commit
    expect((await get(ed, `/knowledge/history?${q({ path: 'MEMORY.md' })}`)).body).toContain('nothing (the file did not exist)');
    empty.cleanup();
    await db.drop();

    db = await freshDb();
    const po = await buildKnowledgeFixture(db.sql, { variant: 'project-only' });
    cleanup = po.cleanup;
    const pt = await get(po.deps(), `/knowledge/timeline?${q({ path: po.projectPath })}`);
    expect(clock(pt.body, 'happened')).toContain('Decision: Harbor streams the import in chunks instead of loading whole files.');
    expect(clock(pt.body, 'learned')).toContain('sbrain edit');
    po.cleanup();
    await db.drop();

    db = await freshDb();
    const ml = await buildKnowledgeFixture(db.sql, { variant: 'multilingual' });
    cleanup = ml.cleanup;
    const mt = await get(ml.deps(), `/knowledge/timeline?${q({ path: ml.topicPath })}`);
    const happened = clock(mt.body, 'happened');
    expect(happened).toContain(ml.quotes.japanese);
    expect(happened).toContain(ml.quotes.greek);
    expect(happened).toContain('Le lancement du site est repoussé à juin, c&#39;est confirmé ?');
    expect(happened).toContain('佐藤 健'); // the author's name as stored
    expect(clock(mt.body, 'learned')).toContain(`/knowledge/record?id=${ml.claim}`);
    const hist = await get(ml.deps(), `/knowledge/history?${q({ path: ml.profiles.ken })}`);
    expect(hist.body).toContain('Lancement du site : juin');
  }, 60_000);
});

describe('section changes', () => {
  it('matches sections by heading and rank, so reordered or repeated headings stay readable', () => {
    const c = sectionChanges('# T\n\n## A\n\nx\n\n## B\n\ny\n\n## B\n\nz\n', '# T\n\n## B\n\ny\n\n## A\n\nx2\n\n## C\n\nw\n');
    expect(c.added.map((s) => s.heading)).toEqual(['C']);
    expect(c.changed.map((s) => s.after.heading)).toEqual(['A']);
    expect(c.removed.map((s) => s.heading)).toEqual(['B']);
    expect(c.unchanged).toBe(2);
    expect(sectionChanges(null, '# T\n\n## A\n').added).toHaveLength(2);
  });
});
