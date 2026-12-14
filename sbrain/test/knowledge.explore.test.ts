// The Knowledge explorer (issue #103, part A: src/cockpit/web/knowledge/explore.ts) on the synthetic fixtures
// (test/support/knowledge-fixture.ts), through its route handler with a fake request: search is memory_search itself,
// grouped and filtered with the reader's place kept in every link; an entry opens its citations alongside with the
// original wording, author, source, time and context; conflicting dates are both visible and linked; a third-party
// report keeps its reporter; namesakes stay apart, a renamed profile shows both names, a mention-only profile is
// labelled; erased and unavailable evidence is labelled and its text never appears; empty, project-only and
// multilingual instances work. Browsing writes nothing. Runs only with SBRAIN_TEST_DATABASE_URL.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { KnowledgeDeps, KnowledgeRequest } from '../src/cockpit/web/knowledge/context.js';
import { renderRecordAside, routes } from '../src/cockpit/web/knowledge/explore.js';
import { stamp } from '../src/cockpit/web/knowledge/layout.js';
import { esc } from '../src/cockpit/web/html.js';
import { memorySearch } from '../src/gate/memory.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { buildKnowledgeFixture, FIXTURE_ZONE, type EmptyFixture, type MultilingualFixture, type ProjectOnlyFixture,
  type ReleaseFixture } from './support/knowledge-fixture.js';

/** The erased and the forgotten events' original texts (test/support/knowledge-fixture.ts): no page may show them. */
const ERASED_TEXTS = ['Personal: family appointment on Friday, I will be offline.', 'I plan to take two weeks off in January.',
  'family appointment on Friday', 'two weeks off in January'];

