// Knowledge section (issue #103), part B: relationships (a list, and a graph on demand), the timeline, a document's
// revisions, and the unpublished rebuild candidate. Everything here only reads: the PostgreSQL index
// (`knowledge_files`), the rows records live in, and the knowledge repository through read-only git commands (log,
// show, diff between commits, cat-file, rev-parse, ls-tree). Nothing writes the database, the working tree or git's
// index, so viewing a candidate leaves live memory as it was.
//
// Decisions:
// - Relationship files are unordered pairs (orch/relationships.ts, D-402): the list and the graph never draw an arrow.
//   Direction and attribution stay in each entry's text, shown as written; observed, reported and inferred entries keep
//   their own badge. A connection is never an identity link.
// - Two clocks, never merged: "happened" (an event's time, a journal day, a relationship entry's date, a claim's valid
//   time) and "learned or revised" (a commit's time, a claim's recorded time). A commit by `sbrain@localhost` is the
//   system's; any other author is the owner's (orch/curator.ts ownerEdits).
// - Journal states reuse orch/day.ts activeJournal (what reaches fresh context today), then label what it left out.
// - Section summaries compare `##` sections by heading (orch/knowledge.ts splitSections), so they hold for any layout;
//   the unified diff is one link away. The candidate is compared with the live HEAD in the shared object store (the
//   candidate is a git worktree of the live repository).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../../../core/db.js';
import { activeJournal, dayBounds, JOURNAL, localDate } from '../../../orch/day.js';
import { git, readBlobs, splitSections, type Section } from '../../../orch/knowledge.js';
import { pairFile } from '../../../orch/relationships.js';
import { esc } from '../html.js';
import type { KnowledgeDeps, KnowledgeHandler, KnowledgeRequest, KnowledgeResponse } from './context.js';
import { KnowledgeHttpError } from './context.js';
import { citedIds, docKind, docLabel, docTitle, isUuid, journalDay, journalHeading, lineCitations, markers,
  relationEntries, type RelationEntry } from './doc.js';
import { a, badge, emptyState, hiddenState, href, knowledgeBody, stamp, stateOf, type State } from './layout.js';

const SBRAIN_EMAIL = 'sbrain@localhost';
const REV_RE = /^[0-9a-f]{4,64}$/i;
const PERSON_RE = /^people\/[^/]+\.md$/;
const DAY_RE = /^\d{4}-\d\d-\d\d$/;
const PAGE = 50;

const RELATION_KINDS = ['observed', 'reported', 'inferred'] as const;
const KIND_TONE: Readonly<Record<string, 'ok' | 'info' | 'warn' | 'muted'>> = { observed: 'ok', reported: 'info', inferred: 'warn' };

// ─────────────────────────────── shared readers ───────────────────────────────

function param(url: URL, key: string): string | null {
  const v = url.searchParams.get(key);
  return v !== null && v.trim() !== '' ? v.trim() : null;
}

/** A knowledge path from the query string: relative, no `..`, never read as a git option. */
function pathParam(url: URL, key = 'path'): string | null {
  const p = param(url, key);
  if (p === null) return null;
  if (p.startsWith('-') || p.startsWith('/') || p.includes('\0') || p.includes('\n') || p.split('/').some((s) => s === '..' || s === '')) {
    throw new KnowledgeHttpError(400, 'invalid path');
  }
  return p;
}

/** The repository when the instance has one (a `.git` entry), else null. */
function repoOf(deps: KnowledgeDeps): string | null {
  return deps.knowledgeDir && existsSync(join(deps.knowledgeDir, '.git')) ? deps.knowledgeDir : null;
}

const short = (h: string): string => h.slice(0, 8);

/** A revision name from the query string resolved to a commit; null when it is not one. Only hex names or HEAD. */
async function resolveRev(dir: string, rev: string): Promise<string | null> {
  if (rev !== 'HEAD' && !REV_RE.test(rev)) return null;
  const out = await git(dir, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  const h = out?.toString('utf8').trim() ?? '';
  return h === '' ? null : h;
}

/** Files under `prefixes` from the index at HEAD (sections joined back in order; enough for parsing). */
async function indexTexts(sql: Db, prefixes: readonly string[]): Promise<Map<string, string>> {
  const rows = await sql<{ path: string; section: number; text: string }[]>`
    SELECT path, section, text FROM knowledge_files WHERE path LIKE ANY(${prefixes.map((p) => `${p}%`)}::text[])`;
  rows.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : x.section - y.section));
  const out = new Map<string, string[]>();
  for (const r of rows) out.set(r.path, [...(out.get(r.path) ?? []), r.text]);
  return new Map([...out].map(([p, t]) => [p, t.join('\n\n')]));
}

/**
 * Files under `prefixes` as the reader selected them: the index (live HEAD) when no revision is selected or the
 * instance has no repository, else the blobs at that commit. `label` says which.
 */
async function textsAt(deps: KnowledgeDeps, state: State, prefixes: readonly string[]):
Promise<{ files: Map<string, string>; label: string; rev: string | null }> {
  const dir = repoOf(deps);
  if (!state.rev || dir === null) return { files: await indexTexts(deps.sql, prefixes), label: 'live (HEAD)', rev: null };
  // `candidate`: the rebuild candidate's commit (same object store), never published by reading it.
  const cs = state.rev === 'candidate' ? candidateStatus(deps.dataDir) : null;
  const name = state.rev === 'candidate' ? (cs !== null && cs !== 'unreadable' ? cs.head : null) : state.rev;
  const commit = name === null ? null : await resolveRev(dir, name);
  if (commit === null) throw new KnowledgeHttpError(400, 'unknown revision');
  const listed = await git(dir, ['ls-tree', '-r', '-z', '--name-only', commit, '--', ...prefixes]);
  const paths = (listed?.toString('utf8') ?? '').split('\0').filter((p) => p !== '');
  return { files: await readBlobs(dir, commit, paths),
    label: state.rev === 'candidate' ? `rebuild candidate ${short(commit)} (not published)` : `revision ${short(commit)}`, rev: commit };
}

/** What the database knows of a cited id: a dated event or message, an erased record, or nothing. */
interface Evidence {
  state: 'event' | 'message' | 'erased' | 'unavailable';
  at: Date | null;
  source: string | null;
  author: string | null;
  text: string | null;
}

async function evidenceOf(sql: Db, ids: readonly string[]): Promise<Map<string, Evidence>> {
  const out = new Map<string, Evidence>();
  const uuids = [...new Set(ids.filter(isUuid).map((i) => i.toLowerCase()))];
  for (const id of ids) out.set(id, { state: 'unavailable', at: null, source: null, author: null, text: null });
  if (uuids.length === 0) return out;
  const events = await sql<{ id: string; at: Date; erased: boolean; source: string; author: string | null; text: string | null }[]>`
    SELECT e.id::text, e.occurred_at AS at, e.erased_at IS NOT NULL AS erased, e.source_id AS source, n.name AS author, e.text
    FROM events e LEFT JOIN entities n ON n.id = e.author_id WHERE e.id = ANY(${uuids}::uuid[])`;
  for (const e of events) {
    out.set(e.id, e.erased ? { state: 'erased', at: e.at, source: e.source, author: e.author, text: null }
      : { state: 'event', at: e.at, source: e.source, author: e.author, text: e.text });
  }
  const msgs = await sql<{ id: string; at: Date; author: string; text: string }[]>`
    SELECT id::text, at, author, text FROM messages WHERE id = ANY(${uuids}::uuid[])`;
  for (const m of msgs) out.set(m.id, { state: 'message', at: m.at, source: 'conversation', author: m.author, text: m.text });
  const rest = uuids.filter((id) => out.get(id)?.state === 'unavailable');
  if (rest.length > 0) {
    const gone = await sql<{ id: string }[]>`
      SELECT DISTINCT payload->>'target' AS id FROM audit_log
      WHERE event = 'memory.forget' AND payload->>'target' = ANY(${rest}::text[])`;
    for (const g of gone) out.set(g.id, { state: 'erased', at: null, source: null, author: null, text: null });
  }
  return out;
}

