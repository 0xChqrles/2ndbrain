// The Knowledge section end to end over HTTP (issue #103): the web cockpit's own server (createWebServer, as
// `sbrain cockpit web` and serve start it) with a paired device and no worker at all, on the synthetic fixtures
// (test/support/knowledge-fixture.ts). The release example is walked the way the owner would: search for the project,
// open the decision, open its citation alongside, follow it to the original discussion, run the same question in the
// recall inspector, with the reader's place (query, filters, revision, page) kept in every link along the way. Every
// knowledge page carries the CSP and no inline script or style; every GET leaves the database and the repository as
// they were; the pages are usable from the keyboard and lay out for mobile and desktop; empty, project-only and
// multilingual instances render every top-level view; a correction then the same recall check shows the change.
// Runs only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPairingCode } from '../src/cockpit/web/auth.js';
import { esc } from '../src/cockpit/web/html.js';
import { CSP, createWebServer } from '../src/cockpit/web/server.js';
import { splitSections } from '../src/orch/knowledge.js';
import { turnRecall } from '../src/orch/recall.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { buildKnowledgeFixture, FIXTURE_NOW, FIXTURE_ZONE, type KnowledgeFixture, type KnowledgeVariant,
  type ReleaseFixture } from './support/knowledge-fixture.js';

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }

/** A web cockpit on a fixture: createWebServer only (no orch, no proxy, no connector), and one paired device. */
interface Cockpit {
  get(path: string): Promise<Res>;
  post(path: string, form: Record<string, string>): Promise<Res>;
  csrf: string;
  stop(): Promise<void>;
}

async function cockpitOn(f: KnowledgeFixture): Promise<Cockpit> {
  const server = createWebServer({ sql: f.sql, gate: f.gate, now: () => f.now, haltSentinel: join(f.root, 'halt', 'HALT'),
    knowledgeDir: f.dir, dataDir: f.dataDir });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  let cookie = '';
  const call = (method: string, path: string, form: Record<string, string> | null): Promise<Res> => {
    const body = form ? new URLSearchParams(form).toString() : null;
    const headers: Record<string, string> = {};
    if (cookie) headers['Cookie'] = `sb_dev=${cookie}`;
    if (method === 'POST') headers['Origin'] = `http://127.0.0.1:${port}`;
    if (body !== null) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    return new Promise((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        let b = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => { b += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
      });
      r.on('error', reject);
      if (body !== null) r.write(body);
      r.end();
    });
  };
  const { code } = await createPairingCode(f.sql, f.now);
  const paired = await call('POST', '/pair', { code, name: 'laptop' });
  expect(paired.status).toBe(303);
  cookie = /sb_dev=([A-Za-z0-9_-]{43})/.exec(String(paired.headers['set-cookie']))?.[1] ?? '';
  expect(cookie).not.toBe('');
  const [d] = await f.sql<{ csrf_token: string }[]>`SELECT csrf_token FROM web_devices ORDER BY created_at DESC LIMIT 1`;
  const csrf = d?.csrf_token ?? '';
  return {
    get: (path) => call('GET', path, null),
    post: (path, form) => call('POST', path, { ...form, _csrf: csrf }),
    csrf,
    stop: () => new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    }),
  };
}

/** A query string from params (empty values dropped). */
function qs(path: string, params: Record<string, string> = {}): string {
  const u = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== ''));
  const s = u.toString();
  return s ? `${path}?${s}` : path;
}

/** The in-cockpit hrefs of a page, unescaped and parsed. */
function hrefs(body: string): URL[] {
  return [...body.matchAll(/href="([^"]+)"/g)].map((m) => (m[1] ?? '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"'))
    .filter((h) => h.startsWith('/')).map((h) => new URL(`http://x${h}`));
}

/** The path and query of a parsed href, for the next request (the fragment stays in the browser). */
const target = (u: URL): string => `${u.pathname}${u.search}`;

function mainOf(body: string): string {
  const at = body.indexOf('<aside class="k-aside"');
  return at < 0 ? body : body.slice(0, at);
}
function asideOf(body: string): string {
  const at = body.indexOf('<aside class="k-aside"');
  expect(at).toBeGreaterThan(0);
  return body.slice(at);
}

/** The reader's place carried by a link: every key of `state` with the same value. */
function expectCarries(u: URL, state: Record<string, string>, what: string): void {
  for (const [k, v] of Object.entries(state)) expect(u.searchParams.get(k), `${what}: ${k} in ${target(u)}`).toBe(v);
}

