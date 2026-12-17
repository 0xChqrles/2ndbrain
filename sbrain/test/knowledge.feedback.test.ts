// The Knowledge section's flags and corrections (issue #103, part D; src/cockpit/web/knowledge/feedback.ts, migration
// 0049). On the synthetic `release` fixture: a flag of each kind is a pending row and a To check line committed as the
// owner's edit (the curator's ownerEdits reports it); it is processed once a curator-style merge removed the line; a
// section correction is an owner commit, refused with nothing written when the file changed since the revision read; a
// claim correction from the browser supersedes the claim; a correction survives the curator's merge and an export →
// import of the knowledge bundle; forget redacts the feedback's texts and To check lines. No model call anywhere.
// Runs only with SBRAIN_TEST_DATABASE_URL.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runExport, runImport } from '../src/cli/memory-ops.js';
import { KNOWLEDGE_NOTICES, type KnowledgeRequest, type KnowledgeResponse } from '../src/cockpit/web/knowledge/context.js';
import { feedbackLine, parseTarget, replaceSection, routes, toCheckItems, WEB_OWNER_IDENTITY }
  from '../src/cockpit/web/knowledge/feedback.js';
import { forget } from '../src/gate/forget.js';
import { commitWorktree, mergeWorktree, ownerEdits } from '../src/orch/curator.js';
import { COMMIT_IDENTITY, enqueueKnowledgeCommit, splitSections, toCheckAtHead } from '../src/orch/knowledge.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { buildKnowledgeFixture, FIXTURE_ZONE, type ReleaseFixture } from './support/knowledge-fixture.js';