/** An evidence id as a link to its record, labelled with its date (or its state when it has none). */
function evidenceLink(id: string, ev: Evidence | undefined, tz: string, state: State): string {
  const url = href('/knowledge/record', { id }, state);
  if (!ev || ev.state === 'unavailable') return `${a(url, esc(short(id)), 'class="k-ev"')} ${badge('not available in this instance', 'muted')}`;
  if (ev.state === 'erased') return `${a(url, esc(short(id)), 'class="k-ev"')} ${badge('erased evidence', 'err')}`;
  const where = ev.source ? ` · ${esc(ev.source)}` : '';
  return a(url, `${esc(stamp(ev.at, tz))}${where}`, 'class="k-ev"');
}

function evidenceList(ids: readonly string[], info: Map<string, Evidence>, tz: string, state: State): string {
  if (ids.length === 0) return '';
  return `<span class="meta">evidence:</span> ${ids.map((id) => evidenceLink(id, info.get(id), tz, state)).join(' ')}`;
}

/** A stored text line by line, each line as written with its citation turned into links. */
function citedText(text: string, info: Map<string, Evidence>, tz: string, state: State): string {
  return text.split('\n').filter((l) => l.trim() !== '').map((line) => {
    const c = lineCitations(line);
    const more = c.compact ? ` ${badge('more ids in the source file', 'muted')}` : '';
    return `<div class="k-line">${esc(c.text)}${c.evidence.length ? ` ${evidenceList(c.evidence, info, tz, state)}` : ''}${more}</div>`;
  }).join('');
}

// ─────────────────────────────── relationships ───────────────────────────────

/** One relationship file read for display. */
export interface Connection {
  path: string;
  /** The two profile paths of the header (`sbrain-person:` lines), in file order; empty for a forgotten header. */
  persons: string[];
  title: string | null;
  entries: RelationEntry[];
  /** Lines replaced by `[forgotten]` (deleted on the owner's request). */
  forgotten: number;
}

export function parseConnection(path: string, text: string): Connection {
  const lines = text.split('\n');
  return { path, persons: markers(text).persons, title: docTitle(text), entries: relationEntries(text),
    forgotten: lines.filter((l) => l.trim() === '[forgotten]').length };
}

/** The relationship files whose header names `profile` (as recall.ts namedPairs selects them), sorted by path. */
export function connectionsOf(files: ReadonlyMap<string, string>, profile: string | null): Connection[] {
  return [...files].filter(([p]) => pairFile.test(p)).map(([p, t]) => parseConnection(p, t))
    .filter((c) => profile === null || c.persons.includes(profile))
    .sort((x, y) => (x.path < y.path ? -1 : 1));
}

const anchorOf = (pairPathText: string): string => `pair-${pairPathText.replace(/^relationships\//, '').replace(/\.md$/, '')}`;

function counts(entries: readonly RelationEntry[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const e of entries) m.set(e.kind, (m.get(e.kind) ?? 0) + 1);
  return m;
}

function countLabel(m: Map<string, number>): string {
  return [...RELATION_KINDS, ...[...m.keys()].filter((k) => !(RELATION_KINDS as readonly string[]).includes(k))]
    .filter((k) => (m.get(k) ?? 0) > 0).map((k) => `${m.get(k)} ${k}`).join(' · ');
}

function relationKind(url: URL): string | null {
  const k = param(url, 'kind');
  return k !== null && (RELATION_KINDS as readonly string[]).includes(k) ? k : null;
}

async function relationsPage(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  const tz = req.timeZone;
  const center = pathParam(req.url);
  if (center !== null && !PERSON_RE.test(center)) throw new KnowledgeHttpError(400, 'not a profile path');
  const view = param(req.url, 'view') === 'graph' ? 'graph' : 'list';
  const kind = relationKind(req.url);
  const { files, label } = await textsAt(deps, state, ['relationships/', 'people/']);
  const titles = new Map([...files].filter(([p]) => PERSON_RE.test(p)).map(([p, t]) => [p, docTitle(t)]));
  const name = (p: string): string => esc(docLabel(p, titles.get(p) ?? null));
  const revBadge = badge(label, state.rev ? 'warn' : 'muted');

  if (center === null) {
    const all = connectionsOf(files, null);
    const by = new Map<string, number>();
    for (const c of all) for (const p of c.persons) by.set(p, (by.get(p) ?? 0) + 1);
    const people = [...by].sort((x, y) => docLabel(x[0], titles.get(x[0]) ?? null).localeCompare(docLabel(y[0], titles.get(y[0]) ?? null)));
    const main = `<h1>Relationships</h1><p class="meta">${revBadge} Relationship records connect two profiles. Pick a person to see
 their connections.</p>${people.length === 0 ? emptyState('No relationship records', 'Connections between two people are written by the curator under <code>relationships/</code> when the evidence supports them.')
      : `<ul class="k-list">${people.map(([p, n]) => `<li>${a(href('/knowledge/relations', { path: p }, state), name(p), 'data-k-item')}
 <span class="meta">${n} connection${n === 1 ? '' : 's'}</span></li>`).join('')}</ul>`}`;
    return { kind: 'page', title: 'Relationships', body: knowledgeBody(null, state, main) };
  }

  const conns = connectionsOf(files, center).map((c) => ({ ...c, entries: kind ? c.entries.filter((e) => e.kind === kind) : c.entries }))
    .filter((c) => !kind || c.entries.length > 0);
  const otherOf = (c: Connection): string | null => c.persons.find((p) => p !== center) ?? null;
  conns.sort((x, y) => docLabel(otherOf(x) ?? '', titles.get(otherOf(x) ?? '') ?? null)
    .localeCompare(docLabel(otherOf(y) ?? '', titles.get(otherOf(y) ?? '') ?? null)));
  const present = new Set(connectionsOf(files, center).flatMap((c) => c.entries.map((e) => e.kind)));
  const base = { path: center, view: view === 'graph' ? 'graph' : null };
  const kinds = present.size === 0 ? '' : `<p class="k-filters">Show: ${[
    kind === null ? '<strong>all</strong>' : a(href('/knowledge/relations', { ...base, kind: '' }, { ...state, kind: '' }), 'all'),
    ...RELATION_KINDS.filter((k) => present.has(k)).map((k) => (kind === k ? `<strong>${k}</strong>`
      : a(href('/knowledge/relations', { ...base, kind: k }, state), k)))].join(' · ')}</p>`;
  const viewSwitch = `<p class="k-views">${view === 'list' ? '<strong>List</strong>'
    : a(href('/knowledge/relations', { path: center, kind }, state), 'List')} · ${view === 'graph' ? '<strong>Graph</strong>'
    : a(href('/knowledge/relations', { path: center, view: 'graph', kind }, state), 'Graph')}</p>`;
  const links = `<p class="meta">${a(href('/knowledge/person', { path: center }, state), 'identity')} ·
 ${a(href('/knowledge/doc', { path: center }, state), 'profile')} · ${a(href('/knowledge/timeline', { path: center }, state), 'timeline')} ·
 ${a(href('/knowledge/history', { path: center }, state), 'history')}</p>`;
  const head = `<h1>Relationships · ${name(center)}</h1><p class="meta">${revBadge}${titles.has(center) ? ''
    : badge('profile not in this revision', 'warn')}</p>${links}
<p class="meta">A relationship file is an unordered pair: who did or said what to whom is kept only in each entry's text, as
 written. Observed, reported and inferred entries are kept apart. A connection never links two accounts to one person.</p>
${viewSwitch}${kinds}`;

  if (conns.length === 0) {
    return { kind: 'page', title: 'Relationships', body: knowledgeBody(null, state, head + emptyState('No relationship records name this profile',
      'Connections are recorded only when the evidence shows two people interacting or someone reporting about another.')) };
  }
  const info = await evidenceOf(deps.sql, conns.flatMap((c) => c.entries.flatMap((e) => e.evidence)));
  if (view === 'graph') {
    const svg = graph(center, conns, connectionsOf(files, null), name, titles, state, kind);
    const legend = `<ul class="k-list">${conns.map((c) => {
      const o = otherOf(c);
      return `<li>${o ? a(href('/knowledge/relations', { path: o, view: 'graph', kind }, state), name(o), 'data-k-item') : esc('(forgotten)')}
 <span class="meta">${esc(countLabel(counts(c.entries)))}</span> ·
 ${a(`${href('/knowledge/relations', { path: center, kind }, state)}#${anchorOf(c.path)}`, 'entries')}</li>`;
    }).join('')}</ul>`;
    return { kind: 'page', title: 'Relationships', body: knowledgeBody(null, state, `${head}${svg}<h2>Neighbours</h2>${legend}`) };
  }
  const list = conns.map((c) => {
    const o = otherOf(c);
    const who = o ? `${a(href('/knowledge/relations', { path: o, kind }, state), name(o), 'data-k-item')}` : esc('(forgotten)');
    const entries = c.entries.map((e) => `<li class="k-rel-entry" data-kind="${esc(e.kind)}"><span class="k-date">${esc(e.date)}</span>
 ${badge(e.kind, KIND_TONE[e.kind] ?? 'muted')}${e.kind === 'reported' ? '<span class="meta">(attributed: the reporter is named in the text) </span>' : ''}
<span class="k-rel-text">${esc(e.text)}</span><div>${evidenceList(e.evidence, info, tz, state)}</div></li>`).join('');
    const forgotten = c.forgotten > 0 ? `<p class="meta">${badge('erased evidence', 'err')} ${c.forgotten} entr${c.forgotten === 1 ? 'y was'
      : 'ies were'} deleted on the owner's request.</p>` : '';
    return `<section class="item k-rel" id="${anchorOf(c.path)}"><h2>${who}</h2><p class="meta">${esc(countLabel(counts(c.entries)))} ·
 ${a(href('/knowledge/doc', { path: c.path }, state), 'relationship file')}</p><ul class="k-rel-entries">${entries}</ul>${forgotten}</section>`;
  }).join('');
  return { kind: 'page', title: 'Relationships', body: knowledgeBody(null, state, head + list) };
}