/** What any knowledge page must be: the CSP, no inline script or style, the Knowledge entry marked, the chrome usable. */
function expectSoundPage(r: Res, path: string): void {
  expect(r.headers['content-security-policy'], path).toBe(CSP);
  expect(String(r.headers['content-type']), path).toMatch(/^text\/html/);
  expect(r.body, path).not.toContain(' style=');
  expect(r.body, path).not.toMatch(/\sstyle=|<style|\son[a-z]+=/i);
  expect(r.body, path).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
  expect(r.body, path).toContain('<a href="/knowledge" aria-current="page">Knowledge</a>');
  // Keyboard: the skip link reaches the main column, the search box is a labelled, focusable field.
  expect(r.body, path).toContain('<a class="k-skip" href="#k-main">Skip to content</a>');
  expect(r.body, path).toContain('id="k-main"');
  expect(r.body, path).toMatch(/<label class="k-sr" for="k-q">[^<]+<\/label><input id="k-q" type="search"/);
  expect(r.body, path).toContain('data-k-search');
  expectLabelledControls(r.body, path);
}

/** Every visible form control has a label: `<label for=id>`, an enclosing `<label>`, or aria-label. */
function expectLabelledControls(body: string, path: string): void {
  for (const m of body.matchAll(/<(input|textarea|select)\b([^>]*)>/gi)) {
    const attrs = m[2] ?? '';
    const type = /\btype="([^"]+)"/i.exec(attrs)?.[1]?.toLowerCase() ?? (m[1]?.toLowerCase() === 'input' ? 'text' : m[1] ?? '');
    if (['hidden', 'submit', 'button', 'reset', 'image'].includes(type)) continue;
    if (/\baria-label(ledby)?="/i.test(attrs)) continue;
    const id = /\bid="([^"]+)"/i.exec(attrs)?.[1];
    if (id && body.includes(`for="${id}"`)) continue;
    const before = body.slice(0, m.index);
    const open = before.lastIndexOf('<label');
    expect(open > before.lastIndexOf('</label>'), `${path}: unlabelled <${m[1]}${attrs}>`).toBe(true);
  }
}