function request(path: string, params: Record<string, string> = {}): KnowledgeRequest {
  const url = new URL(`http://127.0.0.1:8792${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return { method: 'GET', path, url, body: null, csrf: 'csrf-token', deviceId: 'device', timeZone: FIXTURE_ZONE, notice: null };
}

/** Every page rendered by a test, so the erased-text check covers all of them. */
const rendered: string[] = [];

async function get(deps: KnowledgeDeps, path: string, params: Record<string, string> = {}, status = 200): Promise<string> {
  const r = await routes(deps, request(path, params));
  if (r === null || r.kind !== 'page') throw new Error(`no page for ${path}`);
  expect(r.status ?? 200).toBe(status);
  rendered.push(r.body);
  return r.body;
}

/** The hrefs of a page, unescaped, with their query parsed. */
function hrefs(body: string): URL[] {
  return [...body.matchAll(/href="([^"]+)"/g)].map((m) => (m[1] ?? '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"'))
    .filter((h) => h.startsWith('/')).map((h) => new URL(`http://x${h}`));
}

/** The text of the evidence aside (after the main column). */
function asideOf(body: string): string {
  const at = body.indexOf('<aside class="k-aside"');
  expect(at).toBeGreaterThan(0);
  return body.slice(at);
}

function mainOf(body: string): string {
  const at = body.indexOf('<aside class="k-aside"');
  return at < 0 ? body : body.slice(0, at);
}

describe.skipIf(!TEST_DB_URL)('knowledge explorer: the release example', () => {
  let db: FreshDb;
  let f: ReleaseFixture;
  let deps: KnowledgeDeps;
  beforeAll(async () => {
    db = await freshDb();
    f = await buildKnowledgeFixture(db.sql, { variant: 'release' });
    deps = f.deps();
  }, 60_000);
  afterAll(async () => {
    f?.cleanup();
    await db?.drop();
  });

  it('search is memory_search itself, grouped by kind, filtered, with the reader\'s place in every link', async () => {
    const q = 'Aurora release June July';
    const body = await get(deps, '/knowledge/search', { q });
    expect(body).toContain('Synthesized knowledge');
    expect(body).toContain('Claims');
    expect(body).toContain('Original records');
    // The same hits, in memory_search's own order, per group.
    const all = await memorySearch(db.sql, null, q, 10_000);
    const recordLinks = hrefs(body).filter((u) => u.pathname === '/knowledge/record').map((u) => u.searchParams.get('id'));
    const claimIds = all.filter((h) => h.type === 'claim').map((h) => h.id);
    expect(recordLinks.filter((id) => claimIds.includes(id ?? ''))).toEqual(claimIds.slice(0, 8));
    expect(claimIds).toContain(f.claims.current);
    expect(claimIds).not.toContain(f.claims.superseded);
    expect(recordLinks).toContain(f.events.proposedJune);
    expect(recordLinks).toContain(f.events.agreedJuly);
    const docLinks = hrefs(body).filter((u) => u.pathname === '/knowledge/doc').map((u) => u.searchParams.get('path'));
    expect(docLinks).toContain(f.projectPath);
    expect(docLinks).toContain(f.notePath);
    // Every result and facet link keeps the query.
    for (const u of hrefs(body).filter((x) => ['/knowledge/record', '/knowledge/doc'].includes(x.pathname))) expect(u.searchParams.get('q')).toBe(q);

    // Filters: scope, source, dates, claim status; each kept in the links of the filtered page.
    const scoped = await get(deps, '/knowledge/search', { q, scope: 'project:aurora' });
    const sLinks = hrefs(scoped).filter((u) => ['/knowledge/record', '/knowledge/doc'].includes(u.pathname));
    expect(sLinks.length).toBeGreaterThan(0);
    for (const u of sLinks) {
      expect(u.searchParams.get('scope')).toBe('project:aurora');
      expect(u.searchParams.get('q')).toBe(q);
      expect(u.searchParams.get('path') ?? '').not.toMatch(/^people\//);
    }
    const slack = await get(deps, '/knowledge/search', { q, source: 'slack-demo', kind: 'record' });
    const slackIds = hrefs(slack).filter((u) => u.pathname === '/knowledge/record').map((u) => u.searchParams.get('id'));
    expect(slackIds).toContain(f.events.agreedJuly);
    expect(slackIds).not.toContain(f.claims.current);
    expect(hrefs(slack).some((u) => u.pathname === '/knowledge/doc')).toBe(false);
    for (const u of hrefs(slack).filter((x) => x.pathname === '/knowledge/record')) {
      expect(u.searchParams.get('source')).toBe('slack-demo');
      expect(u.searchParams.get('kind')).toBe('record');
    }
    const dated = await get(deps, '/knowledge/search', { q, kind: 'record', from: '2026-12-01', to: '2026-12-31' });
    const datedIds = hrefs(dated).filter((u) => u.pathname === '/knowledge/record').map((u) => u.searchParams.get('id'));
    expect(datedIds).toContain(f.events.agreedJuly);
    expect(datedIds).not.toContain(f.events.proposedJune);
    expect(dated).toContain('value="2026-12-01"');
    const confirmed = await get(deps, '/knowledge/search', { q, status: 'confirmed' });
    const confIds = hrefs(confirmed).filter((u) => u.pathname === '/knowledge/record').map((u) => u.searchParams.get('id'));
    expect(confIds).toContain(f.claims.current);
    expect(confIds).not.toContain(f.claims.active);
    expect(confIds).not.toContain(f.events.agreedJuly);
    // A document kind narrows the synthesized knowledge to that kind.
    const people = await get(deps, '/knowledge/search', { q: 'Sam Rivera', kind: 'person' });
    const pPaths = hrefs(people).filter((u) => u.pathname === '/knowledge/doc').map((u) => u.searchParams.get('path'));
    expect(pPaths).toContain(f.profiles.samA);
    expect(pPaths).toContain(f.profiles.samB);
    expect(pPaths.every((p) => (p ?? '').startsWith('people/'))).toBe(true);
    // Facets list only values present (no telegram here), and an empty query explains the search.
    expect(body).not.toContain('telegram');
    expect(await get(deps, '/knowledge/search')).toContain('memory search');
  });

  it('the decision entry opens its citation alongside: original wording, author, source, time and context', async () => {
    const state = { q: 'release June', scope: 'project:aurora' };
    const body = await get(deps, '/knowledge/doc', { path: f.projectPath, cite: f.events.proposedJune, ...state });
    const main = mainOf(body);
    const aside = asideOf(body);
    expect(main).toContain('Release moved to June');
    expect(main).toContain('Release agreed for July');
    expect(main).toContain(`live (HEAD ${f.head.slice(0, 8)})`);
    expect(aside).toContain('Original record');
    expect(aside).toContain(esc('Proposal: we could move the Aurora release to June, if QA agrees.'));
    expect(aside).toContain('Sam Rivera');
    expect(aside).toContain('slack-demo');
    expect(aside).toContain(stamp(new Date('2026-11-18T09:30:00Z'), FIXTURE_ZONE));
    expect(aside).toContain('2026-11-18 10:30');
    expect(aside).toContain('https://example.test/slack/aurora/p2');
    // Context: the same conversation around it, in time order.
    const ctx = aside.slice(aside.indexOf('Surrounding context'));
    expect(ctx.length).toBeLessThan(aside.length);
    const before = ctx.indexOf(esc('Aurora QA status: two blockers left before the release.'));
    const self = ctx.indexOf(esc('Proposal: we could move the Aurora release to June'));
    const after = ctx.indexOf(esc('June might be tight, let us decide at the review.'));
    expect(before).toBeGreaterThan(0);
    expect(after).toBeGreaterThan(self);
    expect(self).toBeGreaterThan(before);
    // Citation links keep the reader's place (query and filters) and the entry; the cited one is marked.
    const cites = hrefs(main).filter((u) => u.pathname === '/knowledge/doc' && u.searchParams.get('cite'));
    expect(cites.map((u) => u.searchParams.get('cite'))).toEqual(expect.arrayContaining([f.events.proposedJune, f.events.agreedJuly]));
    for (const u of cites) {
      expect(u.searchParams.get('path')).toBe(f.projectPath);
      expect(u.searchParams.get('q')).toBe(state.q);
      expect(u.searchParams.get('scope')).toBe(state.scope);
      expect(u.hash).toMatch(/^#l\d+-\d+$/);
    }
    expect(main).toContain(`title="${f.events.proposedJune}" aria-current="true"`);
    // Links to history, recall, flag and correct, and the related entries (the note it links to, the topic linking here).
    const links = hrefs(main);
    expect(links.some((u) => u.pathname === '/knowledge/history' && u.searchParams.get('path') === f.projectPath)).toBe(true);
    expect(links.some((u) => u.pathname === '/knowledge/recall' && u.searchParams.get('q') === 'aurora')).toBe(true);
    expect(links.some((u) => u.pathname === '/knowledge/feedback/new' && u.searchParams.get('target') === `${f.projectPath}#2`
      && u.searchParams.get('rev') === f.head)).toBe(true);
    expect(links.some((u) => u.pathname === '/knowledge/correct' && u.searchParams.get('section') === '2')).toBe(true);
    expect(main).toContain('Related entries');
    expect(links.some((u) => u.pathname === '/knowledge/doc' && u.searchParams.get('path') === f.notePath)).toBe(true);
    expect(links.some((u) => u.pathname === '/knowledge/doc' && u.searchParams.get('path') === f.topicPath)).toBe(true);
    // The raw view shows the stored text exactly (escaped).
    const raw = await get(deps, '/knowledge/doc', { path: f.projectPath, raw: '1' });
    const blob = (await import('node:child_process')).execFileSync('git', ['-C', f.dir, 'show', `HEAD:${f.projectPath}`], { encoding: 'utf8' });
    expect(raw).toContain(`<pre class="k-raw">${esc(blob)}</pre>`);
  });

  it('conflicting dates: June proposed and July agreed are both visible, linked to each other and to their records', async () => {
    const june = await get(deps, '/knowledge/record', { id: f.events.proposedJune });
    expect(june).toContain(esc('Proposal: we could move the Aurora release to June, if QA agrees.'));
    // Cited by the decision, the profile, the archive, and the superseded claim (history).
    const juneCites = hrefs(june).filter((u) => u.pathname === '/knowledge/doc').map((u) => u.searchParams.get('path'));
    expect(juneCites).toEqual(expect.arrayContaining([f.projectPath, f.profiles.samA, f.archivePath]));
    expect(hrefs(june).some((u) => u.pathname === '/knowledge/record' && u.searchParams.get('id') === f.claims.superseded)).toBe(true);
    const july = await get(deps, '/knowledge/record', { id: f.events.agreedJuly });
    expect(july).toContain(esc('Agreed in today\'s review: the Aurora release ships in July, not June.'));
    expect(july).toContain('Alex Martin');
    const julyCites = hrefs(july).filter((u) => u.pathname === '/knowledge/doc').map((u) => u.searchParams.get('path'));
    expect(julyCites).toEqual(expect.arrayContaining([f.projectPath, f.notePath]));
    // The note records July and is reached from the project file; the project file is listed on the note.
    const note = await get(deps, '/knowledge/doc', { path: f.notePath });
    expect(note).toContain('July agreed as the Aurora release date; June was only a proposal');
    expect(hrefs(note).some((u) => u.pathname === '/knowledge/doc' && u.searchParams.get('path') === f.projectPath)).toBe(true);
    // The superseded claim shows its lineage with the owner's correction, which is current.
    const claim = await get(deps, '/knowledge/record', { id: f.claims.superseded });
    expect(claim).toContain('superseded');
    expect(claim).toContain('The Aurora release moves to June.');
    expect(claim).toContain('The Aurora release ships in July; June was only proposed.');
    expect(claim).toContain('Lineage');
    expect(claim).toContain(esc('move the Aurora release to June'));
    expect(hrefs(claim).some((u) => u.pathname === '/knowledge/record' && u.searchParams.get('id') === f.claims.current)).toBe(true);
    // At the first commit, the project file had June only: labelled as a revision, with a way back to live.
    const old = await get(deps, '/knowledge/doc', { path: f.projectPath, rev: f.commits.first });
    expect(old).toContain('Release moved to June');
    expect(old).not.toContain('Release agreed for July');
    expect(old).toContain(`revision ${f.commits.first.slice(0, 8)}`);
    expect(old).toContain('view live');
    // The revision travels with the citation links of that page.
    const oldCites = hrefs(old).filter((u) => u.searchParams.get('cite'));
    expect(oldCites.length).toBeGreaterThan(0);
    for (const u of oldCites) expect(u.searchParams.get('rev')).toBe(f.commits.first);
    // The rebuild candidate is labelled as such and never as live.
    const cand = await get(deps, '/knowledge/doc', { path: f.profiles.renamed, rev: f.candidate.head });
    expect(cand).toContain('rebuild candidate (not published)');
    expect(cand).toContain('Alex Martin');
    await get(deps, '/knowledge/doc', { path: f.projectPath, rev: 'no-such-revision' }).then(() => { throw new Error('expected 404'); },
      (e: { status?: number }) => expect(e.status).toBe(404));
  });

  it('a third-party report keeps its reporter, and the reporter resolves through the stored binding', async () => {
    const body = await get(deps, '/knowledge/doc', { path: f.profiles.subject, cite: f.events.report });
    const main = mainOf(body);
    expect(main).toContain('reported by Sam Rivera');
    expect(main).toContain('[indirect · Sam Rivera] Is moving to the Berlin office in January');
    const aside = asideOf(body);
    expect(aside).toContain(esc('FYI Lina told me she is moving to the Berlin office in January.'));
    const persons = hrefs(aside).filter((u) => u.pathname === '/knowledge/person').map((u) => u.searchParams.get('path'));
    expect(persons).toContain(f.profiles.reporter);
    expect(persons).not.toContain(f.profiles.samB);
    // The relationship file shows its observed / reported / inferred entries as written, between the two profiles.
    const pair = await get(deps, '/knowledge/doc', { path: f.pairPath });
    expect(pair).toContain('Sam Rivera reports that Lina Park is moving to the Berlin office.');
    for (const k of ['observed', 'reported', 'inferred']) expect(pair).toContain(`>${k}</span>`);
    expect(pair).toContain('an unordered pair');
    // The profile lists its relationship record.
    expect(hrefs(main).some((u) => u.pathname === '/knowledge/doc' && u.searchParams.get('path') === f.pairPath)).toBe(true);
  });

  it('identity: namesakes stay separate, a renamed profile shows both names, linked accounts and merges, a mention-only profile', async () => {
    const samA = await get(deps, '/knowledge/person', { path: f.profiles.samA });
    expect(samA).toContain('Same name, different profile');
    expect(samA).toContain('A shared name is not evidence of identity');
    expect(samA).toContain('U0SAMRIV');
    const namesakeLinks = hrefs(samA).filter((u) => u.pathname === '/knowledge/person').map((u) => u.searchParams.get('path'));
    expect(namesakeLinks).toContain(f.profiles.samB);
    expect(samA).toContain('a different account');
    // The namesake's record is not among samA's: records come through the binding, never the name.
    const recordsA = samA.slice(samA.indexOf('Records from the linked accounts'));
    expect(recordsA).not.toContain('quarterly VAT summary');
    expect(recordsA).toContain(esc('Proposal: we could move the Aurora release to June, if QA agrees.'));
    const samADoc = await get(deps, '/knowledge/doc', { path: f.profiles.samA });
    expect(samADoc).toContain('same name, different profile');
    expect(hrefs(samADoc).some((u) => u.pathname === '/knowledge/person' && u.searchParams.get('path') === f.profiles.samB)).toBe(true);
    const samB = await get(deps, '/knowledge/person', { path: f.profiles.samB });
    expect(hrefs(samB).filter((u) => u.pathname === '/knowledge/person').map((u) => u.searchParams.get('path'))).toContain(f.profiles.samA);
    expect(samB.slice(samB.indexOf('Records from the linked accounts'))).toContain('quarterly VAT summary');

    const renamed = await get(deps, '/knowledge/person', { path: f.profiles.renamed });
    expect(renamed).toContain('The profile\'s title differs from the account\'s current name.');
    expect(renamed).toContain('<strong>Alex Moreau</strong>');
    expect(renamed).toContain('<strong>Alex Martin</strong>');

    const linked = await get(deps, '/knowledge/person', { path: f.profiles.linked });
    expect(linked).toContain('Linked accounts <span class="meta">2</span>');
    expect(linked).toContain('U0LINAPK');
    expect(linked).toContain('15555550142@s.whatsapp.net');
    expect(linked).toContain('Records merged into it');
    expect(linked).toContain('+15555550142');
    expect(linked).not.toContain('title differs');
    const linkedDoc = await get(deps, '/knowledge/doc', { path: f.profiles.linked });
    expect(linkedDoc).toContain('2 linked accounts');

    const mention = await get(deps, '/knowledge/person', { path: f.profiles.mentionOnly });
    expect(mention).toContain('known only through mentions');
    expect(mention).toContain('cannot select a sender or recipient');
    expect(mention).not.toContain('Linked accounts');
    expect(hrefs(mention).some((u) => u.pathname === '/knowledge/record' && u.searchParams.get('id') === f.events.mention)).toBe(true);
    const mentionDoc = await get(deps, '/knowledge/doc', { path: f.profiles.mentionOnly });
    expect(mentionDoc).toContain('known only through mentions');
    // Browsing people labels them the same way.
    const browse = await get(deps, '/knowledge/browse', { kind: 'person' });
    expect(browse).toContain('known only through mentions');
    expect(browse).toContain('2 linked accounts');
    expect((browse.match(/>Sam Rivera</g) ?? []).length).toBe(2);
  });

  it('erased, forgotten and unavailable evidence is labelled, its text never shown; a compact citation says more ids exist', async () => {
    const doc = await get(deps, '/knowledge/doc', { path: f.profiles.samA });
    expect(doc).toContain('2 more ids in the source file');
    expect(doc).toContain(`k-cite-erased" data-k-item title="${f.events.erased}"`);
    expect(doc).toContain(`k-cite-erased" data-k-item title="${f.events.forgotten}"`);
    expect(doc).toContain(`k-cite-unavailable" data-k-item title="${f.unavailableId}"`);
    for (const id of [f.events.erased, f.events.forgotten]) {
      const aside = asideOf(await get(deps, '/knowledge/doc', { path: f.profiles.samA, cite: id }));
      expect(aside).toContain('Erased evidence: the original was deleted on the owner&#39;s request.');
      expect(aside).not.toContain('Original wording');
      // Closing the aside returns to the line that cites it.
      expect(hrefs(aside).some((u) => u.searchParams.get('path') === f.profiles.samA && !u.searchParams.get('cite') && /^#l2-\d+$/.test(u.hash))).toBe(true);
      const page = await get(deps, '/knowledge/record', { id });
      expect(page).toContain('Erased evidence');
      // Who still cites it.
      expect(hrefs(page).some((u) => u.searchParams.get('path') === f.profiles.samA)).toBe(true);
    }
    const unav = asideOf(await get(deps, '/knowledge/doc', { path: f.profiles.samA, cite: f.unavailableId }));
    expect(unav).toContain('Not available in this instance');
    expect(await get(deps, '/knowledge/record', { id: f.unavailableId })).toContain('Not available in this instance');
    expect(await renderRecordAside(deps, 'no-such-thing', FIXTURE_ZONE, {})).toContain('Not available in this instance');
    // A neighbour that was erased shows as erased in another record's context, without its text.
    const dmCtx = await get(deps, '/knowledge/record', { id: f.events.report });
    expect(dmCtx).toContain('text not shown');
    // Search never surfaces them.
    for (const q of ['family appointment Friday offline', 'two weeks off January']) {
      const s = await get(deps, '/knowledge/search', { q, kind: 'record' });
      const ids = hrefs(s).filter((u) => u.pathname === '/knowledge/record').map((u) => u.searchParams.get('id'));
      expect(ids).not.toContain(f.events.erased);
      expect(ids).not.toContain(f.events.forgotten);
    }
  });

  it('journal entries carry their state, records and messages render, overview and browse start from the data', async () => {
    const j = await get(deps, '/knowledge/doc', { path: f.journalPath });
    expect(j).toContain('archived');
    expect(j).toContain('active through 2026-12-12');
    expect(j).toContain('open (in fresh context)');
    expect(j).toContain('Lina attend son badge pour le bureau de Berlin.');
    const msg = await get(deps, '/knowledge/record', { id: f.thread.messageIds[0] ?? '' });
    expect(msg).toContain('Conversation message');
    expect(msg).toContain('When does the Aurora release ship, June or July?');
    expect(msg).toContain(esc('July: Alex confirmed it at the 2 December review; June was only Sam\'s proposal.'));
    const section = await get(deps, '/knowledge/record', { id: `${f.projectPath}#2` });
    expect(section).toContain('File section');
    const home = await get(deps, '/knowledge');
    expect(home).toContain('Start here');
    expect(home).toContain('Core files');
    expect(home).toContain('Recently changed people and topics');
    expect(home).toContain('owner edit');
    expect(home).toContain('People <span class="meta">5</span>');
    expect(home).toContain('Relationships');
    expect(home).not.toContain('Research');
    expect(hrefs(home).some((u) => u.pathname === '/knowledge/doc' && u.searchParams.get('path') === f.projectPath)).toBe(true);
    const kinds = await get(deps, '/knowledge/browse');
    expect(kinds).toContain('Journal');
    const proj = await get(deps, '/knowledge/browse', { scope: 'project:aurora', kind: 'note' });
    expect(proj).toContain(f.notePath);
    expect(await routes(deps, { ...request('/knowledge/doc'), method: 'POST' })).toBeNull();
    expect(await routes(deps, request('/knowledge/relations', { path: f.profiles.samA }))).toBeNull();
  });

  it('browsing writes nothing: rows, recall state, jobs, the index and the repository HEAD are unchanged', async () => {
    const snapshot = async () => db.sql`
      SELECT (SELECT count(*) FROM messages)::int AS messages, (SELECT count(*) FROM runs)::int AS runs,
             (SELECT count(*) FROM jobs)::int AS jobs, (SELECT count(*) FROM threads)::int AS threads,
             (SELECT count(*) FROM knowledge_files)::int AS files, (SELECT head FROM knowledge_index) AS head,
             (SELECT coalesce(sum(use_count), 0)::int FROM claims) AS uses, (SELECT count(*) FROM audit_log)::int AS audit,
             (SELECT count(*) FROM events)::int AS events`;
    const before = await snapshot();
    const head = (await import('node:child_process')).execFileSync('git', ['-C', f.dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    await get(deps, '/knowledge');
    await get(deps, '/knowledge/search', { q: 'Aurora June July Lina' });
    await get(deps, '/knowledge/doc', { path: f.projectPath, cite: f.events.agreedJuly });
    await get(deps, '/knowledge/person', { path: f.profiles.linked });
    await get(deps, '/knowledge/record', { id: f.claims.current });
    expect(await snapshot()).toEqual(before);
    expect((await import('node:child_process')).execFileSync('git', ['-C', f.dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' })).toBe(head);
    // No page rendered by this file shows an erased record's text.
    for (const body of rendered) for (const t of ERASED_TEXTS) expect(body).not.toContain(esc(t));
  });
});

describe.skipIf(!TEST_DB_URL)('knowledge explorer: empty, project-only and multilingual instances', () => {
  const dbs: FreshDb[] = [];
  const cleanups: (() => void)[] = [];
  afterAll(async () => {
    for (const c of cleanups) c();
    for (const d of dbs) await d.drop();
  }, 60_000);
  async function build<V extends 'empty' | 'project-only' | 'multilingual'>(variant: V) {
    const db = await freshDb();
    dbs.push(db);
    const fx = await buildKnowledgeFixture(db.sql, { variant });
    cleanups.push(() => fx.cleanup());
    return fx;
  }

  it('an empty instance gives a starting point: the core files and how memory gets here', async () => {
    const f = await build('empty') as EmptyFixture;
    const deps = f.deps();
    const home = await get(deps, '/knowledge');
    expect(home).toContain('No records imported yet');
    expect(home).toContain('How memory gets here');
    expect(home).toContain('Core files');
    expect(hrefs(home).some((u) => u.pathname === '/knowledge/doc' && u.searchParams.get('path') === 'MEMORY.md')).toBe(true);
    expect(await get(deps, '/knowledge/browse')).toContain('Core files');
    expect(await get(deps, '/knowledge/search', { q: 'zzqx nonexistentword' })).toContain('No result');
    expect(await get(deps, '/knowledge/doc', { path: 'people/nobody.md' }, 404)).toContain('No such document');
    // Without any index at all, the start page still explains itself.
    await f.sql`DELETE FROM knowledge_files`;
    const bare = await get({ ...deps, knowledgeDir: null }, '/knowledge');
    expect(bare).toContain('Nothing indexed yet');
  }, 60_000);

  it('a project-only instance browses its project and searches it', async () => {
    const f = await build('project-only') as ProjectOnlyFixture;
    const deps = f.deps();
    const home = await get(deps, '/knowledge');
    expect(home).toContain('Projects');
    expect(home).toContain('Session notes');
    expect(home).not.toContain('Core files');
    expect(hrefs(home).some((u) => u.pathname === '/knowledge/doc' && u.searchParams.get('path') === f.projectPath)).toBe(true);
    const browse = await get(deps, '/knowledge/browse', { scope: 'project:harbor' });
    expect(browse).toContain('Projects');
    const notes = await get(deps, '/knowledge/browse', { kind: 'note' });
    expect(notes).toContain(f.notePath);
    const doc = await get(deps, '/knowledge/doc', { path: f.projectPath, cite: f.events[1] ?? '' });
    expect(asideOf(doc)).toContain('Decision: Harbor streams the import in chunks instead of loading whole files.');
    expect(asideOf(doc)).toContain('github-demo');
    const s = await get(deps, '/knowledge/search', { q: 'Harbor import chunks' });
    expect(s).toContain('Synthesized knowledge');
    expect(s).toContain('Original records');
    expect(s).toContain('project:harbor');
  }, 60_000);

  it('multilingual text and non-Latin scripts render exactly (escaped); same display names stay apart; two spellings, one person', async () => {
    const f = await build('multilingual') as MultilingualFixture;
    const deps = f.deps();
    const topic = await get(deps, '/knowledge/doc', { path: f.topicPath });
    expect(topic).toContain(esc(f.quotes.japanese));
    expect(topic).toContain(esc(f.quotes.greek));
    expect(topic).toContain('Lancement repoussé à juin (June), confirmé par Zoé');
    expect(topic).toContain('<h1>Lancement du site</h1>');
    const fr = await get(deps, '/knowledge/record', { id: f.events.juin });
    expect(fr).toContain(esc(f.quotes.french));
    expect(fr).toContain('Zoé Dubois');
    expect(await get(deps, '/knowledge/record', { id: f.events.japanese })).toContain(esc(`${f.quotes.japanese} (June)`));
    expect(await get(deps, '/knowledge/record', { id: f.events.greek })).toContain('Ελένη Παππά');
    const claim = await get(deps, '/knowledge/record', { id: f.claim });
    expect(claim).toContain('Le lancement du site est prévu en juin.');
    // Interface text stays English.
    expect(claim).toContain('Evidence');
    // Two people called "Camille" on two apps: separate profiles, the other one named as a namesake account.
    const durand = await get(deps, '/knowledge/person', { path: f.profiles.camilleDurand });
    expect(durand).toContain('Same name, different profile');
    expect(durand).toContain('same account name');
    expect(hrefs(durand).filter((u) => u.pathname === '/knowledge/person').map((u) => u.searchParams.get('path'))).toContain(f.profiles.camilleRoux);
    expect(durand.slice(durand.indexOf('Records from the linked accounts'))).not.toContain('London');
    // Zoé and Zoe: one profile, two bindings, no rename notice; 佐藤 健 (Ken) matches its account's name.
    const zoe = await get(deps, '/knowledge/person', { path: f.profiles.zoe });
    expect(zoe).toContain('Linked accounts <span class="meta">2</span>');
    expect(zoe).toContain('Zoé Dubois');
    expect(zoe).toContain('Zoe Dubois');
    expect(zoe).not.toContain('title differs');
    const ken = await get(deps, '/knowledge/person', { path: f.profiles.ken });
    expect(ken).toContain('佐藤 健 (Ken)');
    expect(ken).not.toContain('title differs');
    // Search finds the French claim and the accented profile from the plain spelling.
    const s = await get(deps, '/knowledge/search', { q: 'Zoe juin' });
    expect(hrefs(s).some((u) => u.pathname === '/knowledge/doc' && u.searchParams.get('path') === f.profiles.zoe)).toBe(true);
    expect(hrefs(s).some((u) => u.pathname === '/knowledge/record' && u.searchParams.get('id') === f.claim)).toBe(true);
    for (const body of rendered) for (const t of ERASED_TEXTS) expect(body).not.toContain(esc(t));
  }, 60_000);
});