/** A small server-rendered SVG: the profile in the middle, its neighbours on a circle, one undirected line per pair. */
function graph(center: string, conns: readonly Connection[], all: readonly Connection[], name: (p: string) => string,
  titles: ReadonlyMap<string, string | null>, state: State, kind: string | null): string {
  const others = conns.map((c) => ({ c, o: c.persons.find((p) => p !== center) ?? null })).filter((x): x is { c: Connection; o: string } => x.o !== null);
  const n = others.length;
  const r = Math.max(140, Math.min(260, 40 * n));
  const w = 2 * r + 260;
  const h = 2 * r + 140;
  const cx = w / 2;
  const cy = h / 2;
  const pos = new Map<string, { x: number; y: number }>();
  others.forEach(({ o }, i) => {
    const t = (2 * Math.PI * i) / n - Math.PI / 2;
    pos.set(o, { x: Math.round(cx + r * Math.cos(t)), y: Math.round(cy + r * Math.sin(t)) });
  });
  const cut = (p: string): string => {
    const s = docLabel(p, titles.get(p) ?? null);
    return esc([...s].length > 22 ? `${[...s].slice(0, 21).join('')}…` : s);
  };
  const listUrl = (pairPathText: string): string => `${href('/knowledge/relations', { path: center, kind }, state)}#${anchorOf(pairPathText)}`;
  const edge = (c: Connection, x1: number, y1: number, x2: number, y2: number, cls: string, url: string): string => {
    const label = countLabel(counts(kind ? c.entries.filter((e) => e.kind === kind) : c.entries));
    const dates = c.entries.map((e) => e.date).sort();
    const span = dates.length ? ` (${dates[0]}${dates.length > 1 && dates.at(-1) !== dates[0] ? ` to ${dates.at(-1)}` : ''})` : '';
    const [p, q] = c.persons;
    return `<a href="${esc(url)}" class="k-g-link"><title>${p ? name(p) : ''} and ${q ? name(q) : ''}: ${esc(label)}${esc(span)}</title>
<line class="${cls}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>${cls === 'k-g-edge' ? `<text class="k-g-elabel" x="${Math.round((x1 + x2) / 2)}"
 y="${Math.round((y1 + y2) / 2) - 4}" text-anchor="middle">${esc(label)}</text>` : ''}</a>`;
  };
  // Pairs between two neighbours: thin lines, so the neighbourhood shows without leaving the page.
  const between = all.filter((c) => c.persons.length === 2 && !c.persons.includes(center) && c.persons.every((p) => pos.has(p)))
    .map((c) => {
      const p0 = pos.get(c.persons[0] ?? '');
      const p1 = pos.get(c.persons[1] ?? '');
      return p0 && p1 ? edge(c, p0.x, p0.y, p1.x, p1.y, 'k-g-edge2', `${href('/knowledge/relations', { path: c.persons[0] ?? '' }, state)}#${anchorOf(c.path)}`) : '';
    }).join('');
  const edges = others.map(({ c, o }) => {
    const p = pos.get(o);
    return p ? edge(c, cx, cy, p.x, p.y, 'k-g-edge', listUrl(c.path)) : '';
  }).join('');
  const nodes = others.map(({ o }) => {
    const p = pos.get(o);
    if (!p) return '';
    // The name sits outside the orbit, away from the centre, so no line crosses it.
    const out = p.y < cy - 1 ? -20 : 30;
    return `<a href="${esc(href('/knowledge/relations', { path: o, view: 'graph', kind }, state))}" class="k-g-link"><title>${name(o)}</title>
<circle class="k-g-node" cx="${p.x}" cy="${p.y}" r="9"/><text class="k-g-label" x="${p.x}" y="${p.y + out}" text-anchor="middle">${cut(o)}</text></a>`;
  }).join('');
  const middle = `<a href="${esc(href('/knowledge/person', { path: center }, state))}" class="k-g-link"><title>${name(center)}</title>
<circle class="k-g-halo" cx="${cx}" cy="${cy}" r="21"/><circle class="k-g-center" cx="${cx}" cy="${cy}" r="12"/><text class="k-g-label k-g-clabel" x="${cx}" y="${cy + 42}" text-anchor="middle">${cut(center)}</text></a>`;
  // The drawing's frame: the orbit the neighbours sit on, an inner ring and two axes (decoration, hidden from readers).
  const frame = `<g aria-hidden="true"><line class="k-g-axis" x1="${cx - r - 60}" y1="${cy}" x2="${cx + r + 60}" y2="${cy}"/>
<line class="k-g-axis" x1="${cx}" y1="${cy - r - 40}" x2="${cx}" y2="${cy + r + 40}"/><circle class="k-g-ring" cx="${cx}" cy="${cy}" r="${Math.round(r / 2)}"/>
<circle class="k-g-orbit" cx="${cx}" cy="${cy}" r="${r}"/></g>`;
  return `<figure class="k-graph"><svg viewBox="0 0 ${w} ${h}" width="100%" role="group" aria-label="Connections of ${name(center)}"
 xmlns="http://www.w3.org/2000/svg">${frame}${between}${edges}${nodes}${middle}</svg>
<figcaption class="meta">Lines are unordered pairs (no direction is implied); a line opens its dated entries, a name opens that
 person's connections.</figcaption></figure>`;
}

// ─────────────────────────────── timeline ───────────────────────────────

type Clock = 'happened' | 'learned';
interface Item {
  clock: Clock;
  at: Date;
  /** The date as written when the source gives a day or a range rather than a time. */
  day?: string;
  kind: string;
  html: string;
}

const TIMELINE_KINDS: Readonly<Record<string, string>> = {
  source: 'Original records', journal: 'Journal', relationship: 'Relationships', claim: 'Claims', revision: 'Revisions',
};

/** A journal section's state as of `today`, by the rules of orch/day.ts activeJournal (which it reuses). */
export function journalStates(files: ReadonlyMap<string, string>, today: string): Map<string, { state: string; tone: 'ok' | 'info' | 'warn' | 'muted' }> {
  const active = new Set(activeJournal(files, today).map((r) => r.id));
  const out = new Map<string, { state: string; tone: 'ok' | 'info' | 'warn' | 'muted' }>();
  for (const [path, body] of files) {
    const day = journalDay(path);
    if (day === null) continue;
    for (const s of splitSections(body)) {
      const jh = journalHeading(s.heading);
      if (!jh) continue;
      const id = `${path}#${s.section}`;
      let v: { state: string; tone: 'ok' | 'info' | 'warn' | 'muted' };
      if (active.has(id)) v = jh.through === 'open' ? { state: 'open', tone: 'info' } : { state: 'active', tone: 'ok' };
      else if (day >= today) v = { state: 'not yet in context (today or later)', tone: 'muted' };
      else if (jh.through === 'archive' || jh.through < today) v = { state: 'archived', tone: 'muted' };
      else if (!/ · evidence [a-f0-9-]+/.test(s.text)) v = { state: 'no evidence', tone: 'warn' };
      else v = { state: 'closed by a later entry', tone: 'muted' };
      out.set(id, v);
    }
  }
  return out;
}