const gitRaw = (dir: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const git = (dir: string, ...args: string[]): string => gitRaw(dir, ...args).trim();

const OWNER_EMAIL = (WEB_OWNER_IDENTITY.find((x) => x.startsWith('user.email=')) ?? '').slice('user.email='.length);

function request(method: 'GET' | 'POST', target: string, body?: Record<string, string>): KnowledgeRequest {
  const url = new URL(target, 'http://cockpit.test');
  return { method, path: url.pathname, url, body: body ? new URLSearchParams(body) : null, csrf: 'csrf-token', deviceId: 'device',
    timeZone: FIXTURE_ZONE, notice: null };
}

describe('feedback, pure parts', () => {
  it('targets, To check lines and section replacement', () => {
    expect(parseTarget('projects/aurora/PROJECT.md#2')).toEqual({ kind: 'section', path: 'projects/aurora/PROJECT.md', section: 2 });
    expect(parseTarget('people/a.md')).toEqual({ kind: 'path', path: 'people/a.md' });
    expect(parseTarget('../etc/x.md')).toEqual({ kind: 'other', text: '../etc/x.md' });
    expect(parseTarget('0190A7C2-0000-7000-8000-000000000001')).toEqual({ kind: 'id', id: '0190a7c2-0000-7000-8000-000000000001' });
    expect(feedbackLine({ id: 'X', kind: 'missing', target: 'people/a.md', revision: null, query: 'Who is A?', note: null, date: '2026-12-10' }))
      .toBe('- 2026-12-10: the owner says recall missed people/a.md when asked "Who is A?" · feedback X');
    expect(feedbackLine({ id: 'X', kind: 'stale', target: 'p.md#1', revision: 'a'.repeat(40), query: null, note: 'Old\n  news', date: 'D' }))
      .toBe(`- D: the owner says p.md#1 (as of ${'a'.repeat(12)}) is out of date: Old news · feedback X`);
    const doc = '# T\n\nintro\n\n## A\n\n- a\n\n```\n## not a heading\n```\n\n## B\n- b\n';
    expect(replaceSection(doc, 1, '## A\r\n\r\n- a2\r\n')).toBe('# T\n\nintro\n\n## A\n\n- a2\n\n## B\n- b\n');
    expect(replaceSection(doc, 2, '## B\n- b2')).toBe('# T\n\nintro\n\n## A\n\n- a\n\n```\n## not a heading\n```\n\n## B\n- b2\n');
    expect(replaceSection(doc, 0, '# T2')).toBe(doc.replace('# T\n\nintro', '# T2'));
    expect(replaceSection(doc, 3, 'x')).toBeNull();
    expect(replaceSection('## A\n', 0, 'x')).toBeNull();
    expect(toCheckItems('# M\n\n## To check\n\n- one\n\n## Dormant\n')).toEqual(['', '- one']);
  });
});

describe.skipIf(!TEST_DB_URL)('feedback (live database)', () => {
  let db: FreshDb;
  let fx: ReleaseFixture;

  beforeEach(async () => {
    db = await freshDb();
    fx = await buildKnowledgeFixture(db.sql, { variant: 'release' });
  }, 60_000);

  afterEach(async () => {
    fx.cleanup();
    await db.drop();
  });

  const call = async (r: KnowledgeRequest): Promise<KnowledgeResponse> => {
    const out = await routes(fx.deps(), r);
    if (out === null) throw new Error(`not routed: ${r.path}`);
    return out;
  };
  const redirected = (r: KnowledgeResponse): URL => {
    if (r.kind !== 'redirect') throw new Error(`expected a redirect, got a ${r.status ?? 200} page`);
    return new URL(r.to, 'http://cockpit.test');
  };
  const page = (r: KnowledgeResponse): { status: number; body: string } => {
    if (r.kind !== 'page') throw new Error(`expected a page, got a redirect to ${r.to}`);
    return { status: r.status ?? 200, body: r.body };
  };
  const head = (): string => git(fx.dir, 'rev-parse', 'HEAD');
  const show = (path: string, rev = 'HEAD'): string => gitRaw(fx.dir, 'show', `${rev}:${path}`);
  const rows = () => db.sql<{ id: string; kind: string; target: string; query: string | null; note: string | null; status: string;
    result: Record<string, unknown>; applied: boolean }[]>`
    SELECT id::text, kind, target, query, note, status, result, applied_at IS NOT NULL AS applied FROM knowledge_feedback ORDER BY created_at, id`;

  async function flagged(body: Record<string, string>): Promise<string> {
    const to = redirected(await call(request('POST', '/knowledge/feedback', body)));
    expect(to.pathname).toBe('/knowledge/feedback/item');
    expect(to.searchParams.get('n')).toBe(body['kind'] === 'identity' ? 'k_identity_flagged' : 'k_flagged');
    return to.searchParams.get('id') ?? '';
  }

  it('a flag of each kind is a pending row and a To check line committed as the owner\'s edit', async () => {
    // A form the owner sends without words is refused, and nothing is stored or committed.
    const refused = page(await call(request('POST', '/knowledge/feedback', { kind: 'incorrect', target: fx.projectPath, note: '  ' })));
    expect(refused.status).toBe(400);
    expect(refused.body).toContain(KNOWLEDGE_NOTICES['k_flag_empty']?.text);
    expect(await rows()).toEqual([]);
    expect(head()).toBe(fx.head);

    const incorrect = await flagged({ kind: 'incorrect', target: `${fx.projectPath}#2`, rev: fx.head,
      note: 'June was only proposed by Sam; it was never decided.' });
    const missing = await flagged({ kind: 'missing', target: fx.events.agreedJuly, q: 'When does Aurora ship?', rev: fx.head });
    const stale = await flagged({ kind: 'stale', target: fx.profiles.renamed, note: 'He is called Alex Martin now.' });
    const identity = await flagged({ kind: 'identity', target: fx.profiles.samB,
      note: 'people/sam-rivera-2.md is the accountant, not the Aurora product manager: two different people.' });

    const all = await rows();
    expect(all.map((r) => [r.id, r.kind, r.status, r.applied, r.result['index']])).toEqual([
      [incorrect, 'incorrect', 'pending', false, fx.projectPath],
      [missing, 'missing', 'pending', false, 'MEMORY.md'],
      [stale, 'stale', 'pending', false, 'MEMORY.md'],
      [identity, 'identity', 'pending', false, 'MEMORY.md']]);
    expect(all[1]).toMatchObject({ note: null, query: 'When does Aurora ship?', target: fx.events.agreedJuly });

    // Each line sits under "## To check" at HEAD, ends with its id, and keeps the owner's words as typed.
    const project = toCheckItems(show(fx.projectPath)).filter((l) => l.startsWith('- '));
    expect(project).toEqual([`- 2026-12-10: the owner says ${fx.projectPath}#2 (as of ${fx.head.slice(0, 12)}) is incorrect: `
      + `June was only proposed by Sam; it was never decided. · feedback ${incorrect}`]);
    const memory = toCheckItems(show('MEMORY.md')).filter((l) => l.startsWith('- '));
    expect(memory).toHaveLength(3);
    expect(memory[0]).toContain(`recall missed ${fx.events.agreedJuly} when asked "When does Aurora ship?"`);
    expect(memory[2]).toContain('the owner\'s statement on the identity of people/sam-rivera-2.md');
    expect([missing, stale, identity].every((id, i) => memory[i]?.endsWith(`· feedback ${id}`))).toBe(true);
    expect(show('MEMORY.md')).toMatch(/## To check\n\n- [^\n]+\n- [^\n]+\n- [^\n]+\n\n## Dormant\n$/);
    // Every flag is its own commit by the owner (not sbrain); the working tree is clean; the index follows HEAD.
    expect(git(fx.dir, 'log', '--format=%ae', `${fx.head}..HEAD`).split('\n')).toEqual([OWNER_EMAIL, OWNER_EMAIL, OWNER_EMAIL, OWNER_EMAIL]);
    expect(git(fx.dir, 'status', '--porcelain')).toBe('');
    expect((await db.sql`SELECT head FROM knowledge_index`)[0]?.['head']).toBe(head());
    expect((await db.sql`SELECT count(*)::int AS n FROM knowledge_files WHERE strpos(text, ${`feedback ${identity}`}) > 0`)[0]?.['n']).toBe(1);
    // The curator sees them as the owner's edits, and the daily brief lists them.
    expect(await ownerEdits(fx.dir, fx.head, 'HEAD', 'root')).toEqual(['MEMORY.md', fx.projectPath]);
    expect(await ownerEdits(fx.dir, fx.head, 'HEAD', 'projects/aurora')).toEqual([fx.projectPath]);
    expect((await toCheckAtHead(fx.dir)).length).toBe(4);

    // The list keeps identity statements apart; the item page names where the flag went.
    const list = page(await call(request('GET', '/knowledge/feedback'))).body;
    expect(list).toContain('Waiting for the curator (3)');
    expect(list).toContain('Identity statements waiting (1)');
    const item = page(await call(request('GET', `/knowledge/feedback/item?id=${incorrect}`))).body;
    expect(item).toContain('waiting for the curator');
    expect(item).toContain(`Line at HEAD</dt><dd><code>- 2026-12-10: the owner says ${fx.projectPath}#2`);
    expect(item).toContain(`/knowledge/doc?path=${encodeURIComponent(fx.projectPath)}&amp;section=2&amp;rev=${fx.head}`);
    // The forms: the identity form is its own.
    expect(page(await call(request('GET', '/knowledge/feedback/new?kind=identity'))).body).toContain('name="kind" value="identity"');
    expect(page(await call(request('GET', `/knowledge/feedback/new?kind=missing&target=${fx.events.agreedJuly}&q=When`))).body)
      .toMatch(/value="missing" checked/);
  }, 60_000);

  it('a pending flag is processed once a curator-style merge removed its To check line', async () => {
    const kept = await flagged({ kind: 'stale', target: fx.profiles.renamed, note: 'He is called Alex Martin now.' });
    const done = await flagged({ kind: 'incorrect', target: `${fx.projectPath}#2`, note: 'June was only proposed.' });
    // Viewing settles nothing while the lines are there.
    page(await call(request('GET', '/knowledge/feedback')));
    expect((await rows()).map((r) => r.status)).toEqual(['pending', 'pending']);

    // The curator's run: a worktree at HEAD, the project's line dealt with (the decision fixed), merged back.
    const base = head();
    const wt = join(fx.root, 'curator-wt');
    git(fx.dir, 'worktree', 'add', '-q', '-b', 'curator/projects-aurora', wt, base);
    const text = readFileSync(join(wt, fx.projectPath), 'utf8');
    writeFileSync(join(wt, fx.projectPath), text.split('\n').filter((l) => !l.includes(`feedback ${done}`)).join('\n')
      .replace('Release moved to June', 'June proposed for the release (never decided)'));
    const { tip } = await commitWorktree(wt, { root: 'projects/aurora', base, date: '2026-12-11', notes: 0 });
    expect(await mergeWorktree(fx.dir, { tip, key: 'projects/aurora', mark: { commit: base }, message: 'curator projects/aurora: merge' })).toBe(true);
    git(fx.dir, 'worktree', 'remove', '--force', wt);

    const list = page(await call(request('GET', '/knowledge/feedback'))).body;
    expect(list).toContain('Waiting for the curator (1)');
    // A GET shows the derived state and writes nothing; the next POST of the section records it.
    const merged = head();
    expect((await rows()).map((r) => r.status)).toEqual(['pending', 'pending']);
    page(await call(request('GET', `/knowledge/feedback/item?id=${done}`)));
    expect((await rows()).map((r) => r.status)).toEqual(['pending', 'pending']);
    await flagged({ kind: 'missing', target: fx.events.agreedJuly, note: 'Recall should bring July.' });
    const after = (await rows()).filter((r) => r.id === kept || r.id === done);
    expect(after.find((r) => r.id === kept)).toMatchObject({ status: 'pending', applied: false });
    expect(after.find((r) => r.id === done)).toMatchObject({ status: 'applied', applied: true, result: expect.objectContaining({ processed_head: merged }) });
    // Idempotent: viewing again changes nothing.
    page(await call(request('GET', `/knowledge/feedback/item?id=${done}`)));
    expect((await rows()).filter((r) => r.id === kept || r.id === done)).toEqual(after);
  }, 60_000);

  it('a section correction is committed as the owner\'s edit and reindexed', async () => {
    const form = page(await call(request('GET', `/knowledge/correct?path=${fx.projectPath}&section=2&rev=${fx.head}`)));
    expect(form.status).toBe(200);
    expect(form.body).toContain('live (HEAD)');
    const before = show(fx.projectPath);
    const old = splitSections(before);
    const section = old.find((s) => s.section === 2)?.text ?? '';
    expect(form.body).toContain(section.split('\n')[2]?.replaceAll('&', '&amp;') ?? 'x'); // the textarea holds the stored text
    const fixed = section.replace('Release moved to June', 'June proposed for the release (never decided)');
    const to = redirected(await call(request('POST', '/knowledge/correct', { path: fx.projectPath, section: '2', rev: fx.head,
      text: fixed.replaceAll('\n', '\r\n'), note: 'June was a proposal.', q: 'When does Aurora ship?' })));
    expect(to.searchParams.get('n')).toBe('k_corrected');

    const now = show(fx.projectPath);
    const after = splitSections(now);
    expect(after.find((s) => s.section === 2)?.text).toBe(fixed);
    expect(after.filter((s) => s.section !== 2)).toEqual(old.filter((s) => s.section !== 2));
    expect(now.endsWith('\n')).toBe(true);
    expect(git(fx.dir, 'log', '-1', '--format=%ae', '--', fx.projectPath)).toBe(OWNER_EMAIL);
    expect(git(fx.dir, 'diff', '--name-only', `${fx.head}..HEAD`)).toBe(fx.projectPath);
    expect(await ownerEdits(fx.dir, fx.head, 'HEAD', 'projects/aurora')).toEqual([fx.projectPath]);
    expect(git(fx.dir, 'status', '--porcelain')).toBe('');
    const [ix] = await db.sql<{ text: string; commit: string }[]>`
      SELECT text, commit FROM knowledge_files WHERE path = ${fx.projectPath} AND section = 2`;
    expect(ix).toEqual({ text: fixed, commit: head() });

    const [row] = await rows();
    expect(row).toMatchObject({ kind: 'incorrect', target: `${fx.projectPath}#2`, status: 'applied', applied: true,
      note: 'June was a proposal.', query: 'When does Aurora ship?',
      result: { correction: 'section', path: fx.projectPath, section: 2, before: fx.head, commit: head() } });
    const item = page(await call(request('GET', `/knowledge/feedback/item?id=${to.searchParams.get('id') ?? ''}`))).body;
    expect(item).toContain(`/knowledge/history?path=${encodeURIComponent(fx.projectPath)}&amp;a=${fx.head}&amp;b=${head()}`);
    expect(item).toContain('/knowledge/recall?q=When+does+Aurora+ship%3F');
  }, 60_000);

  it('a correction against a stale revision conflicts and writes nothing', async () => {
    // The file at `first` had only the June decision; HEAD has July too.
    const warned = page(await call(request('GET', `/knowledge/correct?path=${fx.projectPath}&section=2&rev=${fx.commits.first}`))).body;
    expect(warned).toContain('This is not the live version');
    const r = page(await call(request('POST', '/knowledge/correct', { path: fx.projectPath, section: '2', rev: fx.commits.first,
      text: '## Decisions\n\n- Nothing decided yet' })));
    expect(r.status).toBe(409);
    expect(r.body).toContain(KNOWLEDGE_NOTICES['k_conflict']?.text);
    expect(r.body).toContain('Release agreed for July'); // the live version is shown beside the one read
    expect(r.body).toContain(`/knowledge/history?path=${encodeURIComponent(fx.projectPath)}&amp;a=${fx.commits.first}&amp;b=${fx.head}&amp;diff=1`);
    expect(r.body).toContain(`name="rev" value="${fx.head}"`); // the owner's text, ready to apply to the live version
    expect(head()).toBe(fx.head);
    expect(git(fx.dir, 'status', '--porcelain')).toBe('');
    expect(await rows()).toEqual([]);

    // A revision where the file was the same as at HEAD is not stale (the owner commit touched MEMORY.md only).
    expect(show(fx.projectPath, fx.commits.second)).toBe(show(fx.projectPath));
    // A file a session is editing (uncommitted) conflicts too, and is left as it is.
    const abs = join(fx.dir, fx.projectPath);
    const dirty = `${readFileSync(abs, 'utf8')}\n- a session's half-written line\n`;
    writeFileSync(abs, dirty);
    const w = page(await call(request('POST', '/knowledge/correct', { path: fx.projectPath, section: '2', rev: fx.commits.second,
      text: '## Decisions\n\n- July' })));
    expect(w.status).toBe(409);
    expect(w.body).toContain('edits not committed yet');
    expect(readFileSync(abs, 'utf8')).toBe(dirty);
    expect(head()).toBe(fx.head);
    expect(await rows()).toEqual([]);
  }, 60_000);

  it('a claim correction from the browser supersedes the claim (channel web)', async () => {
    const form = page(await call(request('GET', `/knowledge/correct?claim=${fx.claims.active}`))).body;
    expect(form).toContain('All Aurora QA blockers were closed on 2026-12-08.');
    const to = redirected(await call(request('POST', '/knowledge/correct', { claim: fx.claims.active,
      text: 'All Aurora QA blockers were closed on 2026-12-08, Sam confirmed.' })));
    expect(to.searchParams.get('n')).toBe('k_claim_corrected');
    const [row] = await rows();
    const fresh = String(row?.result['claim']);
    expect(row).toMatchObject({ kind: 'incorrect', target: fx.claims.active, status: 'applied',
      result: { correction: 'claim', supersedes: fx.claims.active } });
    const claims = await db.sql<{ id: string; status: string; origin: string; current: boolean; corrects: string | null }[]>`
      SELECT id::text, status, origin, upper_inf(recorded) AS current, attrs->>'corrects' AS corrects FROM claims
      WHERE lineage_id = (SELECT lineage_id FROM claims WHERE id = ${fx.claims.active}) AND id IN (${fx.claims.active}, ${fresh})`;
    expect(claims.find((c) => c.id === fresh)).toMatchObject({ status: 'confirmed', origin: 'owner', current: true, corrects: fx.claims.active });
    expect(claims.find((c) => c.id === fx.claims.active)?.current).toBe(false);
    expect(await db.sql`SELECT actor FROM audit_log WHERE event = 'memory.correct'`).toEqual([{ actor: 'owner:web' }]);
    // The old version is no longer current: a second correction of it conflicts, names the current one, adds nothing.
    const again = page(await call(request('POST', '/knowledge/correct', { claim: fx.claims.active, text: 'Something else.' })));
    expect(again.status).toBe(409);
    expect(again.body).toContain(`/knowledge/correct?claim=${fresh}`);
    expect(await rows()).toHaveLength(1);
  }, 60_000);

  it('a correction survives the curator\'s merge (the owner wins) and export → import of the knowledge bundle', async () => {
    // The curator's worktree starts before the correction (a night run in progress).
    const base = fx.head;
    const wt = join(fx.root, 'curator-wt');
    git(fx.dir, 'worktree', 'add', '-q', '-b', 'curator/root', wt, base);
    const section = splitSections(show(fx.projectPath)).find((s) => s.section === 2)?.text ?? '';
    const fixed = section.replace('Release moved to June', 'June proposed for the release (never decided)');
    redirected(await call(request('POST', '/knowledge/correct', { path: fx.projectPath, section: '2', rev: base, text: fixed })));
    const corrected = show(fx.projectPath);
    // What the curator is told: the owner edited this file since its watermark.
    expect(await ownerEdits(fx.dir, base, 'HEAD', 'root')).toEqual([fx.projectPath]);

    // A run that rewrites the same lines from its older base: the merge conflicts, is aborted, the owner's text stays.
    writeFileSync(join(wt, fx.projectPath), readFileSync(join(wt, fx.projectPath), 'utf8').replace('Release moved to June', 'Release in June (curator)'));
    const t1 = await commitWorktree(wt, { root: 'root', base, date: '2026-12-11', notes: 1 });
    expect(await mergeWorktree(fx.dir, { tip: t1.tip, key: 'root', mark: { commit: base }, message: 'curator root: merge' })).toBe(false);
    expect(show(fx.projectPath)).toBe(corrected);
    expect(git(fx.dir, 'status', '--porcelain')).toBe('');
    // A run that edits elsewhere merges, and the correction is still there.
    git(wt, 'reset', '-q', '--hard', base);
    writeFileSync(join(wt, 'MEMORY.md'), readFileSync(join(wt, 'MEMORY.md'), 'utf8').replace('## Now\n', '## Now\n\n- Curator: QA closed (2026-12-08).\n'));
    const t2 = await commitWorktree(wt, { root: 'root', base, date: '2026-12-11', notes: 1 });
    expect(await mergeWorktree(fx.dir, { tip: t2.tip, key: 'root', mark: { commit: base }, message: 'curator root: merge' })).toBe(true);
    git(fx.dir, 'worktree', 'remove', '--force', wt);
    expect(show(fx.projectPath)).toBe(corrected);
    expect(show('MEMORY.md')).toContain('- Curator: QA closed (2026-12-08).');

    // Export → import: the repository and its owner commit travel in the bundle; the index is rebuilt from it.
    const out = mkdtempSync(join(tmpdir(), 'sbrain-kfb-export-'));
    const other = await freshDb();
    try {
      const lines: string[] = [];
      const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l) };
      const e = join(out, 'e');
      expect(await runExport(['--out', e], db.sql, io, { knowledgeDir: fx.dir }), lines.join('\n')).toBe(0);
      const k2 = join(out, 'k2');
      expect(await runImport([e], other.sql, io, { knowledgeDir: k2 }), lines.join('\n')).toBe(0);
      expect(git(k2, 'rev-parse', 'HEAD')).toBe(head());
      expect(readFileSync(join(k2, fx.projectPath), 'utf8')).toBe(corrected);
      const fixing = git(fx.dir, 'log', '--format=%H', `--author=${OWNER_EMAIL}`, '-1', '--', fx.projectPath);
      expect(git(k2, 'log', '-1', '--format=%ae', fixing)).toBe(OWNER_EMAIL);
      const [ix] = await other.sql<{ text: string }[]>`SELECT text FROM knowledge_files WHERE path = ${fx.projectPath} AND section = 2`;
      expect(ix?.text).toBe(fixed);
    } finally {
      await other.drop();
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);

  it('forget redacts the feedback that copies a forgotten record, in the table and in the To check line', async () => {
    const said = 'FYI Lina told me she is moving to the Berlin office in January.';
    const quoting = await flagged({ kind: 'incorrect', target: fx.events.report, note: `Sam wrote "${said.toUpperCase()}" but that is a rumour.` });
    const naming = await flagged({ kind: 'missing', target: fx.events.report, q: 'Where is Lina moving?' });
    const other = await flagged({ kind: 'stale', target: fx.profiles.renamed, note: 'He is called Alex Martin now.' });
    expect(toCheckItems(readFileSync(join(fx.dir, 'MEMORY.md'), 'utf8')).join('\n')).toContain(said.toUpperCase());

    const r = await forget(db.sql, fx.gate, { kind: 'event', target: fx.events.report, channel: 'cli' },
      { notes: { dir: fx.dir, commit: (tx, paths, key) => enqueueKnowledgeCommit(tx, fx.dir, paths, key, 'forget: notes redacted') } });
    if (!r.ok) throw new Error(r.error);
    expect(r.counts.feedback).toBe(2);
    const after = await rows();
    expect(after.find((x) => x.id === quoting)).toMatchObject({ note: '[forgotten]', target: '[forgotten]', kind: 'incorrect' });
    expect(after.find((x) => x.id === naming)).toMatchObject({ target: '[forgotten]', query: 'Where is Lina moving?', note: null });
    expect(after.find((x) => x.id === other)).toMatchObject({ note: 'He is called Alex Martin now.', target: fx.profiles.renamed });
    const fragment = said.toLowerCase().slice(0, 40);
    for (const c of ['target', 'query', 'note', 'result'] as const) {
      const [n] = await db.sql.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM knowledge_feedback WHERE strpos(lower(${c}::text), $1) > 0
        OR strpos(lower(${c}::text), $2) > 0`, [fragment, fx.events.report]);
      expect(n?.n, c).toBe(0);
    }
    // The To check lines that showed it are redacted in the working tree; the commit goes through the queue.
    const memory = readFileSync(join(fx.dir, 'MEMORY.md'), 'utf8');
    expect(memory.toLowerCase()).not.toContain(fragment);
    expect(memory).not.toContain(fx.events.report);
    expect(toCheckItems(memory).filter((l) => l.startsWith('- ') || l === '[forgotten]')).toEqual(['[forgotten]', '[forgotten]',
      expect.stringContaining(`feedback ${other}`)]);
    expect(memory).toContain('## Now\n\n- Aurora ships in July'); // only the To check section is scanned in an index
    const jobs = await db.sql<{ payload: { paths: string[] } }[]>`SELECT payload FROM jobs WHERE task = 'knowledge.commit' AND status = 'queued'`;
    expect(jobs.flatMap((j) => j.payload.paths)).toContain('MEMORY.md');
  }, 60_000);

  it('without a repository, flags and corrections are refused and nothing is stored', async () => {
    const deps = { ...fx.deps(), knowledgeDir: null };
    const r = await routes(deps, request('POST', '/knowledge/feedback', { kind: 'stale', target: fx.profiles.renamed, note: 'x' }));
    expect(r?.kind === 'page' && r.body.includes(KNOWLEDGE_NOTICES['k_no_repo']?.text ?? '?')).toBe(true);
    const c = await routes(deps, request('POST', '/knowledge/correct', { path: fx.projectPath, section: '2', rev: fx.head, text: '## D' }));
    expect(c?.kind === 'page' && c.status === 409).toBe(true);
    expect(await rows()).toEqual([]);
    expect(head()).toBe(fx.head);
    expect(COMMIT_IDENTITY).toContain('user.email=sbrain@localhost'); // the default identity callers keep
  });
});