describe.skipIf(!TEST_DB_URL)('knowledge section over HTTP: the release example, workers stopped', () => {
  let db: FreshDb;
  let f: ReleaseFixture;
  let web: Cockpit;
  /** Every knowledge page fetched, for the page-wide checks. */
  const seen = new Map<string, Res>();
  const page = async (path: string, status = 200): Promise<Res> => {
    const r = await web.get(path);
    expect(r.status, path).toBe(status);
    expectSoundPage(r, path);
    seen.set(path, r);
    return r;
  };

  beforeAll(async () => {
    db = await freshDb();
    f = await buildKnowledgeFixture(db.sql, { variant: 'release' });
    web = await cockpitOn(f);
  }, 60_000);
  afterAll(async () => {
    await web?.stop();
    f?.cleanup();
    await db?.drop();
  }, 30_000);

  const git = (...args: string[]): string => execFileSync('git', ['-C', f.dir, ...args], { encoding: 'utf8' }).trim();

  /** Everything a GET could touch, by value: every table of the schema, the repository and the data directory. */
  async function snapshot(): Promise<string> {
    const tables = await db.sql<{ t: string }[]>`
      SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename COLLATE "C"`;
    const rows: Record<string, string | null> = {};
    for (const { t } of tables) {
      const [r] = await db.sql<{ h: string | null }[]>`
        SELECT md5(string_agg(x::text, E'\\n' ORDER BY x::text)) AS h FROM ${db.sql(t)} x`;
      rows[t] = r?.h ?? null;
    }
    const temp = await db.sql`SELECT count(*)::int AS n FROM pg_class WHERE relpersistence = 't'`;
    const listing = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
    return JSON.stringify({ rows, temp, head: git('rev-parse', 'HEAD'), status: git('status', '--porcelain'), refs: git('for-each-ref'),
      worktrees: git('worktree', 'list', '--porcelain'), data: listing(f.dataDir), candidate: git('-C', f.candidate.wt, 'rev-parse', 'HEAD') });
  }
  let before = '';

  it('the Knowledge entry is in the cockpit navigation, and the section has its stylesheet for mobile and desktop', async () => {
    before = await snapshot();
    const inbox = await web.get('/');
    expect(inbox.status).toBe(200);
    expect(inbox.body).toContain('<a href="/knowledge">Knowledge</a>');
    const css = await web.get('/app.css');
    expect(css.status).toBe(200);
    expect(css.body).toContain('.k-layout');
    expect(css.body).toContain('.k-layout.k-with-aside');
    expect(css.body).toMatch(/@media \(min-width: [0-9.]+rem\) \{ \.k-layout\.k-with-aside \{ display: grid;/);
    const js = await web.get('/app.js');
    expect(js.body).toContain('data-k-item');
    expect(js.body).toContain('data-k-search');
    const home = await page('/knowledge');
    expect(home.body).toContain('class="k-layout"');
  }, 30_000);

  it('search → decision → citation alongside → original discussion → the same question in the recall inspector, keeping the place', async () => {
    const q = 'Aurora release June';
    const state = { q, scope: 'project:aurora' };

    // 1. Search for the project, filtered to its scope: the project file is a synthesized hit; its link keeps the place.
    const search = await page(qs('/knowledge/search', state));
    expect(search.body).toContain('Synthesized knowledge');
    const hit = hrefs(search.body).find((u) => u.pathname === '/knowledge/doc' && u.searchParams.get('path') === f.projectPath);
    expect(hit, 'project hit').toBeDefined();
    expectCarries(hit as URL, state, 'search hit');
    expect(search.body).toMatch(/<a [^>]*data-k-item[^>]*>|<a href="[^"]*" data-k-item/);
    const recallLink = hrefs(search.body).find((u) => u.pathname === '/knowledge/recall');
    expect(recallLink?.searchParams.get('q')).toBe(q);

    // 2. Open the decision: both dates are on the entry; each citation link keeps the place and the entry.
    const doc = await page(target(hit as URL));
    expect(mainOf(doc.body)).toContain('Release moved to June');
    expect(mainOf(doc.body)).toContain('Release agreed for July');
    expect(doc.body).toContain('class="k-layout"');
    const cite = hrefs(mainOf(doc.body)).find((u) => u.pathname === '/knowledge/doc' && u.searchParams.get('cite') === f.events.proposedJune);
    expect(cite, 'citation link').toBeDefined();
    expectCarries(cite as URL, { ...state, path: f.projectPath }, 'citation');

    // 3. Open the citation alongside: the two-pane layout, the original wording, author, source and time in the zone.
    const opened = await page(target(cite as URL));
    expect(opened.body).toContain('class="k-layout k-with-aside"');
    const aside = asideOf(opened.body);
    expect(aside).toContain('Original record');
    expect(aside).toContain(esc('Proposal: we could move the Aurora release to June, if QA agrees.'));
    expect(aside).toContain('Sam Rivera');
    expect(aside).toContain('slack-demo');
    expect(aside).toContain('2026-11-18 10:30'); // 09:30 UTC in Europe/Paris
    expect(mainOf(opened.body)).toContain('Release moved to June'); // the entry stays in place
    const close = hrefs(aside).find((u) => u.pathname === '/knowledge/doc' && !u.searchParams.get('cite'));
    expectCarries(close as URL, { ...state, path: f.projectPath }, 'close');
    const full = hrefs(aside).find((u) => u.pathname === '/knowledge/record' && u.searchParams.get('id') === f.events.proposedJune);
    expect(full, 'full record link').toBeDefined();
    expectCarries(full as URL, state, 'full record');

    // 4. Follow it to the original discussion: the same conversation around the message, in time order.
    const record = await page(target(full as URL));
    const ctx = record.body.slice(record.body.indexOf('Surrounding context'));
    const prior = ctx.indexOf(esc('Aurora QA status: two blockers left before the release.'));
    const self = ctx.indexOf(esc('Proposal: we could move the Aurora release to June'));
    const later = ctx.indexOf(esc('June might be tight, let us decide at the review.'));
    expect(prior).toBeGreaterThan(0);
    expect(self).toBeGreaterThan(prior);
    expect(later).toBeGreaterThan(self);
    const neighbours = hrefs(ctx).filter((u) => u.pathname === '/knowledge/record');
    expect(neighbours.length).toBeGreaterThan(0);
    for (const u of neighbours) expectCarries(u, state, 'neighbour');
    expect(record.body).toMatch(/<a href="\/knowledge\/record\?[^"]*" data-k-item>/);
    // The section's own navigation carries the place too: its Recall inspector entry asks the same question.
    const nav = hrefs(record.body.slice(record.body.indexOf('<nav class="k-nav"'))).find((u) => u.pathname === '/knowledge/recall');
    expectCarries(nav as URL, state, 'nav recall');

    // 5. The same question in the recall inspector: the agents' own turnRecall gives the ids and block shown.
    const inspector = await page(target(nav as URL));
    const direct = await turnRecall(db.sql, { threadId: randomUUID(), messageId: randomUUID(), agentId: 'main', domain: 'synthetic',
      text: q, pack: [], clock: { now: FIXTURE_NOW, zone: FIXTURE_ZONE } });
    expect(direct.ids.length).toBeGreaterThan(0);
    expect(inspector.body).toContain(`<pre class="k-ri-block">${esc(direct.block)}</pre>`);
    expect(inspector.body).toContain('simulation');
    for (const u of hrefs(mainOf(inspector.body)).filter((x) => x.pathname === '/knowledge/doc' || x.pathname === '/knowledge/record')) {
      expect(u.searchParams.get('q'), target(u)).toBe(q);
    }
  }, 30_000);

  it('a revision and a page offset travel with the links too', async () => {
    // The project file at its first commit: June only, labelled; citations and the aside keep the revision.
    const state = { q: 'release', rev: f.commits.first };
    const old = await page(qs('/knowledge/doc', { path: f.projectPath, ...state }));
    expect(old.body).toContain(`revision ${f.commits.first.slice(0, 8)}`);
    expect(old.body).not.toContain('Release agreed for July');
    const cite = hrefs(mainOf(old.body)).find((u) => u.searchParams.get('cite') === f.events.proposedJune);
    expectCarries(cite as URL, { ...state, path: f.projectPath }, 'revision citation');
    const opened = await page(target(cite as URL));
    for (const u of hrefs(asideOf(opened.body)).filter((x) => x.pathname.startsWith('/knowledge'))) {
      expect(u.searchParams.get('rev'), target(u)).toBe(f.commits.first);
      expect(u.searchParams.get('q'), target(u)).toBe('release');
    }
    // A page of one result group: its hits and the next/previous page keep the query, the group and the filters.
    const paged = { q: 'Aurora', kind: 'record', offset: '0' };
    const results = await page(qs('/knowledge/search', paged));
    const records = hrefs(mainOf(results.body)).filter((u) => u.pathname === '/knowledge/record');
    expect(records.length).toBeGreaterThan(0);
    for (const u of records) expectCarries(u, paged, 'paged hit');
    const rec = await page(target(records[0] as URL));
    const nav = hrefs(rec.body.slice(rec.body.indexOf('<nav class="k-nav"'), rec.body.indexOf('</nav>', rec.body.indexOf('<nav class="k-nav"'))));
    // People, Journal and Library name a kind of document themselves; the rest of the place still travels with them.
    for (const u of nav) expectCarries(u, u.pathname === '/knowledge/browse' ? { q: paged.q, offset: paged.offset } : paged, 'nav after paging');
  }, 30_000);

  it('history, relations (list and graph), timeline, person, browse, candidate and feedback all render soundly', async () => {
    const graph = await page(qs('/knowledge/relations', { path: f.profiles.samA, view: 'graph', q: 'Sam' }));
    expect(graph.body).toContain('<svg');
    const edge = hrefs(graph.body).find((u) => u.pathname === '/knowledge/relations' && u.searchParams.get('view') !== 'graph');
    expect(edge, 'graph edge to the list').toBeDefined();
    expect(edge?.searchParams.get('q')).toBe('Sam');
    const list = await page(target(edge as URL));
    expect(list.body).not.toContain('<svg');
    for (const path of [
      qs('/knowledge/history', { path: f.projectPath }),
      qs('/knowledge/history', { path: f.projectPath, a: f.commits.first, b: f.commits.second, diff: '1' }),
      qs('/knowledge/timeline', { path: f.projectPath }),
      qs('/knowledge/timeline'),
      qs('/knowledge/person', { path: f.profiles.samA }),
      qs('/knowledge/person', { path: f.profiles.renamed }),
      qs('/knowledge/browse'),
      qs('/knowledge/browse', { kind: 'person' }),
      qs('/knowledge/candidate'),
      qs('/knowledge/relations'),
      qs('/knowledge/recall', { thread: f.thread.id }),
      qs('/knowledge/recall', { q: 'Aurora', rev: f.commits.first, compare: 'candidate' }),
      qs('/knowledge/feedback'),
      qs('/knowledge/feedback/new', { target: `${f.projectPath}#2`, rev: f.head }),
      qs('/knowledge/feedback/new', { kind: 'identity', target: f.profiles.samB }),
      qs('/knowledge/correct', { path: f.projectPath, section: '2', rev: f.head }),
      qs('/knowledge/correct', { claim: f.claims.current }),
      qs('/knowledge/doc', { path: f.profiles.samA, raw: '1' }),
      qs('/knowledge/record', { id: f.events.erased }),
      qs('/knowledge/record', { id: f.unavailableId }),
    ]) await page(path);
    // Forms carry the device's form token and labels (checked by expectSoundPage).
    expect(seen.get(qs('/knowledge/correct', { path: f.projectPath, section: '2', rev: f.head }))?.body).toContain(`name="_csrf" value="${web.csrf}"`);
  }, 30_000);

  it('every GET above left the database, the repository and the data directory unchanged', async () => {
    expect(seen.size).toBeGreaterThan(20);
    expect(await snapshot()).toBe(before);
  }, 30_000);

  it('a correction, then the same recall check, shows the change', async () => {
    const q = 'When does the Aurora release ship, June or July?';
    const ask = await page(qs('/knowledge/recall', { q }));
    expect(ask.body).toContain(esc('Release moved to June'));
    const section = splitSections(git('show', `HEAD:${f.projectPath}`)).find((s) => s.section === 2)?.text ?? '';
    expect(section).toContain('Release moved to June');
    const fixed = section.replace('Release moved to June', 'June proposed for the release, never decided');
    const posted = await web.post('/knowledge/correct', { path: f.projectPath, section: '2', rev: f.head, text: fixed, q,
      note: 'June was only a proposal.' });
    expect(posted.status).toBe(303);
    const item = new URL(`http://x${String(posted.headers['location'])}`);
    expect(item.pathname).toBe('/knowledge/feedback/item');
    expect(item.searchParams.get('n')).toBe('k_corrected');
    const done = await page(target(item));
    expect(done.body).toContain('Correction applied and committed as your edit');
    const repeat = hrefs(done.body).find((u) => u.pathname === '/knowledge/recall' && u.searchParams.get('q') === q);
    expect(repeat, 'repeat the recall check').toBeDefined();
    const again = await page(target(repeat as URL));
    expect(again.body).toContain(esc('June proposed for the release, never decided'));
    expect(again.body).not.toContain(esc('Release moved to June'));
    expect(git('log', '-1', '--format=%ae')).not.toBe('sbrain@localhost');
  }, 30_000);
});

describe.skipIf(!TEST_DB_URL)('knowledge section over HTTP: empty, project-only and multilingual instances', () => {
  const TOP = ['/knowledge', '/knowledge/search', '/knowledge/browse', '/knowledge/timeline', '/knowledge/relations', '/knowledge/candidate',
    '/knowledge/recall', '/knowledge/feedback', '/knowledge/feedback/new', '/knowledge/correct'];

  async function onInstance(variant: Exclude<KnowledgeVariant, 'release'>, queries: string[]): Promise<Map<string, string>> {
    const db = await freshDb();
    const f = await buildKnowledgeFixture(db.sql, { variant });
    const web = await cockpitOn(f);
    const bodies = new Map<string, string>();
    try {
      const paths = [...TOP, ...queries.flatMap((q) => [qs('/knowledge/search', { q }), qs('/knowledge/recall', { q })])];
      for (const path of paths) {
        const r = await web.get(path);
        expect(r.status, `${variant} ${path}`).toBe(200);
        expectSoundPage(r, `${variant} ${path}`);
        bodies.set(path, r.body);
      }
    } finally {
      await web.stop();
      f.cleanup();
      await db.drop();
    }
    return bodies;
  }

  it('an empty instance renders every top-level view and says how memory gets here', async () => {
    const b = await onInstance('empty', ['anything']);
    expect(b.get('/knowledge')).toMatch(/how memory gets here/i);
  }, 60_000);

  it('a project-only instance renders every top-level view and finds its project', async () => {
    const b = await onInstance('project-only', ['harbor']);
    expect(b.get(qs('/knowledge/search', { q: 'harbor' }))).toContain('projects/harbor/');
  }, 60_000);

  it('a multilingual instance renders every top-level view and shows stored scripts as written', async () => {
    const b = await onInstance('multilingual', ['juin', 'Ελένη']);
    expect(b.get(qs('/knowledge/search', { q: 'juin' }))).toMatch(/juin/i);
  }, 60_000);
});