/** A path's revisions, newest first, following renames (`git log --follow`): the path each commit knew it under. */
export interface Revision {
  hash: string;
  at: Date;
  email: string;
  author: string;
  subject: string;
  path: string;
  owner: boolean;
}

export async function revisionsOf(dir: string, path: string): Promise<Revision[]> {
  const out = await git(dir, ['-c', 'core.quotePath=false', 'log', '--follow', '--name-only',
    '--format=%x01%H%x00%cI%x00%ae%x00%an%x00%s', '--', path]);
  if (out === null) return [];
  let last = path;
  return out.toString('utf8').split('\x01').filter((c) => c.trim() !== '').map((chunk) => {
    const [header = '', ...names] = chunk.split('\n');
    const [hash = '', at = '', email = '', author = '', subject = ''] = header.split('\0');
    const p = names.find((x) => x.trim() !== '') ?? last;
    last = p;
    return { hash, at: new Date(at), email, author, subject, path: p, owner: email.trim().toLowerCase() !== SBRAIN_EMAIL };
  }).filter((r) => r.hash !== '');
}

function authorBadge(r: { owner: boolean }): string {
  return r.owner ? badge('owner edit', 'info') : badge('sbrain edit', 'muted');
}

function inRange(at: Date, from: Date | null, to: Date | null): boolean {
  return (from === null || at >= from) && (to === null || at < to);
}

async function timelinePage(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  const tz = req.timeZone;
  const path = pathParam(req.url);
  const fromDay = state.from && DAY_RE.test(state.from) ? state.from : null;
  const toDay = state.to && DAY_RE.test(state.to) ? state.to : null;
  const from = fromDay ? dayBounds(fromDay, tz).from : null;
  const to = toDay ? dayBounds(toDay, tz).to : null;
  const kindRaw = param(req.url, 'kind');
  const only = kindRaw !== null && kindRaw in TIMELINE_KINDS ? kindRaw : null;
  const want = (k: string): boolean => only === null || only === k;
  const offset = Math.max(0, Number.parseInt(state.offset ?? '0', 10) || 0);
  const today = localDate(deps.now(), tz);
  const dir = repoOf(deps);
  const items: Item[] = [];
  let more = false;

  const journals = await indexTexts(deps.sql, ['journal/']);
  const jstates = journalStates(journals, today);
  const journalItems = (p: string, body: string, info: Map<string, Evidence>): void => {
    const day = journalDay(p);
    if (day === null) return;
    for (const s of splitSections(body)) {
      const jh = journalHeading(s.heading);
      if (!jh) continue;
      const st = jstates.get(`${p}#${s.section}`);
      items.push({ clock: 'happened', at: dayBounds(day, tz).from, day, kind: 'journal', html: `${badge('journal', 'muted')}
${st ? badge(st.state, st.tone) : ''}<span class="meta">${esc(jh.kind)} through ${esc(jh.through)} ·
 ${a(href('/knowledge/doc', { path: p, section: s.section }, state), esc(`${p}#${s.section}`))}</span>
<div class="k-body">${citedText(s.text.split('\n').slice(1).join('\n'), info, tz, state)}</div>` });
    }
  };
  const relationItems = (conns: readonly Connection[], titles: ReadonlyMap<string, string | null>): void => {
    for (const c of conns) {
      for (const e of c.entries) {
        const first = /^(\d{4}-\d\d-\d\d)/.exec(e.date)?.[1];
        if (!first) continue;
        const names = c.persons.map((p) => esc(docLabel(p, titles.get(p) ?? null))).join(' and ');
        items.push({ clock: 'happened', at: dayBounds(first, tz).from, day: e.date, kind: 'relationship', html: `${badge('relationship', 'muted')}
${badge(e.kind, KIND_TONE[e.kind] ?? 'muted')}<span class="meta">${names} · ${a(`${href('/knowledge/relations', { path: c.persons[0] ?? '' }, state)}#${anchorOf(c.path)}`, 'entries')}</span>
<div class="k-body">${esc(e.text)}</div>` });
      }
    }
  };
  const eventItem = (id: string, ev: Evidence): void => {
    if (ev.at === null) return;
    const what = ev.state === 'erased' ? badge('erased evidence', 'err')
      : `<div class="k-body">${esc(clip(ev.text ?? ''))}</div>`;
    items.push({ clock: 'happened', at: ev.at, kind: 'source', html: `${badge(ev.state === 'message' ? 'conversation' : 'original record', 'muted')}
<span class="meta">${esc(ev.source ?? '')}${ev.author ? ` · ${esc(ev.author)}` : ''} · ${a(href('/knowledge/record', { id }, state), 'open')}</span>${what}` });
  };
  const claimItems = async (where: 'doc' | 'all', ids: readonly string[], entityIds: readonly string[], docPath: string | null): Promise<void> => {
    const rows = where === 'doc'
      ? await deps.sql<ClaimRow[]>`
        SELECT c.id::text, c.kind, c.status, c.text, lower(c.recorded) AS learned, upper(c.recorded) AS revised,
               upper_inf(c.recorded) AS current, lower(c.valid) AS valid_from, c.supersedes::text, c.author
        FROM claims c WHERE c.id IN (SELECT claim_id FROM claim_evidence WHERE event_id = ANY(${ids}::uuid[])
            OR message_id = ANY(${ids}::uuid[]) OR doc_path = ${docPath})
          OR c.subject_id = ANY(${entityIds}::uuid[]) OR c.project_id = ANY(${entityIds}::uuid[])
        ORDER BY lower(c.recorded) DESC, c.id`
      : await deps.sql<ClaimRow[]>`
        SELECT c.id::text, c.kind, c.status, c.text, lower(c.recorded) AS learned, upper(c.recorded) AS revised,
               upper_inf(c.recorded) AS current, lower(c.valid) AS valid_from, c.supersedes::text, c.author
        FROM claims c WHERE (${from}::timestamptz IS NULL OR lower(c.recorded) >= ${from})
          AND (${to}::timestamptz IS NULL OR lower(c.recorded) < ${to})
        ORDER BY lower(c.recorded) DESC, c.id LIMIT ${PAGE + 1} OFFSET ${offset}`;
    if (where === 'all' && rows.length > PAGE) {
      more = true;
      rows.length = PAGE;
    }
    for (const c of rows) items.push(claimItem(c, tz, state));
  };

  let title = 'Timeline';
  let head: string;
  if (path !== null) {
    const kind = docKind(path);
    const [doc] = [...(await indexTexts(deps.sql, [path])).entries()].filter(([p]) => p === path);
    const text = doc?.[1] ?? '';
    const t = docTitle(text);
    title = `Timeline · ${docLabel(path, t)}`;
    head = `<h1>Timeline · ${esc(docLabel(path, t))}</h1><p class="meta">${esc(path)} · ${a(href('/knowledge/doc', { path }, state), 'entry')} ·
 ${a(href('/knowledge/history', { path }, state), 'history')}${kind === 'person' ? ` · ${a(href('/knowledge/relations', { path }, state), 'relations')}` : ''}
 · ${a(href('/knowledge/timeline', { path: null }, state), 'whole timeline')}</p>${doc ? '' : badge('not in the index (live HEAD)', 'warn')}`;
    // Happened: the records the document cites, its journal sections, its relationship entries.
    const cited = citedIds(text);
    const info = await evidenceOf(deps.sql, cited);
    if (want('source')) for (const id of cited) { const ev = info.get(id); if (ev) eventItem(id, ev); }
    const undated = cited.filter((id) => { const s = info.get(id)?.state; return s === 'unavailable' || (s === 'erased' && info.get(id)?.at === null); });
    if (want('journal') && JOURNAL.test(path)) journalItems(path, journals.get(path) ?? text, info);
    if (want('relationship') && (kind === 'person' || kind === 'relationship')) {
      const rel = await indexTexts(deps.sql, ['relationships/', 'people/']);
      const titles = new Map([...rel].filter(([p]) => PERSON_RE.test(p)).map(([p, x]) => [p, docTitle(x)]));
      relationItems(kind === 'person' ? connectionsOf(rel, path) : connectionsOf(rel, null).filter((c) => c.path === path), titles);
    }
    // Learned or revised: the document's commits, the claims that cite the same records or are about its entities.
    if (want('revision')) {
      if (dir !== null) {
        for (const r of await revisionsOf(dir, path)) items.push(revisionItem(r, path, tz, state));
      } else {
        const [ix] = await deps.sql<{ at: Date }[]>`SELECT max(changed_at) AS at FROM knowledge_files WHERE path = ${path}`;
        if (ix?.at) items.push({ clock: 'learned', at: ix.at, kind: 'revision', html: `${badge('indexed', 'muted')}<span class="meta">the
 index's last change of this file (no repository: individual revisions need it)</span>` });
      }
    }
    if (want('claim')) {
      const ents = markers(text).entities;
      const proj = kind === 'project' || kind === 'note' ? await projectEntity(deps.sql, path) : null;
      await claimItems('doc', cited.filter(isUuid), [...ents, ...(proj ? [proj] : [])], path);
    }
    if (undated.length > 0) {
      head += `<p class="meta">Cited records with no date here: ${undated.map((id) => evidenceLink(id, info.get(id), tz, state)).join(' ')}</p>`;
    }
  } else {
    head = '<h1>Timeline</h1><p class="meta">Original records, journal days and relationship entries by when they happened; commits and claims by when the system learned or revised them.</p>';
    if (want('source')) {
      const rows = await deps.sql<{ id: string; at: Date; erased: boolean; source: string; author: string | null; text: string | null }[]>`
        SELECT e.id::text, e.occurred_at AS at, e.erased_at IS NOT NULL AS erased, e.source_id AS source, n.name AS author, e.text
        FROM events e LEFT JOIN entities n ON n.id = e.author_id
        WHERE (${from}::timestamptz IS NULL OR e.occurred_at >= ${from}) AND (${to}::timestamptz IS NULL OR e.occurred_at < ${to})
        ORDER BY e.occurred_at DESC, e.id LIMIT ${PAGE + 1} OFFSET ${offset}`;
      if (rows.length > PAGE) { more = true; rows.length = PAGE; }
      for (const e of rows) eventItem(e.id, { state: e.erased ? 'erased' : 'event', at: e.at, source: e.source, author: e.author, text: e.erased ? null : e.text });
    }
    if (want('journal') && offset === 0) {
      const info = await evidenceOf(deps.sql, [...journals.values()].flatMap(citedIds));
      for (const [p, body] of journals) journalItems(p, body, info);
    }
    if (want('relationship') && offset === 0) {
      const rel = await indexTexts(deps.sql, ['relationships/', 'people/']);
      const titles = new Map([...rel].filter(([p]) => PERSON_RE.test(p)).map(([p, x]) => [p, docTitle(x)]));
      relationItems(connectionsOf(rel, null), titles);
    }
    if (want('revision') && dir !== null) {
      const args = ['-c', 'core.quotePath=false', 'log', `-n${PAGE + 1}`, `--skip=${offset}`, '--name-only',
        '--format=%x01%H%x00%cI%x00%ae%x00%an%x00%s'];
      if (from) args.push(`--since=${from.toISOString()}`);
      if (to) args.push(`--until=${to.toISOString()}`);
      const out = (await git(dir, args))?.toString('utf8') ?? '';
      const commits = out.split('\x01').filter((c) => c.trim() !== '');
      if (commits.length > PAGE) { more = true; commits.length = PAGE; }
      for (const chunk of commits) {
        const [header = '', ...names] = chunk.split('\n');
        const [hash = '', at = '', email = '', author = '', subject = ''] = header.split('\0');
        const files = names.filter((x) => x.trim() !== '');
        const r: Revision = { hash, at: new Date(at), email, author, subject, path: files[0] ?? '', owner: email.trim().toLowerCase() !== SBRAIN_EMAIL };
        items.push({ clock: 'learned', at: r.at, kind: 'revision', html: `${badge('revision', 'muted')}${authorBadge(r)}<span class="meta">${esc(short(hash))} ·
 ${files.length} file${files.length === 1 ? '' : 's'}</span><div class="k-body">${esc(subject)}</div><div class="meta">${files.slice(0, 8)
          .map((f) => a(href('/knowledge/history', { path: f, b: hash }, state), esc(f))).join(' · ')}${files.length > 8 ? ' …' : ''}</div>` });
      }
    }
    if (want('claim')) await claimItems('all', [], [], null);
  }

  const shown = items.filter((i) => inRange(i.at, from, to));
  const col = (clock: Clock, heading: string, hint: string): string => {
    const rows = shown.filter((i) => i.clock === clock).sort((x, y) => y.at.getTime() - x.at.getTime());
    let lastDay = '';
    const body = rows.map((i) => {
      const day = i.day ?? stamp(i.at, tz).slice(0, 10);
      const sep = day !== lastDay ? `<h3 class="k-tl-day">${esc(day)}</h3>` : '';
      lastDay = day;
      return `${sep}<div class="k-tl-item" data-kind="${esc(i.kind)}">${i.day ? '' : `<span class="k-time">${esc(stamp(i.at, tz).slice(11))}</span> `}${i.html}</div>`;
    }).join('');
    return `<section class="k-tl-col" data-clock="${clock}"><h2>${heading}</h2><p class="meta">${hint}</p>${body || emptyState('Nothing here', 'No entry in this range.')}</section>`;
  };
  const filter = `<form class="k-tl-filter" method="get" action="/knowledge/timeline">${path ? `<input type="hidden" name="path" value="${esc(path)}">` : ''}
<label>From <input type="date" name="from" value="${esc(fromDay ?? '')}"></label> <label>To <input type="date" name="to" value="${esc(toDay ?? '')}"></label>
<label>Kind <select name="kind"><option value="">all</option>${Object.entries(TIMELINE_KINDS).map(([k, l]) =>
    `<option value="${k}"${only === k ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
${hiddenState(state, ['from', 'to', 'kind', 'offset'])}<button type="submit">Apply</button></form>`;
  const pager = path === null && (offset > 0 || more) ? `<p class="k-pager">${offset > 0
    ? a(href('/knowledge/timeline', { offset: Math.max(0, offset - PAGE) || null }, state), 'Newer') : ''}${offset > 0 && more ? ' · ' : ''}${more
    ? a(href('/knowledge/timeline', { offset: offset + PAGE }, state), 'Older') : ''}</p>` : '';
  const main = `${head}${filter}<p class="meta">Times in ${esc(tz)}. Journal states as of ${esc(today)}.</p><div class="k-tl">${col('happened', 'Happened',
    'When it took place: record times, journal days, relationship entry dates (as written), claim validity.')}${col('learned', 'Learned or revised',
    'When the system wrote or changed it: commits (owner or sbrain), claims recorded or superseded.')}</div>${pager}`;
  return { kind: 'page', title, body: knowledgeBody('timeline', state, main) };
}

interface ClaimRow {
  id: string;
  kind: string;
  status: string;
  text: string;
  learned: Date;
  revised: Date | null;
  current: boolean;
  valid_from: Date | null;
  supersedes: string | null;
  author: string;
}

function claimItem(c: ClaimRow, tz: string, state: State): Item {
  const st = c.current ? (['rejected', 'retracted'].includes(c.status) ? badge(c.status, 'warn') : badge('active', 'ok'))
    : badge(c.status === 'retracted' ? 'retracted' : 'superseded', 'muted');
  const revised = !c.current && c.revised ? ` · superseded ${esc(stamp(c.revised, tz))}` : '';
  const sup = c.supersedes ? ` · replaces ${a(href('/knowledge/record', { id: c.supersedes }, state), esc(short(c.supersedes)))}` : '';
  return { clock: 'learned', at: c.learned, kind: 'claim', html: `${badge('claim', 'muted')}${st}<span class="meta">${esc(c.kind)} · ${esc(c.status)} ·
 by ${esc(c.author)}${c.valid_from ? ` · valid from ${esc(stamp(c.valid_from, tz))}` : ''}${revised}${sup} ·
 ${a(href('/knowledge/record', { id: c.id }, state), 'open')}</span><div class="k-body">${esc(c.text)}</div>` };
}

function revisionItem(r: Revision, current: string, tz: string, state: State): Item {
  const renamed = r.path !== current ? ` · as ${esc(r.path)}` : '';
  return { clock: 'learned', at: r.at, kind: 'revision', html: `${badge('revision', 'muted')}${authorBadge(r)}<span class="meta">${esc(short(r.hash))}${renamed} ·
 ${a(href('/knowledge/history', { path: current, b: r.hash }, state), 'compare')} · ${a(href('/knowledge/doc', { path: r.path, rev: r.hash }, state), 'view')}
 · ${esc(stamp(r.at, tz))}</span><div class="k-body">${esc(r.subject)}</div>` };
}

async function projectEntity(sql: Db, path: string): Promise<string | null> {
  const slug = /^projects\/([a-z0-9][a-z0-9_-]{0,31})\//.exec(path)?.[1];
  if (!slug) return null;
  const [r] = await sql<{ id: string }[]>`
    SELECT e.id::text FROM entities e JOIN entity_aliases x ON x.entity_id = e.id
    WHERE e.kind = 'project' AND x.alias_kind = 'project' AND x.value = ${slug} LIMIT 1`;
  return r?.id ?? null;
}

function clip(s: string): string {
  const chars = [...s];
  return chars.length > 400 ? `${chars.slice(0, 400).join('')}…` : s;
}

// ─────────────────────────────── revisions and diffs ───────────────────────────────

/** Sections added, changed and removed between two versions of a file, matched by heading (and rank among equals). */
export interface SectionChanges {
  added: Section[];
  changed: { before: Section; after: Section }[];
  removed: Section[];
  unchanged: number;
}

export function sectionChanges(before: string | null, after: string | null): SectionChanges {
  const keyed = (text: string | null): Map<string, Section> => {
    const seen = new Map<string, number>();
    const out = new Map<string, Section>();
    for (const s of splitSections(text ?? '')) {
      const h = s.heading === null ? '\0preamble' : s.heading.trim();
      const n = (seen.get(h) ?? 0) + 1;
      seen.set(h, n);
      out.set(`${h}\0${n}`, s);
    }
    return out;
  };
  const b = keyed(before);
  const af = keyed(after);
  const r: SectionChanges = { added: [], changed: [], removed: [], unchanged: 0 };
  for (const [k, s] of af) {
    const old = b.get(k);
    if (!old) r.added.push(s);
    else if (old.text !== s.text) r.changed.push({ before: old, after: s });
    else r.unchanged++;
  }
  for (const [k, s] of b) if (!af.has(k)) r.removed.push(s);
  return r;
}

const sectionName = (s: Section): string => (s.heading === null ? 'text before the first heading' : `## ${s.heading}`);

function changesHtml(c: SectionChanges): string {
  const list = (label: string, tone: 'ok' | 'warn' | 'err', xs: string[]): string => (xs.length === 0 ? ''
    : `<div class="k-chg">${badge(`${label} (${xs.length})`, tone)}<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>`);
  const body = list('added', 'ok', c.added.map(sectionName)) + list('changed', 'warn', c.changed.map((x) => sectionName(x.after)))
    + list('removed', 'err', c.removed.map(sectionName));
  return `<div class="k-changes">${body || '<p class="meta">No section changed.</p>'}<p class="meta">${c.unchanged} section${c.unchanged === 1 ? '' : 's'}
 unchanged.</p></div>`;
}

function diffHtml(diff: string): string {
  const lines = diff.replace(/\n$/, '').split('\n').map((l) => {
    const cls = l.startsWith('+++') || l.startsWith('---') ? 'k-dfile' : l.startsWith('+') ? 'k-dadd' : l.startsWith('-') ? 'k-ddel'
      : l.startsWith('@@') ? 'k-dhunk' : '';
    return cls ? `<span class="${cls}">${esc(l)}</span>` : esc(l);
  });
  return `<pre class="k-diff">${lines.join('\n') || esc('(no difference)')}</pre>`;
}

function pickRevision(revs: readonly Revision[], v: string | null | undefined): Revision | null {
  if (!v || !REV_RE.test(v)) return null;
  const l = v.toLowerCase();
  return revs.find((r) => r.hash.startsWith(l)) ?? null;
}

async function historyPage(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  const tz = req.timeZone;
  const path = pathParam(req.url);
  if (path === null) throw new KnowledgeHttpError(400, 'path required');
  const dir = repoOf(deps);
  const title = `History · ${path}`;
  const head = `<h1>History · ${esc(path)}</h1><p class="meta">${a(href('/knowledge/doc', { path }, state), 'entry')} ·
 ${a(href('/knowledge/timeline', { path }, state), 'timeline')}</p>`;
  if (dir === null) {
    return { kind: 'page', title, body: knowledgeBody(null, state, head + emptyState('History needs the knowledge repository',
      'This instance serves the search index only. Revisions, comparisons and diffs are read from the git repository of <code>knowledge/</code>.')) };
  }
  const revs = await revisionsOf(dir, path);
  if (revs.length === 0) {
    return { kind: 'page', status: 404, title, body: knowledgeBody(null, state, head + emptyState('No revision of this path',
      'The repository has no commit that touches this path.')) };
  }
  const aParam = param(req.url, 'a');
  const bParam = param(req.url, 'b');
  if ((aParam && !pickRevision(revs, aParam)) || (bParam && !pickRevision(revs, bParam))) {
    throw new KnowledgeHttpError(400, 'unknown revision for this document');
  }
  const b = pickRevision(revs, bParam) ?? pickRevision(revs, state.rev) ?? revs[0]!;
  const older = revs[revs.indexOf(b) + 1] ?? null;
  const av = aParam ? pickRevision(revs, aParam) : older;
  const blobs = async (r: Revision | null): Promise<string | null> => (r ? (await readBlobs(dir, r.hash, [r.path])).get(r.path) ?? null : null);
  const [aText, bText] = await Promise.all([blobs(av), blobs(b)]);
  const rows = revs.map((r, i) => {
    const mark = [r === av ? badge('A', 'info') : '', r === b ? badge('B', 'info') : ''].join('');
    const prev = revs[i + 1];
    return `<tr><td>${mark}<code>${esc(short(r.hash))}</code></td><td>${esc(stamp(r.at, tz))}</td><td>${authorBadge(r)}<span class="meta">${esc(r.author)}</span></td>
<td>${esc(r.subject)}${r.path !== path ? ` <span class="meta">(as ${esc(r.path)})</span>` : ''}</td>
<td>${a(href('/knowledge/doc', { path: r.path, rev: r.hash }, state), 'view', 'data-k-item')}${prev ? ` · ${a(href('/knowledge/history',
      { path, a: prev.hash, b: r.hash }, state), 'changes')}` : ''}</td></tr>`;
  }).join('');
  const table = `<table class="k-revs"><thead><tr><th>Revision</th><th>Committed</th><th>Author</th><th>Message</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  const label = (r: Revision | null): string => (r ? `<code>${esc(short(r.hash))}</code> (${esc(stamp(r.at, tz))})` : 'nothing (the file did not exist)');
  const changes = sectionChanges(aText, bText);
  const missing = bText === null ? `<p class="meta">${badge('file absent', 'warn')} The file does not exist at revision B (deleted, or not text).</p>` : '';
  const wantDiff = param(req.url, 'diff') === '1';
  let diff = '';
  if (wantDiff) {
    const out = av ? await git(dir, ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '-M', av.hash, b.hash, '--',
      ...new Set([av.path, b.path])])
      : await git(dir, ['-c', 'core.quotePath=false', 'show', '--no-color', '--no-ext-diff', '--format=', b.hash, '--', b.path]);
    diff = `<h2>Unified diff</h2>${diffHtml(out?.toString('utf8') ?? '')}`;
  }
  const params = { path, a: av?.hash ?? null, b: b.hash };
  const main = `${head}<h2>Compare</h2><p>A: ${label(av)} → B: ${label(b)}</p>${missing}${changesHtml(changes)}
<p>${wantDiff ? a(href('/knowledge/history', params, state), 'Hide the unified diff') : a(href('/knowledge/history', { ...params, diff: 1 }, state), 'Show the unified diff')}
 · ${a(href('/knowledge/doc', { path: b.path, rev: b.hash }, state), 'view B')}</p>${diff}
<h2>Revisions</h2><p class="meta">Newest first, following renames. An owner edit is any commit not written by sbrain.</p>${table}`;
  return { kind: 'page', title, body: knowledgeBody(null, state, main) };
}

// ─────────────────────────────── rebuild candidate ───────────────────────────────

/** The rebuild's `status.json` (orch/rebuild.ts), read as untrusted JSON: only the fields the view shows. */
export interface CandidateStatus {
  phase: string;
  base: string | null;
  head: string | null;
  wt: string | null;
  complete: boolean;
  raw: Record<string, unknown>;
}

/** The candidate's status, or null when there is none (no data directory or no `rebuild/status.json`). */
export function candidateStatus(dataDir: string | null): CandidateStatus | 'unreadable' | null {
  if (!dataDir) return null;
  const file = join(dataDir, 'rebuild', 'status.json');
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return 'unreadable';
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'unreadable';
  const o = raw as Record<string, unknown>;
  const str = (k: string): string | null => { const v = o[k]; return typeof v === 'string' && v !== '' ? v : null; };
  const hex = (k: string): string | null => { const v = str(k); return v !== null && REV_RE.test(v) ? v : null; };
  const phase = str('phase') ?? 'unknown';
  const head = hex('head');
  return { phase, base: hex('base'), head, wt: str('wt'), complete: phase === 'ready' || (phase === 'compare' && head !== null), raw: o };
}

function candidateFacts(s: CandidateStatus): string {
  const o = s.raw;
  const num = (k: string): string | null => (typeof o[k] === 'number' ? String(o[k]) : null);
  const rows: [string, string][] = [];
  rows.push(['Phase', esc(s.phase)]);
  if (s.base) rows.push(['Base (live HEAD when it started)', `<code>${esc(short(s.base))}</code>`]);
  if (s.head) rows.push(['Candidate commit', `<code>${esc(short(s.head))}</code>`]);
  const pages = num('pages');
  const done = num('complete');
  if (pages !== null) rows.push(['Archive pages', done !== null && s.phase === 'extraction' ? `${esc(done)} of ${esc(pages)} extracted` : esc(pages)]);
  for (const [k, l] of [['observations', 'Observations'], ['profiles', 'Profiles'], ['pairs', 'Relationship files']] as const) {
    const v = num(k);
    if (v !== null) rows.push([l, esc(v)]);
  }
  const totals = o['totals'];
  if (totals && typeof totals === 'object' && !Array.isArray(totals)) {
    const t = Object.entries(totals as Record<string, unknown>).filter(([, v]) => typeof v === 'number');
    if (t.length) rows.push(['Records per source', t.map(([k, v]) => `${esc(k)}: ${esc(String(v))}`).join(' · ')]);
  }
  const missing = o['missing'];
  if (Array.isArray(missing) && missing.length) rows.push(['Waiting for sources', missing.filter((x) => typeof x === 'string').map((x) => esc(x)).join(', ')]);
  const scores = o['scores'];
  if (scores && typeof scores === 'object' && !Array.isArray(scores)) {
    const sc = scores as Record<string, unknown>;
    const tally = (k: string): string => {
      const v = sc[k];
      if (!Array.isArray(v)) return '';
      const passed = v.filter((x) => x && typeof x === 'object' && (x as Record<string, unknown>)['passed'] === true).length;
      return `${passed} of ${v.length}`;
    };
    rows.push(['Recall checks', `candidate ${tally('candidate') || '–'} · live ${tally('baseline') || '–'} · bindings kept: ${sc['bindings'] === true ? 'yes'
      : sc['bindings'] === false ? 'no' : '–'} · passed: ${sc['passed'] === true ? 'yes' : sc['passed'] === false ? 'no' : '–'}`]);
  }
  if (typeof o['unchanged'] === 'boolean') rows.push(['Live unchanged during the run', o['unchanged'] ? 'yes' : 'no']);
  return `<dl class="k-facts">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`;
}

async function candidatePage(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  const path = pathParam(req.url);
  const title = 'Rebuild candidate';
  const s = candidateStatus(deps.dataDir);
  if (s === null) {
    return { kind: 'page', title, body: knowledgeBody(null, state, `<h1>Rebuild candidate</h1>${emptyState('No candidate',
      'There is no rebuild candidate on this instance (<code>rebuild/status.json</code> in the data directory). Live knowledge is all there is.')}`) };
  }
  if (s === 'unreadable') {
    return { kind: 'page', title, body: knowledgeBody(null, state, `<h1>Rebuild candidate</h1><p>${badge('unreadable status', 'err')}
 The candidate's <code>status.json</code> cannot be read as JSON. Nothing is shown from it.</p>`) };
  }
  const labels = `<p>${badge('rebuild candidate (not published)', 'warn')}${s.complete ? badge('complete', 'ok') : badge('incomplete', 'warn')}</p>
<p class="meta">A rebuild writes a new private version of memory next to the live one. This page only reads it: it never
 publishes the candidate or changes live knowledge.${s.complete ? '' : ' The rebuild has not finished: its files are partial or not committed yet.'}</p>`;
  let compare = '';
  const dir = repoOf(deps);
  if (!s.head) {
    compare = emptyState('Nothing to compare yet', `The candidate has no commit until the rebuild finishes (phase: ${esc(s.phase)}).`);
  } else if (dir === null) {
    compare = emptyState('Comparison needs the knowledge repository', 'The candidate commit lives in the live repository\'s object store.');
  } else {
    const live = await resolveRev(dir, 'HEAD');
    const cand = await resolveRev(dir, s.head);
    if (live === null || cand === null) {
      compare = emptyState('Candidate commit not found', 'The commit named by the candidate\'s status is not in the live repository.');
    } else {
      const moved = s.base && !live.startsWith(s.base) && !s.base.startsWith(live)
        ? `<p class="meta">${badge('live moved', 'warn')} Live knowledge changed since the candidate's base (<code>${esc(short(s.base))}</code>):
 the comparison is with live HEAD, so live edits made since then show as differences too.</p>` : '';
      const names = (await git(dir, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-status', '-z', live, cand]))?.toString('utf8') ?? '';
      const numstat = (await git(dir, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--numstat', '-z', live, cand]))?.toString('utf8') ?? '';
      const changed: { status: string; path: string }[] = [];
      const parts = names.split('\0');
      for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) changed.push({ status: parts[i] ?? '', path: parts[i + 1] ?? '' });
      const lines = new Map<string, string>();
      for (const rec of numstat.split('\0')) {
        const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(rec);
        if (m?.[3]) lines.set(m[3], m[1] === '-' ? 'binary' : `+${m[1]} −${m[2]}`);
      }
      const word: Readonly<Record<string, string>> = { A: 'only in the candidate', M: 'changed', D: 'only in live', T: 'type changed' };
      const rows = changed.map((c) => `<tr><td>${a(href('/knowledge/candidate', { path: c.path }, state), esc(c.path), 'data-k-item')}</td>
<td>${esc(word[c.status] ?? c.status)}</td><td>${esc(lines.get(c.path) ?? '')}</td><td>${c.status !== 'A' ? a(href('/knowledge/doc', { path: c.path, rev: null }, state), 'live') : ''}
${c.status !== 'D' ? ` · ${a(href('/knowledge/doc', { path: c.path, rev: cand }, state), 'candidate')}` : ''}</td></tr>`).join('');
      compare = `<h2>Compared with live</h2><p class="meta">Live HEAD <code>${esc(short(live))}</code> → candidate <code>${esc(short(cand))}</code>:
 ${changed.length} file${changed.length === 1 ? '' : 's'} differ.</p>${moved}${changed.length === 0 ? '' : `<table class="k-revs"><thead><tr><th>Path</th><th>Difference</th>
<th>Lines</th><th></th></tr></thead><tbody>${rows}</tbody></table>`}
<p>${a(href('/knowledge/recall', { rev: 'candidate' }, state), 'Try a recall question against the candidate')}</p>`;
      if (path !== null) {
        const [lt, ct] = await Promise.all([readBlobs(dir, live, [path]), readBlobs(dir, cand, [path])]);
        const out = await git(dir, ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-renames', live, cand, '--', path]);
        compare += `<h2>${esc(path)}</h2><p class="meta">live → candidate</p>${changesHtml(sectionChanges(lt.get(path) ?? null, ct.get(path) ?? null))}
${diffHtml(out?.toString('utf8') ?? '')}`;
      }
    }
  }
  const main = `<h1>Rebuild candidate</h1>${labels}${candidateFacts(s)}${compare}`;
  return { kind: 'page', title, body: knowledgeBody(null, state, main) };
}

// ─────────────────────────────── routes ───────────────────────────────

/** This module's stylesheet, appended to the cockpit's (no inline style: CSP). */
export const CSS = `
/* relationships */
.k-rel { padding: 1.05rem 1.15rem .4rem; }
.k-rel > h2 { margin: 0 0 .35rem; font: 600 1.05rem/1.3 var(--sans); letter-spacing: -.012em; text-transform: none; color: var(--fg); }
.k-rel-entries { list-style: none; padding: 0; margin: .8rem 0 0; }
.k-rel-entry { padding: .75rem 0; border-top: 1px solid var(--line); }
.k-date { margin-right: .6rem; font: 500 .78rem/1.4 var(--mono); letter-spacing: .02em; color: var(--fg-2); font-variant-numeric: tabular-nums; }
.k-rel-text { display: block; margin: .4rem 0 .3rem; white-space: pre-wrap; font-size: 1rem; line-height: 1.55; }
.k-ev { margin-right: .4rem; font: 500 .75rem/1.6 var(--mono); }
.k-views, .k-filters, .k-pager { margin: .5rem 0; font: 500 .78rem/1.6 var(--mono); letter-spacing: .04em; color: var(--fg-3); }
.k-views a, .k-filters a, .k-pager a { color: var(--fg-2); text-decoration: none; padding: .15rem 0; }
.k-views a:hover, .k-filters a:hover, .k-pager a:hover { color: var(--accent); }
.k-views strong, .k-filters strong { color: var(--accent); font-weight: 500; box-shadow: 0 1px 0 var(--accent); padding: .15rem 0; }

/* the graph: the profile at the centre, its neighbours on an orbit */
.k-graph { position: relative; margin: 1rem 0 1.6rem; padding: .5rem; border: 1px solid var(--line); background: var(--bg-1); }
.k-graph svg { display: block; max-width: 46rem; height: auto; margin: 0 auto; overflow: visible; }
.k-graph figcaption { padding: .6rem .6rem .3rem; border-top: 1px solid var(--line); }
.k-g-orbit { fill: none; stroke: var(--tick); stroke-width: 1; stroke-dasharray: .1 7; stroke-linecap: round; }
.k-g-ring { fill: none; stroke: var(--line-2); stroke-width: 1; }
.k-g-axis { stroke: var(--line-2); stroke-width: 1; stroke-dasharray: 2 5; }
.k-g-edge { stroke: var(--fg-2); stroke-width: 1.25; } .k-g-edge2 { stroke: var(--line-2); stroke-width: 1; stroke-dasharray: 3 4; }
.k-g-node { fill: var(--bg-1); stroke: var(--fg); stroke-width: 1.5; }
.k-g-center { fill: var(--accent); stroke: var(--bg-1); stroke-width: 4; }
.k-g-halo { fill: none; stroke: var(--accent); stroke-width: 1; }
.k-g-label { fill: var(--fg); font: 500 11px var(--mono); letter-spacing: .06em; text-transform: uppercase; }
.k-g-clabel { font-weight: 700; }
.k-g-elabel { fill: var(--fg-3); font: 500 9.5px var(--mono); letter-spacing: .05em; text-transform: uppercase; paint-order: stroke; stroke: var(--bg-1);
  stroke-width: 6px; stroke-linejoin: round; }
.k-g-link { text-decoration: none; }
.k-g-link:hover .k-g-node, .k-g-link:focus .k-g-node { stroke: var(--accent); fill: var(--accent-soft); }
.k-g-link:hover .k-g-edge, .k-g-link:focus .k-g-edge { stroke: var(--accent); stroke-width: 2; }
.k-g-link:hover .k-g-label, .k-g-link:hover .k-g-elabel, .k-g-link:focus .k-g-elabel { fill: var(--accent); }

/* the timeline: what happened beside what the system learned */
.k-tl { display: block; margin-top: 1.2rem; } @media (min-width: 64rem) { .k-tl { display: grid; grid-template-columns: 1fr 1fr; gap: 2.5rem; } }
.k-tl-col > h2 { margin-top: .6rem; }
.k-tl-day { display: flex; align-items: center; gap: .6rem; margin: 1.5rem 0 .2rem -1.25rem; font: 500 .78rem/1.3 var(--mono); letter-spacing: .04em; color: var(--fg); }
.k-tl-day::before { content: ""; width: 7px; height: 7px; margin-left: -3.5px; border: 1px solid var(--fg-2); background: var(--bg); transform: rotate(45deg); }
.k-tl-col { min-width: 0; }
.k-tl-col > .k-tl-item, .k-tl-col > .k-tl-day { margin-left: 0; }
.k-tl-item { position: relative; margin-left: .2rem; padding: .7rem 0 .75rem 1.25rem; border-left: 1px dotted var(--tick); }
.k-tl-day { margin-left: .2rem; padding-left: 0; }
.k-tl-item::before { content: ""; position: absolute; left: -3px; top: 1.15rem; width: 5px; height: 5px; border-radius: 50%; background: var(--tick); }
.k-tl-item[data-kind="revision"]::before { background: var(--bg); border: 1px solid var(--fg-2); left: -3.5px; }
.k-time { margin-right: .5rem; font: 500 .78rem/1.4 var(--mono); color: var(--fg-2); font-variant-numeric: tabular-nums; }
.k-body { margin: .3rem 0 .1rem; white-space: pre-wrap; overflow-wrap: anywhere; } .k-tl .k-line, .k-body .k-line { margin: .15rem 0; font-size: .9375rem; }
.k-tl-filter { display: flex; flex-wrap: wrap; gap: .6rem 1rem; align-items: center; margin: 1rem 0 .8rem; padding: .7rem .9rem; border: 1px solid var(--line);
  background: var(--bg-1); }
.k-tl-filter label { display: inline-flex; align-items: center; gap: .45rem; font: 500 .72rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase; color: var(--fg-3); }
.k-tl-filter select, .k-tl-filter button { min-height: 2.1rem; }

/* history */
.k-revs { margin: .4rem 0 1.4rem; } .k-revs td:first-child { white-space: nowrap; } .k-revs td { font-size: .875rem; }
.k-revs td a[data-k-item] { text-decoration: none; font-weight: 500; }
.k-changes ul { margin: .35rem 0 .9rem; padding-left: 1.1rem; color: var(--fg-2); font-size: .875rem; } .k-chg { margin: .5rem 0; }
.k-diff { overflow-x: auto; white-space: pre; padding: .8rem 0; line-height: 1.55; }
.k-diff > span { display: inline-block; min-width: 100%; padding: 0 1.1rem; }
.k-dadd { color: var(--ok); background: var(--ok-soft); box-shadow: inset 2px 0 0 var(--ok); }
.k-ddel { color: var(--err); background: var(--err-soft); box-shadow: inset 2px 0 0 var(--err); }
.k-dhunk { color: var(--fg-3); background: var(--bg-2); } .k-dfile { color: var(--fg); font-weight: 600; }
`;

/** This module's script, appended to the cockpit's single script (no inline script: CSP). None is needed. */
export const JS = '';

export const routes: KnowledgeHandler = async (deps, req) => {
  if (req.method !== 'GET') return null;
  switch (req.path) {
    case '/knowledge/relations': return relationsPage(deps, req);
    case '/knowledge/timeline': return timelinePage(deps, req);
    case '/knowledge/history': return historyPage(deps, req);
    case '/knowledge/candidate': return candidatePage(deps, req);
    default: return null;
  }
};
