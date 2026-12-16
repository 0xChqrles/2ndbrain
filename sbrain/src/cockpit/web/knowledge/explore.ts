// Knowledge section (issue #103), part A: what the system remembers and where it came from.
//
//   /knowledge          overview: the kinds of documents that exist, records and claims counted, recent changes, and a
//                       starting point for an empty, a project-only or a populated instance
//   /knowledge/search   memory_search itself (gate/memory.ts memorySearch, the owner's scope: the agents' own SQL), its
//                       hits filtered afterwards (scope, source, dates, claim status) and grouped: synthesized knowledge
//                       (files, by document kind), claims, original records (events, conversation messages)
//   /knowledge/browse   the indexed documents of a kind
//   /knowledge/doc      one entry, readable section by section, each citation opening its record alongside (`cite=`);
//                       any revision of the repository (`rev=`), the stored text exactly (`raw=1`)
//   /knowledge/record   one record: an event with its wording, author, source, time and thread context; a conversation
//                       message; a claim with its evidence and lineage; a file section. Erased and unavailable records are
//                       labelled as such and nothing is reconstructed. `renderRecordAside` is the same view for an aside.
//   /knowledge/person   a profile's identity, resolved through its stored bindings only (`sbrain-entity:` lines →
//                       entities, aliases, merges): linked accounts, mention-only profiles, namesakes kept apart, renames
//
// Everything here reads: the index (knowledge_files, knowledge_index), the records, and the repository through git
// objects (orch/knowledge.ts readBlobs, `git log`), never the working tree. No model call, no write. Identity is never
// inferred from a name, a filename or a conversation: a shared name is shown as a shared name.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { memoryGetFile, memorySearch, type MemoryHit } from '../../../gate/memory.js';
import { activeJournal, localDate } from '../../../orch/day.js';
import { fileScope, git, readBlobs } from '../../../orch/knowledge.js';
import { esc, links } from '../html.js';
import type { KnowledgeDeps, KnowledgeHandler, KnowledgeRequest, KnowledgeResponse } from './context.js';
import { ago, byCloseness, daysFigure, LIFE_CSS, loadLife, longDay, monogram, orbitFigure, personRow, pulse, WEEKS } from './life.js';
import { KnowledgeHttpError } from './context.js';
import { compactCount, DOC_KIND_LABEL, DOC_KINDS, docKind, docLabel, docPathOk, docProject, docTitle, foldName, isUuid,
  journalDay, journalHeading, lineCitations, lineQualifiers, linkedPaths, markers, parseDoc, titleSpellings, type DocKind,
  type ParsedDoc } from './doc.js';
import { a, badge, emptyState, hiddenState, href, knowledgeBody, stamp, stateOf, type State, type SubNav } from './layout.js';

/** This module's stylesheet, appended to the cockpit's (no inline style: CSP). */
export const CSS = `${LIFE_CSS}
/* the memory's home: what is current, the people, the projects, the layers */
.k-now { position: relative; margin: 0 0 2.6rem; padding: 1.3rem 1.5rem 1.2rem; border: 1px solid var(--line-2); background: var(--bg-1); }
.k-now::before { content: ""; position: absolute; left: -1px; top: -1px; bottom: -1px; width: 2px; background: var(--accent); }
.k-now .label span { margin-left: .5rem; text-transform: none; letter-spacing: 0; font-family: var(--sans); color: var(--fg-3); }
.k-now ul { list-style: none; margin: 0 0 .9rem; padding: 0; }
.k-now li { font: 400 1.35rem/1.4 var(--serif); letter-spacing: -.005em; color: var(--fg); text-wrap: pretty; }
.k-now li + li { margin-top: .6rem; padding-top: .6rem; border-top: 1px dotted var(--line-2); }
.k-now li a { text-decoration-color: var(--accent); text-underline-offset: .18em; }
.k-around { display: grid; gap: 1rem 2rem; align-items: center; }
@media (min-width: 72rem) { .k-around { grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); } }
.k-more { margin: .8rem 0 0; font-size: .9rem; }
.k-projects { display: grid; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); gap: .6rem; list-style: none; margin: 0; padding: 0; }
.k-projects > li { position: relative; margin: 0; padding: 1rem 1.1rem; }
.k-projects > li > a[data-k-item] { font: 600 1.1rem/1.3 var(--sans); text-decoration: none; letter-spacing: -.01em; }
.k-projects .k-blurb { white-space: normal; margin: .3rem 0 .6rem; font-family: var(--serif); font-size: 1rem; line-height: 1.45; color: var(--fg-2); }
.k-strata { display: grid; gap: 0; list-style: none; margin: 0 0 1rem; padding: 0; border: 1px solid var(--line); background: var(--bg-1); }
.k-strata > li { position: relative; padding: 1rem 1.2rem 1.1rem; }
.k-strata > li + li { border-top: 1px solid var(--line); }
.k-strata .label { margin: 0 0 .2rem; color: var(--fg-2); }
.k-strata .k-figure { font: 400 1.9rem/1.1 var(--serif); font-variant-numeric: tabular-nums; margin: 0 0 .3rem; }
.k-strata .meta { max-width: 30rem; }
@media (min-width: 48rem) { .k-strata { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .k-strata > li + li { border-top: 0; border-left: 1px solid var(--line); }
  .k-strata > li + li::before { content: "→"; position: absolute; left: -.62rem; top: 1rem; width: 1.2rem; text-align: center; background: var(--bg-1);
    color: var(--fg-3); font: 400 .9rem/1.2 var(--sans); } }
.k-core { margin-bottom: 1rem; }

/* a person's page opens as a portrait, a journal page as a dated diary page */
.k-portrait { display: flex; align-items: center; gap: 1.1rem; margin: 0 0 .9rem; }
.k-portrait h1 { margin: 0; }
.k-portrait .k-mono { width: 4rem; height: 4rem; flex: none; font-size: 1.3rem; border-color: var(--tick); }
.k-portrait .k-blurb { white-space: normal; font: 400 1.08rem/1.4 var(--serif); margin-top: .25rem; }
.k-vitals { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1.4rem; margin: 0 0 .9rem; padding: .7rem .9rem; border: 1px solid var(--line);
  background: var(--bg-1); font-size: .9rem; color: var(--fg-2); }
.k-vitals b { display: block; font: 500 .72rem/1.3 var(--sans); letter-spacing: .06em; text-transform: uppercase; color: var(--fg-3); }
.k-vitals .k-pulse { margin-left: auto; }
.k-day-nav { display: flex; justify-content: space-between; gap: 1rem; margin: 0 0 1rem; font-size: .9rem; }
.k-day-nav a { text-decoration: none; color: var(--fg-2); } .k-day-nav a:hover { color: var(--accent); }
.k-day h1 { font: 400 2.2rem/1.1 var(--serif); letter-spacing: -.015em; }
.k-id { position: relative; z-index: 1; margin-left: .5rem; font-size: .82rem; font-weight: 400; color: var(--fg-3); }

/* how a line is known is its bullet: seen (a record is cited), told (someone reported it), guess (inferred, unverified), bare */
.k-doc .k-sec li.k-line { padding-left: 1.5rem; }
.k-doc .k-sec li.k-line::before { left: .2rem; top: .78rem; width: .5rem; height: .5rem; border-radius: 50%; background: var(--fg); }
.k-doc .k-sec li.k-told::before { background: transparent; box-shadow: inset 0 0 0 1.5px var(--warn); }
.k-doc .k-sec li.k-guess::before { background: transparent; border: 1.5px dotted var(--fg-2); }
.k-doc .k-sec li.k-bare::before { width: .5rem; height: 1.5px; top: 1rem; border-radius: 0; background: var(--tick); }
.k-doc .k-cites { text-transform: none; letter-spacing: 0; margin-left: .15rem; }
.k-doc .k-cites .k-cite { min-width: 1.35rem; padding: 0 .3rem; text-align: center; border-radius: 999px; font: 600 .72rem/1.5 var(--sans); vertical-align: .22em; }
.k-legend { display: flex; flex-wrap: wrap; gap: .3rem 1.3rem; margin: -.8rem 0 1.6rem; font-size: .82rem; color: var(--fg-3); }
.k-legend .k-key-told::before { background: transparent; box-shadow: inset 0 0 0 1.5px var(--warn); }
.k-legend .k-key-guess::before { background: transparent; border: 1.5px dotted var(--fg-2); box-sizing: border-box; }
.k-legend .k-key-src::before { content: "1"; width: auto; height: auto; min-width: 1.2rem; padding: 0 .25rem; border: 1px solid var(--line-2); border-radius: 999px; background: none;
  font: 600 .68rem/1.5 var(--sans); text-align: center; color: var(--fg-2); }
.k-who > a.k-id { font-size: .82rem; font-weight: 400; text-decoration: underline; text-decoration-color: var(--line-2); }
.k-who > a.k-id::after { content: none; }

/* the memory's voice: what was written down and what was said is set in a serif, the interface around it is not */
.k-doc .k-line, .k-quote, .k-ri-snip { font-family: var(--serif); }
.k-doc .k-line { font-size: 1.08rem; line-height: 1.6; }
.k-doc .k-line .k-badge, .k-doc .k-line a.k-cite, .k-doc .k-line .meta { font-family: var(--mono); }
/* the kinds of documents: a grid of numbered cells */
.k-kinds { display: grid; grid-template-columns: repeat(auto-fill, minmax(9.25rem, 1fr)); gap: .5rem; margin: 0 0 1.6rem; padding: 0; list-style: none;
  counter-reset: kind; }
.k-kinds > li { position: relative; counter-increment: kind; border: 1px solid var(--line); background: var(--bg-1); transition: background-color .14s, border-color .14s; }
.k-kinds > li::before { content: ""; position: absolute; inset: -1px; border: 1px solid var(--tick); pointer-events: none; transition: border-color .14s;
  --c: linear-gradient(#000 0 0); --s: 6px 6px no-repeat;
  -webkit-mask: var(--c) top left / var(--s), var(--c) top right / var(--s), var(--c) bottom left / var(--s), var(--c) bottom right / var(--s);
  mask: var(--c) top left / var(--s), var(--c) top right / var(--s), var(--c) bottom left / var(--s), var(--c) bottom right / var(--s); }
.k-kinds > li:hover, .k-kinds > li:focus-within { background: var(--bg-2); } .k-kinds > li:hover::before, .k-kinds > li:focus-within::before { border-color: var(--accent); }
.k-kinds a { display: grid; grid-template-columns: 1fr auto; grid-template-rows: auto 1fr; align-items: end; gap: 1.6rem .5rem; min-height: 6.2rem;
  padding: .7rem .8rem .75rem; text-decoration: none; font: 500 .875rem/1.25 var(--sans); color: var(--fg); }
.k-kinds a:hover { color: var(--fg); } .k-kinds a:focus-visible { outline: none; }
.k-kinds a::before { content: counter(kind, decimal-leading-zero); grid-area: 1 / 1; align-self: start; font: 500 .7rem/1 var(--mono); letter-spacing: .08em;
  color: var(--fg-3); }
.k-kinds a .meta { grid-area: 1 / 2; align-self: start; font: 400 1.25rem/.8 var(--mono); letter-spacing: -.04em; color: var(--fg); font-variant-numeric: tabular-nums; }

/* the overview's two columns */
.k-cols { display: grid; gap: 0 2.5rem; } @media (min-width: 64rem) { .k-cols { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); } }
.k-cols h3 { margin-top: 0; font: 500 .72rem/1.3 var(--mono); letter-spacing: .09em; text-transform: uppercase; color: var(--fg-3); }
.k-cols > div > h3:not(:first-child) { margin-top: 1.4rem; }
.k-log { list-style: none; margin: 0 0 1.2rem; padding: 0 0 0 1.25rem; border-left: 1px dotted var(--tick); }
.k-log > li { position: relative; padding: 0 0 1.15rem; }
.k-log > li::before { content: ""; position: absolute; left: calc(-1.25rem - 3.5px); top: .42rem; width: 6px; height: 6px; border-radius: 50%; background: var(--bg);
  border: 1px solid var(--fg-2); }
.k-log > li.k-owner::before { background: var(--accent); border-color: var(--accent); }
.k-log .k-when { display: block; margin-bottom: .15rem; font: 500 .72rem/1.5 var(--mono); letter-spacing: .06em; color: var(--fg-3); }
.k-log .k-what { display: block; font-weight: 500; }
.k-log .meta { display: block; margin-top: .15rem; }

/* search */
.k-hit .k-snip { margin: .3rem 0 0; max-width: 62rem; color: var(--fg-2); font-size: .875rem; line-height: 1.5; display: -webkit-box; -webkit-line-clamp: 3;
  -webkit-box-orient: vertical; overflow: hidden; }
.k-hit .k-snip.meta { color: var(--fg-3); }
.k-group { margin: 0 0 1rem; }
.k-group > h2 .meta { flex: 0 999 auto; min-width: 0; margin-left: .2rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k-sub > h3 { margin: 1.1rem 0 .35rem; font: 500 .72rem/1.3 var(--mono); letter-spacing: .09em; text-transform: uppercase; color: var(--fg-3); }
.k-facets { display: grid; gap: .5rem; margin: 0 0 .9rem; }
.k-facets > div { display: flex; flex-wrap: wrap; gap: .3rem; align-items: center; }
.k-facets strong { min-width: 6.5rem; font: 500 .72rem/1.3 var(--mono); letter-spacing: .09em; text-transform: uppercase; color: var(--fg-3); }
.k-facets a { display: inline-flex; align-items: center; gap: .4rem; min-height: 1.75rem; padding: 0 .55rem; border: 1px solid var(--line-2); border-radius: 2px;
  background: var(--bg-1); text-decoration: none; font: 500 .8rem/1 var(--sans); color: var(--fg-2); }
.k-facets a:hover { border-color: var(--tick); color: var(--fg); }
.k-facets a .meta { font: 500 .7rem/1 var(--mono); color: var(--fg-3); }
.k-facets a.k-part { border-style: dashed; font-size: .8rem; }
.k-facets a[aria-current] { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.k-dates { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin: 0 0 1.6rem; }
.k-dates > .meta { min-width: 6.5rem; font: 500 .72rem/1.3 var(--mono); letter-spacing: .09em; text-transform: uppercase; }
@media (max-width: 40rem) { .k-dates > .meta { flex-basis: 100%; } .k-facets strong { flex-basis: 100%; } }
.k-dates label { display: inline-flex; align-items: center; gap: .4rem; font: 500 .72rem/1 var(--mono); letter-spacing: .06em; text-transform: uppercase; color: var(--fg-3); }
.k-dates button { min-height: 2.1rem; } .k-dates a { font-size: .86rem; color: var(--fg-2); }

/* one entry */
.k-doc { max-width: 52rem; }
.k-doc > h1 { font-size: 2.15rem; margin-bottom: .6rem; }
.k-doc > p.meta { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .2rem; margin-bottom: .5rem; }
.k-doc > p.meta > code { margin-right: .6rem; }
.k-markers { margin: 0 0 .6rem; font-size: .86rem; color: var(--fg-2); }
.k-actions { display: flex; gap: .2rem; margin: 1rem 0 2rem; padding: .6rem 0; border-block: 1px solid var(--line); overflow-x: auto; scrollbar-width: none; }
.k-actions::-webkit-scrollbar { display: none; }
.k-actions a { display: inline-flex; flex: none; align-items: center; min-height: 1.9rem; padding: 0 .6rem; white-space: nowrap; border: 1px solid transparent; border-radius: 2px; text-decoration: none;
  font: 500 .78rem/1 var(--mono); letter-spacing: .02em; color: var(--fg-2); }
.k-actions a:hover { border-color: var(--line-2); background: var(--bg-2); color: var(--fg); }
.k-sec { position: relative; margin: 0 0 1.9rem; }
.k-sec.k-target::before { content: ""; position: absolute; left: -1rem; top: 0; bottom: 0; width: 1px; background: var(--accent); }
.k-sec > h2 { margin: 0 0 .7rem; font: 600 1.05rem/1.3 var(--sans); letter-spacing: -.012em; text-transform: none; color: var(--fg); }
.k-sec > h2::after { order: 1; } .k-sec > h2 .k-secno { order: 2; } .k-sec > h2 .k-badge { margin: 0; }
.k-secno { font: 500 .72rem/1.4 var(--mono); letter-spacing: .05em; color: var(--fg-3); white-space: nowrap; }
.k-secno a { color: var(--fg-3); text-decoration: none; } .k-secno a:hover { color: var(--accent); }
p.k-secno { display: flex; justify-content: flex-end; margin: 0 0 .3rem; }
.k-sec h3 { margin: 1.1rem 0 .4rem; font-size: .9375rem; color: var(--fg); }
.k-sec ul { margin: .4rem 0 .8rem; padding: 0; list-style: none; }
.k-sec li.k-line { position: relative; padding: .28rem .4rem .28rem 1.15rem; }
.k-sec li.k-line::before { content: ""; position: absolute; left: .15rem; top: .95rem; width: .4rem; height: 1px; background: var(--tick); }
.k-sec p.k-line { margin: .5rem 0; padding: 0 .4rem; margin-inline: -.4rem; }
.k-line { font-size: 1rem; line-height: 1.6; overflow-wrap: anywhere; scroll-margin-top: 6rem; }
.k-line:target { background: var(--accent-soft); box-shadow: inset 2px 0 0 var(--accent); }
.k-sec pre { margin: .5rem 0 .9rem; padding: .8rem .95rem; border: 1px solid var(--line); background: var(--bg-1); }
.k-cites { font: 500 .72rem/2 var(--mono); letter-spacing: .04em; color: var(--fg-3); text-transform: uppercase; white-space: normal; }
.k-cite { display: inline-block; padding: 0 .32rem; border: 1px solid var(--line-2); border-radius: 2px; font: 500 .75rem/1.55 var(--mono); letter-spacing: 0;
  text-transform: none; text-decoration: none; color: var(--fg-2); background: var(--bg-1); }
.k-cite:hover { border-color: var(--accent); color: var(--accent); }
.k-cite[aria-current] { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
.k-cite-erased, .k-cite-unavailable { color: var(--err); border-color: color-mix(in srgb, var(--err) 40%, transparent); text-decoration: line-through; }
.k-opened { margin-left: .4rem; font-size: .8rem; color: var(--accent); }
@media (min-width: 64rem) { .k-opened { display: none; } }
.k-context li.k-self { background: var(--accent-soft); box-shadow: inset 2px 0 0 var(--accent); padding-left: .7rem; }
.k-context .meta { display: block; font: 500 .72rem/1.6 var(--mono); letter-spacing: .05em; text-transform: uppercase; }
.k-context a[data-k-item] { font-weight: 400; color: var(--fg-2); } .k-context a[data-k-item]:hover { color: var(--fg); }
ol.k-list { counter-reset: none; }
.k-namesake { border-color: color-mix(in srgb, var(--warn) 45%, transparent); }
.k-doc > section.item { margin-top: 2.6rem; }
.k-doc > section.item h3 { font: 500 .72rem/1.3 var(--mono); letter-spacing: .09em; text-transform: uppercase; color: var(--fg-3); }
`;

/** This module's script: none (keyboard navigation is the base script's). */
export const JS = '';

export const routes: KnowledgeHandler = async (deps, req) => {
  if (req.method !== 'GET') return null;
  switch (req.path) {
    case '/knowledge':
    case '/knowledge/':
      return overview(deps, req);
    case '/knowledge/search':
      return search(deps, req);
    case '/knowledge/browse':
      return browse(deps, req);
    case '/knowledge/doc':
      return docPage(deps, req);
    case '/knowledge/record':
      return recordPage(deps, req);
    case '/knowledge/person':
      return personPage(deps, req);
    default:
      return null;
  }
};

// ───────────────────────────── shared reads ─────────────────────────────

const SYSTEM_EMAIL = 'sbrain@localhost';
const ERASED_TEXT = 'Erased evidence: the original was deleted on the owner\'s request. Its text is not shown and is not reconstructed.';
const UNAVAILABLE_TEXT = 'Not available in this instance: no record with this id is stored here.';
const FORGOTTEN_CLAIM = '[forgotten]';

/** An indexed file: its scope, its first section's text (title and markers), the indexed time. */
interface FileRow {
  path: string;
  scope: string;
  first: string;
  sections: number;
  changed_at: Date;
}

const byPath = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

async function indexHead(deps: KnowledgeDeps): Promise<string | null> {
  const [r] = await deps.sql<{ head: string }[]>`SELECT head FROM knowledge_index`;
  return r?.head ?? null;
}

async function indexedFiles(deps: KnowledgeDeps): Promise<FileRow[]> {
  const rows = await deps.sql<FileRow[]>`
    SELECT path, min(scope) AS scope, (array_agg(text ORDER BY section))[1] AS first, count(*)::int AS sections,
           max(changed_at) AS changed_at
    FROM knowledge_files GROUP BY path`;
  return [...rows].sort((x, y) => byPath(x.path, y.path));
}

/** A profile as its stored first section says: title and bindings (never its file name). */
interface Profile {
  path: string;
  title: string | null;
  entities: string[];
  mention: string | null;
}

function profilesOf(files: readonly FileRow[]): Profile[] {
  return files.filter((f) => docKind(f.path) === 'person').map((f) => {
    const m = markers(f.first);
    return { path: f.path, title: docTitle(f.first), entities: m.entities, mention: m.mention };
  });
}

/** Merge edges (`merged_into`), to follow a binding or an author to the record it was merged into. */
async function mergeMap(deps: KnowledgeDeps): Promise<Map<string, string>> {
  const rows = await deps.sql<{ id: string; into: string }[]>`
    SELECT id::text, merged_into::text AS into FROM entities WHERE merged_into IS NOT NULL`;
  return new Map(rows.map((r) => [r.id, r.into]));
}

function canonical(merges: ReadonlyMap<string, string>, id: string): string {
  const seen = new Set<string>();
  let cur = id;
  while (merges.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    cur = merges.get(cur) ?? cur;
  }
  return cur;
}

/** The profiles whose stored bindings reach an entity (directly or through merges). */
function profilesForEntity(profiles: readonly Profile[], merges: ReadonlyMap<string, string>, entity: string): Profile[] {
  const target = canonical(merges, entity);
  return profiles.filter((p) => p.entities.some((e) => canonical(merges, e) === target));
}

/** The state of each cited id: a stored record, an erased one, or one this instance does not have. */
type CiteState = 'event' | 'message' | 'claim' | 'erased' | 'unavailable' | 'file';

async function citeStates(deps: KnowledgeDeps, ids: readonly string[]): Promise<Map<string, CiteState>> {
  const out = new Map<string, CiteState>();
  const uuids = [...new Set(ids.filter(isUuid).map((s) => s.toLowerCase()))];
  for (const id of ids) if (!isUuid(id)) out.set(id, /#\d+$/.test(id) ? 'file' : 'unavailable');
  if (uuids.length === 0) return out;
  const sql = deps.sql;
  for (const r of await sql<{ id: string; erased: boolean }[]>`
    SELECT id::text, erased_at IS NOT NULL AS erased FROM events WHERE id = ANY(${uuids}::uuid[])`) out.set(r.id, r.erased ? 'erased' : 'event');
  for (const r of await sql<{ id: string }[]>`SELECT id::text FROM messages WHERE id = ANY(${uuids}::uuid[])`) out.set(r.id, 'message');
  for (const r of await sql<{ id: string; erased: boolean }[]>`
    SELECT id::text, text = ${FORGOTTEN_CLAIM} AS erased FROM claims WHERE id = ANY(${uuids}::uuid[])`) out.set(r.id, r.erased ? 'erased' : 'claim');
  const missing = uuids.filter((u) => !out.has(u));
  if (missing.length > 0) {
    for (const r of await sql<{ id: string }[]>`
      SELECT DISTINCT payload->>'target' AS id FROM audit_log
      WHERE event = 'memory.forget' AND payload->>'target' = ANY(${missing}::text[])`) out.set(r.id, 'erased');
  }
  for (const u of uuids) if (!out.has(u)) out.set(u, 'unavailable');
  return out;
}

/** Recent commits of the repository at `head` (git log, read-only): when, by whom (sbrain or the owner), which paths. */
interface Commit {
  hash: string;
  at: string;
  email: string;
  subject: string;
  paths: string[];
}

async function recentCommits(dir: string, head: string, n: number): Promise<Commit[]> {
  const out = await git(dir, ['log', `-n${n}`, '--no-renames', '--format=%x01%H%x00%cI%x00%ae%x00%s', '--name-only', head, '--']);
  if (out === null) return [];
  return out.toString('utf8').split('\x01').filter((c) => c.trim() !== '').map((c) => {
    const [meta = '', ...rest] = c.split('\n');
    const [hash = '', at = '', email = '', subject = ''] = meta.split('\0');
    return { hash, at, email, subject, paths: rest.map((p) => p.trim()).filter((p) => p !== '') };
  });
}

/** Each path's last change at `head` (time and author), from the whole log; empty without a repository. */
async function lastChanges(deps: KnowledgeDeps, head: string | null): Promise<Map<string, { at: string; owner: boolean }>> {
  const out = new Map<string, { at: string; owner: boolean }>();
  if (!deps.knowledgeDir || !head) return out;
  for (const c of await recentCommits(deps.knowledgeDir, head, 1_000_000)) {
    for (const p of c.paths) if (!out.has(p)) out.set(p, { at: c.at, owner: c.email !== SYSTEM_EMAIL });
  }
  return out;
}

function short(rev: string): string {
  return /^[0-9a-f]{40,64}$/i.test(rev) ? rev.slice(0, 8) : rev;
}

function shortId(id: string): string {
  return isUuid(id) ? id.slice(0, 8) : id;
}

function page(title: string, body: string, status?: number): KnowledgeResponse {
  return status === undefined ? { kind: 'page', title, body } : { kind: 'page', status, title, body };
}

/** The rebuild candidate's head, when `<dataDir>/rebuild/status.json` names one (orch/rebuild.ts). Read only. */
async function candidateHead(deps: KnowledgeDeps): Promise<string | null> {
  if (!deps.dataDir) return null;
  try {
    const s = JSON.parse(await readFile(join(deps.dataDir, 'rebuild', 'status.json'), 'utf8')) as { head?: unknown };
    return typeof s.head === 'string' && /^[0-9a-f]{40,64}$/.test(s.head) ? s.head : null;
  } catch {
    return null;
  }
}

/** A revision name git can resolve (a commit id, `HEAD~2`, a branch); `candidate` is the rebuild candidate's head. */
async function resolveRev(deps: KnowledgeDeps, rev: string): Promise<string | null> {
  if (!deps.knowledgeDir) return null;
  const name = rev === 'candidate' ? await candidateHead(deps) : rev;
  if (!name || name.startsWith('-') || !/^[\w./~^@{}-]+$/.test(name)) return null;
  const out = await git(deps.knowledgeDir, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]);
  return out === null ? null : out.toString('utf8').trim();
}

// ───────────────────────────── overview ─────────────────────────────

/** What a document says first: its first line of prose (not a marker, a heading or a list mark), without citations. */
function blurb(first: string): string | null {
  for (const raw of first.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || /^sbrain-[\w-]+:/.test(line) || line.startsWith('<!--')) continue;
    const text = lineCitations(line.replace(/^[-*]\s+/, '')).text.trim();
    if (text) return text.length > 160 ? `${text.slice(0, 157)}…` : text;
  }
  return null;
}

/** The profiles with every entity id that reaches each one (its bindings and whatever was merged into them). */
async function lifeProfiles(deps: KnowledgeDeps, files: readonly FileRow[]): Promise<{ path: string; name: string; ids: string[] }[]> {
  const merges = await mergeMap(deps);
  return profilesOf(files).map((p) => {
    const mine = new Set(p.entities.map((e) => canonical(merges, e)));
    const ids = new Set(p.entities);
    for (const from of merges.keys()) if (mine.has(canonical(merges, from))) ids.add(from);
    for (const id of mine) ids.add(id);
    return { path: p.path, name: docLabel(p.path, p.title), ids: [...ids].filter(isUuid) };
  });
}

/** Journal pages by their day. */
function journalPages(files: readonly FileRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of files) {
    const day = journalDay(f.path);
    if (day) out.set(day, f.path);
  }
  return out;
}

/** The lines of the memory index's "Now" section: what the agents hold as current, as written. */
async function nowLines(deps: KnowledgeDeps): Promise<string[]> {
  const rows = await deps.sql<{ text: string }[]>`SELECT text FROM knowledge_files WHERE path = 'MEMORY.md' ORDER BY section`;
  const now = rows.find((r) => /^##\s+now\s*$/i.test(r.text.split('\n')[0] ?? ''));
  if (!now) return [];
  return now.text.split('\n').slice(1).map((l) => l.trim()).filter((l) => /^[-*]\s+/.test(l))
    .map((l) => lineCitations(l.replace(/^[-*]\s+/, '')).text.trim()).filter(Boolean).slice(0, 6);
}

async function overview(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  const sql = deps.sql;
  const [files, head] = await Promise.all([indexedFiles(deps), indexHead(deps)]);
  const [c] = await sql<{ events: number; erased: number; messages: number; threads: number; claims: number; sources: number }[]>`
    SELECT (SELECT count(*) FROM events WHERE erased_at IS NULL)::int AS events,
           (SELECT count(*) FROM events WHERE erased_at IS NOT NULL)::int AS erased,
           (SELECT count(*) FROM messages)::int AS messages, (SELECT count(*) FROM threads)::int AS threads,
           (SELECT count(*) FROM claims WHERE upper_inf(recorded))::int AS claims,
           (SELECT count(*) FROM sources)::int AS sources`;
  const statuses = await sql<{ status: string; n: number }[]>`
    SELECT status, count(*)::int AS n FROM claims WHERE upper_inf(recorded) GROUP BY status ORDER BY status`;
  const counts = c ?? { events: 0, erased: 0, messages: 0, threads: 0, claims: 0, sources: 0 };
  const kinds = kindCounts(files);
  const known = new Set(files.map((f) => f.path));
  const titles = new Map(files.map((f) => [f.path, docTitle(f.first)]));
  const parts: string[] = [`<div class="ph"><p class="eyebrow">Memory${head ? ` · as of <b>${esc(short(head))}</b>` : ''}</p>
<h1>Knowledge <span>a life, as the agents remember it</span></h1></div>`];

  if (files.length === 0 && counts.events + counts.messages + counts.claims === 0) {
    parts.push(howMemoryArrives('Nothing indexed yet'));
    return page('Knowledge', knowledgeBody('home', state, parts.join('\n')));
  }

  // Now: what the index holds as current, in the memory's own words.
  const now = known.has('MEMORY.md') ? await nowLines(deps) : [];
  if (now.length > 0) {
    parts.push(`<section class="k-now" aria-label="Now"><p class="label">Now <span>what the memory holds as current</span></p><ul>${now.map((line) => {
      let html = esc(line);
      for (const path of linkedPaths(line, 'MEMORY.md', known)) {
        html = html.replace(esc(path), a(href('/knowledge/doc', { path, cite: null }, state), esc(docLabel(path, titles.get(path) ?? null))));
      }
      return `<li>${html}</li>`;
    }).join('')}</ul><p class="meta">${docLink('MEMORY.md', 'Open the memory index', state)}</p></section>`);
  }
  if (counts.events + counts.messages + counts.claims === 0) parts.push(howMemoryArrives('No records imported yet'));

  // The days and the people: counted from the records through the profiles' bindings.
  const life = await loadLife(deps, req.timeZone, await lifeProfiles(deps, files));
  const pages = journalPages(files);
  if (life.days.size > 0 || [...pages.keys()].some((d) => d >= life.start)) {
    parts.push(`<h2>The last ${WEEKS} weeks <span class="meta">${a(href('/knowledge/timeline', { path: null, from: null, to: null, offset: null }, state), 'the whole timeline')}${
      pages.size ? ` · ${a(href('/knowledge/browse', { kind: 'journal', scope: null }, state), 'the journal')}` : ''}</span></h2>${daysFigure(life, pages, state)}`);
  }
  if (life.people.length > 0) {
    const first = new Map(files.map((f) => [f.path, f.first]));
    const ordered = byCloseness(life.people);
    const shown = ordered.slice(0, 6);
    parts.push(`<h2>People around you <span class="meta">${life.people.length}</span></h2><div class="k-around">${orbitFigure(life.people, life.today, req.timeZone, state)}
<div><ul class="k-people">${shown.map((p) => personRow(p, blurb(first.get(p.path) ?? ''), '', life.today, req.timeZone, state)).join('')}</ul>
<p class="k-more">${a(href('/knowledge/browse', { kind: 'person', scope: null }, state), `All ${life.people.length} people →`)}</p></div></div>`);
  }

  const projects = projectsOf(files);
  if (projects.length > 0) {
    parts.push(`<h2>Projects <span class="meta">${projects.length}</span></h2><ul class="k-projects">${projects.map((p) => `<li class="item">${p.index
      ? docLink(p.index.path, docTitle(p.index.first) ?? p.slug, state) : `<strong>${esc(p.slug)}</strong>`}
${p.index && blurb(p.index.first.replace(/^#[^\n]*\n/, '')) ? `<p class="k-blurb">${esc(blurb(p.index.first.replace(/^#[^\n]*\n/, '')) ?? '')}</p>` : ''}
<p class="meta">${p.count} document${p.count === 1 ? '' : 's'} · ${a(href('/knowledge/browse', { kind: null, scope: `project:${p.slug}` }, state), 'browse')}</p></li>`).join('')}</ul>`);
  }

  // How the memory is built: what was witnessed, what is believed from it, what was written down.
  parts.push(`<h2>How this memory is built</h2><ol class="k-strata">
<li><p class="label">Witnessed</p><p class="k-figure">${counts.events + counts.messages}</p>
<p class="meta">${counts.events} original record${counts.events === 1 ? '' : 's'} from ${counts.sources} source${counts.sources === 1 ? '' : 's'}${
    counts.erased ? ` (${counts.erased} erased)` : ''}, ${counts.messages} message${counts.messages === 1 ? '' : 's'} in ${counts.threads} conversation${
    counts.threads === 1 ? '' : 's'} with the agents. Kept as they were said.</p></li>
<li><p class="label">Believed</p><p class="k-figure">${counts.claims}</p>
<p class="meta">Current claim${counts.claims === 1 ? '' : 's'}, each with its evidence and how sure it is${statuses.length ? `: ${statuses.map((s) =>
    a(href('/knowledge/search', { status: s.status, kind: 'claim' }, state), `${esc(s.status)} ${s.n}`)).join(', ')}` : ''}.</p></li>
<li><p class="label">Written down</p><p class="k-figure">${files.length}</p>
<p class="meta">Document${files.length === 1 ? '' : 's'} the agents keep and rewrite, in ${kinds.length} kind${kinds.length === 1 ? '' : 's'}. ${
    a(href('/knowledge/browse', { kind: null, scope: null }, state), 'Browse them')}.</p></li></ol>`);

  if (kinds.length > 0) {
    parts.push(`<h2>The library <span class="meta">${files.length}</span></h2><ul class="k-kinds">${kinds.map(([k, n]) =>
      `<li>${a(href('/knowledge/browse', { kind: k, scope: null }, state), `${esc(DOC_KIND_LABEL[k])} <span class="meta">${n}</span>`, 'data-k-item')}</li>`).join('')}</ul>`);
  }
  const core = files.filter((f) => docKind(f.path) === 'core');
  if (core.length > 0) {
    parts.push(`<h3>Core files</h3><ul class="k-list k-core">${core.map((f) => `<li>${docLink(f.path, docTitle(f.first), state)}
 <span class="meta"><code>${esc(f.path)}</code></span></li>`).join('')}</ul>`);
  }

  const recent = deps.knowledgeDir && head ? await recentCommits(deps.knowledgeDir, head, 12) : [];
  if (recent.length > 0) {
    parts.push(`<h2>What the memory learned lately <span class="meta">${recent.length}</span></h2><ol class="k-log">${recent.map((cm) => `<li${
      cm.email === SYSTEM_EMAIL ? '' : ' class="k-owner"'}><span class="k-when">${esc(stamp(cm.at, req.timeZone))} · <code>${esc(short(cm.hash))}</code></span>
 <span class="k-what">${cm.email === SYSTEM_EMAIL ? badge('sbrain', 'muted') : badge('owner edit', 'info')} ${esc(cm.subject)}</span>
 <span class="meta">${cm.paths.filter((p) => known.has(p)).slice(0, 6).map((p) => docLink(p, titles.get(p) ?? null, state)).join(', ')}${
   cm.paths.length > 6 ? ` +${cm.paths.length - 6}` : ''}</span></li>`).join('')}</ol>`);
  } else if (files.length > 0) {
    const latest = [...files].sort((x, y) => y.changed_at.getTime() - x.changed_at.getTime() || byPath(x.path, y.path)).slice(0, 10);
    parts.push(`<h2>Recently indexed</h2><ul class="k-list">${latest.map((f) => `<li>${docLink(f.path, docTitle(f.first), state)}
 <span class="meta">${esc(stamp(f.changed_at, req.timeZone))}</span></li>`).join('')}</ul>`);
  }
  return page('Knowledge', knowledgeBody('home', state, parts.join('\n')));
}

function howMemoryArrives(title: string): string {
  return emptyState(title, 'How memory gets here: register a source (<code>sbrain source add</code>) or import an export '
    + '(<code>sbrain import claude|chatgpt</code>); <code>sbrain serve</code> ingests the records. The main agent and the nightly '
    + 'consolidation write what they learn into the knowledge repository, and the search index follows its HEAD. Records are '
    + 'searchable as soon as they are stored; documents as soon as they are committed.');
}

function kindCounts(files: readonly FileRow[]): [DocKind, number][] {
  const n = new Map<DocKind, number>();
  for (const f of files) {
    const k = docKind(f.path);
    n.set(k, (n.get(k) ?? 0) + 1);
  }
  return DOC_KINDS.filter((k) => n.has(k)).map((k) => [k, n.get(k) ?? 0]);
}

function projectsOf(files: readonly FileRow[]): { slug: string; index: FileRow | null; count: number }[] {
  const by = new Map<string, { slug: string; index: FileRow | null; count: number }>();
  for (const f of files) {
    const slug = docProject(f.path);
    if (!slug) continue;
    const p = by.get(slug) ?? { slug, index: null, count: 0 };
    p.count++;
    if (f.path === `projects/${slug}/PROJECT.md`) p.index = f;
    by.set(slug, p);
  }
  return [...by.values()].sort((x, y) => byPath(x.slug, y.slug));
}

function docLink(path: string, title: string | null, state: State, extra: Record<string, string | null> = {}): string {
  return a(href('/knowledge/doc', { path, cite: null, ...extra }, state), esc(docLabel(path, title)), 'data-k-item');
}

// ───────────────────────────── search ─────────────────────────────

/** memory_search's limit for the page: every hit, in one run (filters apply afterwards). */
const EVERY_HIT = 2 ** 31 - 1;
/** Hits shown per group on the grouped page, and per page once a group is selected (paging is presentation only). */
const PER_GROUP = 8;
const PAGE = 25;

type Group = 'knowledge' | 'claim' | 'record';
const GROUP_LABEL: Readonly<Record<Group, string>> = {
  knowledge: 'Synthesized knowledge', claim: 'Claims', record: 'Original records',
};
const GROUP_HINT: Readonly<Record<Group, string>> = {
  knowledge: 'sections of knowledge files, written by the agents or the owner',
  claim: 'current beliefs with provenance and status',
  record: 'events from sources and turns of the owner\'s conversations, as stored',
};

function groupOf(h: MemoryHit): Group {
  return h.type === 'file' ? 'knowledge' : h.type === 'claim' ? 'claim' : 'record';
}

interface ScopedHit extends MemoryHit {
  scope: string;
  day: string;
}

async function scopesOf(deps: KnowledgeDeps, hits: readonly MemoryHit[], tz: string): Promise<ScopedHit[]> {
  const ids = (t: MemoryHit['type']) => hits.filter((h) => h.type === t).map((h) => h.id);
  const sql = deps.sql;
  const scope = new Map<string, string>();
  const ev = ids('event');
  const cl = ids('claim');
  const ms = ids('message');
  if (ev.length) for (const r of await sql<{ id: string; scope: string }[]>`SELECT id::text, scope FROM events WHERE id = ANY(${ev}::uuid[])`) scope.set(r.id, r.scope);
  if (cl.length) for (const r of await sql<{ id: string; scope: string }[]>`SELECT id::text, scope FROM claims WHERE id = ANY(${cl}::uuid[])`) scope.set(r.id, r.scope);
  if (ms.length) {
    for (const r of await sql<{ id: string; scope: string }[]>`
      SELECT m.id::text, t.scope FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.id = ANY(${ms}::uuid[])`) scope.set(r.id, r.scope);
  }
  return hits.map((h) => ({ ...h, scope: h.type === 'file' ? fileScope(h.id.replace(/#\d+$/, '')) : scope.get(h.id) ?? 'main',
    day: localDate(new Date(h.occurred_at), tz) }));
}

interface Filters {
  kind: string | null;
  scope: string | null;
  source: string | null;
  from: string | null;
  to: string | null;
  status: string | null;
}

function filtersOf(state: State): Filters {
  const day = (s: string | undefined) => (s && /^\d{4}-\d\d-\d\d$/.test(s) ? s : null);
  return { kind: state.kind ?? null, scope: state.scope ?? null, source: state.source ?? null, from: day(state.from),
    to: day(state.to), status: state.status ?? null };
}

function hitKind(h: MemoryHit): DocKind | null {
  return h.type === 'file' ? docKind(h.id.replace(/#\d+$/, '')) : null;
}

function passes(h: ScopedHit, f: Filters, skip: keyof Filters | null = null): boolean {
  if (skip !== 'kind' && f.kind) {
    const g = groupOf(h);
    if ((DOC_KINDS as readonly string[]).includes(f.kind) ? hitKind(h) !== f.kind : g !== f.kind) return false;
  }
  if (skip !== 'scope' && f.scope && h.scope !== f.scope) return false;
  if (skip !== 'source' && f.source && h.source !== f.source) return false;
  if (skip !== 'from' && f.from && h.day < f.from) return false;
  if (skip !== 'to' && f.to && h.day > f.to) return false;
  if (skip !== 'status' && f.status && !(h.type === 'claim' && h.status === f.status)) return false;
  return true;
}

/**
 * Every hit of memory_search for `q`, in its own ranking, from one run of it. Paging through it 500 at a time ran the
 * whole ranked query once per page: 29 runs and 11 s for a word in 14,000 records, minutes for a common one (D-417).
 */
function allHits(deps: KnowledgeDeps, q: string): Promise<MemoryHit[]> {
  return memorySearch(deps.sql, null, q, EVERY_HIT);
}

const SOURCE_LABEL: Readonly<Record<string, string>> = { knowledge: 'knowledge files', thread: 'conversations', memory: 'claims' };

async function search(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  const q = (state.q ?? '').trim();
  if (q === '') {
    return page('Search', knowledgeBody('search', state, `<h1>Search</h1>${emptyState('Type a question or a few words',
      'Search runs the agents\' own memory search (any of the words; accents ignored) over knowledge files, claims, records '
      + 'and conversations. Press <kbd>/</kbd> to focus the box, <kbd>j</kbd>/<kbd>k</kbd> to move between results.')}`));
  }
  const f = filtersOf(state);
  const hits = await scopesOf(deps, await allHits(deps, q), req.timeZone);
  const kept = hits.filter((h) => passes(h, f));
  const titles = await fileTitles(deps, kept.filter((h) => h.type === 'file').map((h) => h.id.replace(/#\d+$/, '')));
  const parts: string[] = [`<h1>Search <span class="meta">${esc(q)}</span></h1>`];
  const groups = (['knowledge', 'claim', 'record'] as Group[]).map((g) => [g, kept.filter((h) => groupOf(h) === g)] as const);
  parts.push(`<p class="meta">${kept.length} result${kept.length === 1 ? '' : 's'}${hits.length !== kept.length
    ? ` (of ${hits.length} before filters)` : ''} from memory_search, the agents' own search, with no scope restriction: ${
    groups.map(([g, l]) => `${esc(GROUP_LABEL[g])} ${l.length}`).join(' · ')}.</p>`);
  parts.push(facets(hits, f, state));
  parts.push(dateForm(state));

  const selected = f.kind ? ((DOC_KINDS as readonly string[]).includes(f.kind) ? 'knowledge' : f.kind as Group) : null;
  if (kept.length === 0) {
    parts.push(emptyState('No result', hits.length > 0 ? `Nothing matches these filters. ${a(href('/knowledge/search', { q }, {}), 'Clear the filters')}.`
      : 'memory_search found nothing for these words. Try other words, another language or a name.'));
  } else if (selected) {
    const list = kept;
    const offset = Math.max(0, Math.floor(Number(state.offset ?? 0)) || 0);
    const slice = list.slice(offset, offset + PAGE);
    parts.push(`<section class="k-group"><h2>${esc(f.kind && f.kind !== selected ? DOC_KIND_LABEL[f.kind as DocKind] : GROUP_LABEL[selected])}
 <span class="meta">${offset + 1}–${offset + slice.length} of ${list.length}</span></h2>
${selected === 'knowledge' ? fileGroups(slice, titles, state, req.timeZone) : `<ul class="k-list">${slice.map((h) => hitItem(h, titles, state, req.timeZone)).join('')}</ul>`}
<p class="buttons">${offset > 0 ? a(href('/knowledge/search', { offset: Math.max(0, offset - PAGE) || null }, state), '← Previous') : ''}
${offset + PAGE < list.length ? a(href('/knowledge/search', { offset: offset + PAGE }, state), 'Next →') : ''}
${a(href('/knowledge/search', { kind: null, offset: null }, state), 'All groups')}</p></section>`);
  } else {
    for (const [g, list] of groups) {
      if (list.length === 0) continue;
      const shown = list.slice(0, PER_GROUP);
      parts.push(`<section class="k-group"><h2>${esc(GROUP_LABEL[g])} <span class="meta">${list.length} · ${esc(GROUP_HINT[g])}</span></h2>
${g === 'knowledge' ? fileGroups(shown, titles, state, req.timeZone) : `<ul class="k-list">${shown.map((h) => hitItem(h, titles, state, req.timeZone)).join('')}</ul>`}
${list.length > shown.length ? `<p>${a(href('/knowledge/search', { kind: g, offset: null }, state), `All ${list.length} ${esc(GROUP_LABEL[g].toLowerCase())} →`)}</p>` : ''}</section>`);
    }
  }
  parts.push(`<p class="meta">${a(href('/knowledge/recall', { q }, state), 'What would the agent retrieve for this question?')}</p>`);
  return page(`Search: ${q}`, knowledgeBody('search', state, parts.join('\n')));
}

async function fileTitles(deps: KnowledgeDeps, paths: readonly string[]): Promise<Map<string, string | null>> {
  const uniq = [...new Set(paths)];
  if (uniq.length === 0) return new Map();
  const rows = await deps.sql<{ path: string; first: string }[]>`
    SELECT path, (array_agg(text ORDER BY section))[1] AS first FROM knowledge_files WHERE path = ANY(${uniq}::text[]) GROUP BY path`;
  return new Map(rows.map((r) => [r.path, docTitle(r.first)]));
}

function fileGroups(hits: readonly ScopedHit[], titles: ReadonlyMap<string, string | null>, state: State, tz: string): string {
  const by = new Map<DocKind, ScopedHit[]>();
  for (const h of hits) {
    const k = hitKind(h) ?? 'other';
    by.set(k, [...(by.get(k) ?? []), h]);
  }
  return DOC_KINDS.filter((k) => by.has(k)).map((k) => `<div class="k-sub"><h3>${esc(DOC_KIND_LABEL[k])}</h3>
<ul class="k-list">${(by.get(k) ?? []).map((h) => hitItem(h, titles, state, tz)).join('')}</ul></div>`).join('');
}

function hitItem(h: ScopedHit, titles: ReadonlyMap<string, string | null>, state: State, tz: string): string {
  const scope = h.scope !== 'main' ? badge(h.scope, 'muted') : '';
  if (h.type === 'file') {
    const m = /^(.*)#(\d+)$/.exec(h.id);
    const path = m?.[1] ?? h.id;
    const section = m?.[2] ?? '0';
    const link = a(`${href('/knowledge/doc', { path, section, cite: null, rev: null }, state)}#s${section}`,
      esc(docLabel(path, titles.get(path) ?? null)), 'data-k-item');
    return `<li class="k-hit">${badge('synthesized', 'info')}${link} <span class="meta"><code>${esc(h.id)}</code></span> ${scope}
<p class="k-snip meta">${links(esc(h.snippet))}</p></li>`;
  }
  const link = a(href('/knowledge/record', { id: h.id }, state), h.type === 'claim' ? `Claim ${esc(shortId(h.id))}`
    : h.type === 'message' ? `Conversation message ${esc(shortId(h.id))}` : `Record ${esc(shortId(h.id))}`, 'data-k-item');
  const head = h.type === 'claim'
    ? `${badge('claim', 'info')}${statusBadge(h.status ?? '')}${h.kind ? badge(h.kind, 'muted') : ''}`
    : badge(h.type === 'message' ? 'conversation' : 'original', 'ok');
  const meta = [h.type === 'claim' ? '' : esc(SOURCE_LABEL[h.source] ?? h.source), h.author ? esc(h.author) : '',
    tz ? esc(stamp(h.occurred_at, tz)) : ''].filter(Boolean).join(' · ');
  return `<li class="k-hit">${head}${link} <span class="meta">${meta}</span> ${scope}<p class="k-snip">${links(esc(h.snippet))}</p></li>`;
}

function statusBadge(status: string): string {
  const tone = status === 'confirmed' || status === 'observed' ? 'ok' : status === 'superseded' || status === 'retracted'
    || status === 'rejected' ? 'err' : 'warn';
  return badge(status, tone);
}

function facets(hits: readonly ScopedHit[], f: Filters, state: State): string {
  const dims: { key: 'kind' | 'scope' | 'source' | 'status'; label: string; value: (h: ScopedHit) => string[]; name: (v: string) => string }[] = [
    { key: 'kind', label: 'Kind', value: (h) => [groupOf(h), ...(hitKind(h) ? [hitKind(h) as string] : [])],
      name: (v) => (GROUP_LABEL as Record<string, string>)[v] ?? DOC_KIND_LABEL[v as DocKind] ?? v },
    { key: 'scope', label: 'Scope', value: (h) => [h.scope], name: (v) => v },
    { key: 'source', label: 'Source', value: (h) => [h.source], name: (v) => SOURCE_LABEL[v] ?? v },
    { key: 'status', label: 'Claim status', value: (h) => (h.type === 'claim' && h.status ? [h.status] : []), name: (v) => v },
  ];
  const groupsOrder = ['knowledge', ...DOC_KINDS, 'claim', 'record'];
  const out = dims.map((d) => {
    const n = new Map<string, number>();
    for (const h of hits) if (passes(h, f, d.key)) for (const v of d.value(h)) n.set(v, (n.get(v) ?? 0) + 1);
    const cur = f[d.key];
    if (cur && !n.has(cur)) n.set(cur, 0);
    if (n.size === 0) return '';
    const values = [...n.keys()].sort((x, y) => d.key === 'kind' ? groupsOrder.indexOf(x) - groupsOrder.indexOf(y) : byPath(x, y));
    if (values.length < 2 && !cur) return '';
    return `<div><strong>${esc(d.label)}</strong> ${values.map((v) => (cur === v
      ? `${a(href('/knowledge/search', { [d.key]: null, offset: null }, state), `${esc(d.name(v))} ×`, 'aria-current="true" title="Remove this filter"')}`
      : a(href('/knowledge/search', { [d.key]: v, offset: null }, state), `${esc(d.name(v))} <span class="meta">${n.get(v) ?? 0}</span>`,
        d.key === 'kind' && !(v in GROUP_LABEL) ? 'class="k-part"' : ''))).join(' ')}</div>`;
  }).filter(Boolean);
  return out.length ? `<nav class="k-facets" aria-label="Filters">${out.join('')}</nav>` : '';
}

function dateForm(state: State): string {
  return `<form class="k-dates" method="get" action="/knowledge/search"><span class="meta">Dates</span>
<label>from <input type="date" name="from" value="${esc(state.from ?? '')}"></label>
<label>to <input type="date" name="to" value="${esc(state.to ?? '')}"></label>${hiddenState(state, ['from', 'to', 'offset'])}
<button type="submit">Apply</button>${state.from || state.to ? a(href('/knowledge/search', { from: null, to: null, offset: null }, state), 'clear dates') : ''}</form>`;
}

// ───────────────────────────── browse ─────────────────────────────

async function browse(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  const files = await indexedFiles(deps);
  const scope = state.scope ?? null;
  const inScope = scope ? files.filter((f) => f.scope === scope) : files;
  const kind = state.kind && (DOC_KINDS as readonly string[]).includes(state.kind) ? state.kind as DocKind : null;
  const parts: string[] = [];
  const scopes = [...new Set(files.map((f) => f.scope))].sort(byPath);
  const scopeNav = scopes.length > 1 ? `<nav class="k-facets" aria-label="Scope"><div><strong>Scope</strong> ${[null, ...scopes].map((s) =>
    a(href('/knowledge/browse', { scope: s }, state), esc(s ?? 'all'), (s ?? null) === scope ? 'aria-current="true"' : '')).join(' ')}</div></nav>` : '';
  if (!kind) {
    parts.push(`<h1>Browse${scope ? ` <span class="meta">${esc(scope)}</span>` : ''}</h1>${scopeNav}`);
    const kinds = kindCounts(inScope);
    if (kinds.length === 0) {
      parts.push(howMemoryArrives('No document indexed'));
    } else {
      parts.push(`<ul class="k-kinds">${kinds.map(([k, n]) =>
        `<li>${a(href('/knowledge/browse', { kind: k }, state), `${esc(DOC_KIND_LABEL[k])} <span class="meta">${n}</span>`, 'data-k-item')}</li>`).join('')}</ul>`);
      const projects = projectsOf(inScope);
      if (projects.length > 0) {
        parts.push(`<h2>Projects</h2><ul class="k-list">${projects.map((p) => `<li>${p.index ? docLink(p.index.path, docTitle(p.index.first), state)
          : `<strong>${esc(p.slug)}</strong>`} <span class="meta">${p.count} · ${a(href('/knowledge/browse', { kind: null, scope: `project:${p.slug}` }, state),
          'its documents')}</span></li>`).join('')}</ul>`);
      }
    }
    return page('Browse', knowledgeBody('browse', state, parts.join('\n')));
  }
  const head = await indexHead(deps);
  const changes = await lastChanges(deps, head);
  const sub: SubNav = kind === 'person' ? 'people' : kind === 'journal' ? 'journal' : 'browse';
  let list = inScope.filter((f) => docKind(f.path) === kind);
  if (kind === 'journal' || kind === 'note' || kind === 'archive') list = [...list].reverse();
  parts.push(`<h1>${esc(DOC_KIND_LABEL[kind])} <span class="meta">${list.length}${scope ? ` · ${esc(scope)}` : ''}</span></h1>${scopeNav}`);
  parts.push(`<p class="meta">${a(href('/knowledge/browse', { kind: null }, state), '← The library')}</p>`);
  if (list.length === 0) parts.push(emptyState('No document of this kind', 'Nothing of this kind is indexed in this scope.'));
  else if (kind === 'person') {
    const life = await loadLife(deps, req.timeZone, (await lifeProfiles(deps, files)).filter((p) => list.some((f) => f.path === p.path)));
    const row = new Map(list.map((f) => [f.path, f]));
    parts.push(`<p class="meta">Ordered by how much was heard from each lately. The bars are records per week over ${WEEKS} weeks; the last four are lit.</p>
<ul class="k-people">${byCloseness(life.people).map((p) => {
      const f = row.get(p.path);
      const m = markers(f?.first ?? '');
      const tags = [m.mention ? badge('no linked account', 'warn') : '', m.entities.length > 1 ? badge(`${m.entities.length} linked accounts`, 'info') : '',
        m.entities.length === 0 && !m.mention ? badge('no stored binding', 'muted') : '', changes.get(p.path)?.owner ? badge('owner edit', 'info') : '',
        a(href('/knowledge/person', { path: p.path }, state), 'identity', 'class="k-id"')].join('');
      return personRow(p, blurb(f?.first ?? ''), tags, life.today, req.timeZone, state);
    }).join('')}</ul>`);
  } else {
    if (kind === 'journal') {
      const life = await loadLife(deps, req.timeZone, []);
      parts.push(daysFigure(life, journalPages(files), state));
    }
    parts.push(`<ul class="k-list">${list.map((f) => {
      const ch = changes.get(f.path);
      const tags = ch?.owner ? badge('owner edit', 'info') : '';
      const when = ch ? `changed ${esc(stamp(ch.at, req.timeZone))}` : `indexed ${esc(stamp(f.changed_at, req.timeZone))}`;
      const day = journalDay(f.path);
      return `<li>${day ? a(href('/knowledge/doc', { path: f.path, cite: null }, state), esc(longDay(day)), 'data-k-item') : docLink(f.path, docTitle(f.first), state)} ${tags}<span class="meta"><code>${esc(f.path)}</code> · ${f.sections} section${
        f.sections === 1 ? '' : 's'} · ${when}</span></li>`;
    }).join('')}</ul>`);
  }
  return page(DOC_KIND_LABEL[kind], knowledgeBody(sub, state, parts.join('\n')));
}

// ───────────────────────────── one entry ─────────────────────────────

interface Loaded {
  raw: string;
  /** The commit read; null when the text came from the index alone (no repository). */
  commit: string | null;
  live: boolean;
  candidate: boolean;
}

/** A document's text at `rev` (git objects), or live: at the index's commit, else as indexed. Null when absent. */
async function loadDoc(deps: KnowledgeDeps, path: string, rev: string | null): Promise<Loaded | null> {
  const head = await indexHead(deps);
  if (rev !== null) {
    if (!deps.knowledgeDir) throw new KnowledgeHttpError(404, 'revisions need the knowledge repository, which this instance has not attached');
    const commit = await resolveRev(deps, rev);
    if (commit === null) throw new KnowledgeHttpError(404, 'unknown revision');
    const raw = (await readBlobs(deps.knowledgeDir, commit, [path])).get(path);
    if (raw === undefined) return null;
    return { raw, commit, live: commit === head, candidate: commit === await candidateHead(deps) };
  }
  if (deps.knowledgeDir && head) {
    try {
      const raw = (await readBlobs(deps.knowledgeDir, head, [path])).get(path);
      if (raw !== undefined) return { raw, commit: head, live: true, candidate: false };
    } catch { /* the repository is unreadable: the index below */ }
  }
  const f = await memoryGetFile(deps.sql, null, path);
  return f ? { raw: f.text, commit: f.commit, live: true, candidate: false } : null;
}

async function docPage(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  const path = req.url.searchParams.get('path') ?? '';
  if (!docPathOk(path)) throw new KnowledgeHttpError(400, 'a document path is required');
  const rev = state.rev ?? null;
  const loaded = await loadDoc(deps, path, rev);
  if (!loaded) {
    return page('Not found', knowledgeBody('browse', state, `<h1>${esc(path)}</h1>${emptyState('No such document',
      rev ? `This path does not exist at revision <code>${esc(short(rev))}</code>. ${a(href('/knowledge/doc', { path, rev: null }, state), 'Try the live version')}.`
        : `This path is not indexed. ${a(href('/knowledge/browse', {}, state), 'Browse the indexed documents')}.`)}`), 404);
  }
  const doc = parseDoc(path, loaded.raw);
  const raw = req.url.searchParams.get('raw') === '1';
  const cite = (req.url.searchParams.get('cite') ?? '').trim().toLowerCase() || null;
  const target = /^\d+$/.test(req.url.searchParams.get('section') ?? '') ? Number(req.url.searchParams.get('section')) : null;
  const files = await indexedFiles(deps);
  const ids = [...new Set(doc.raw.split('\n').flatMap((l) => { const c = lineCitations(l); return [...c.evidence, ...c.closes]; }))];
  const states = await citeStates(deps, cite ? [...ids, cite] : ids);
  const today = localDate(deps.now(), req.timeZone);
  const active = new Set(doc.kind === 'journal' ? activeJournal(new Map([[path, doc.raw]]), today).map((r) => r.id) : []);

  const title = docLabel(path, doc.title);
  const revLabel = loaded.candidate ? `${badge('rebuild candidate (not published)', 'warn')}${badge(`revision ${short(loaded.commit ?? '')}`, 'warn')}`
    : loaded.live ? badge(`live (HEAD ${short(loaded.commit ?? '')})`, 'ok') : badge(`revision ${short(loaded.commit ?? '')}`, 'warn');
  const head: string[] = [];
  const day = journalDay(path);
  if (doc.kind === 'person') {
    const mine = (await lifeProfiles(deps, files)).filter((p) => p.path === path);
    const life = await loadLife(deps, req.timeZone, mine.length ? mine : [{ path, name: title, ids: doc.markers.entities.filter(isUuid) }]);
    const me = life.people[0];
    const says = blurb(doc.sections[0]?.text ?? '');
    head.push(`<article class="k-doc"><header class="k-portrait"><span class="k-mono" aria-hidden="true">${esc(monogram(title))}</span>
<div><h1>${esc(title)}</h1>${says ? `<p class="k-blurb">${esc(says)}</p>` : ''}</div></header>`);
    if (me && me.total > 0) {
      head.push(`<p class="k-vitals"><span><b>First heard</b>${esc(stamp(me.first, req.timeZone).slice(0, 10))}</span><span><b>Last heard</b>${
        esc(ago(me.last, life.today, req.timeZone))}</span><span><b>Records</b>${me.total}</span>${pulse(me.weeks)}</p>`);
    } else {
      head.push('<p class="k-vitals"><span><b>Records</b>none from a linked account: this profile is built from what others said</span></p>');
    }
  } else if (day) {
    const pages = [...journalPages(files).entries()].sort(([x], [y]) => byPath(x, y));
    const at = pages.findIndex(([d]) => d === day);
    const prev = at > 0 ? pages[at - 1] : undefined;
    const next = at >= 0 ? pages[at + 1] : undefined;
    head.push(`<article class="k-doc k-day"><nav class="k-day-nav" aria-label="Journal days"><span>${prev
      ? a(href('/knowledge/doc', { path: prev[1], cite: null }, state), `← ${esc(longDay(prev[0]))}`) : ''}</span><span>${next
      ? a(href('/knowledge/doc', { path: next[1], cite: null }, state), `${esc(longDay(next[0]))} →`) : ''}</span></nav>
<p class="eyebrow">Journal</p><h1>${esc(longDay(day))}</h1>`);
  } else {
    head.push(`<article class="k-doc"><h1>${esc(title)}</h1>`);
  }
  head.push(`<p class="meta"><code>${esc(path)}</code> ${badge(DOC_KIND_LABEL[doc.kind], 'info')}${doc.project ? badge(`project:${doc.project}`, 'muted') : ''}${revLabel}${
    !loaded.live ? ` ${a(href('/knowledge/doc', { path, rev: null, cite: null }, state), 'view live')}` : ''}${
    loaded.commit === null ? ' <span class="meta">(as indexed; no repository attached)</span>' : ''}</p>`);
  head.push(markerSummary(doc, state));
  if (doc.kind === 'person' && doc.title) {
    const spell = titleSpellings(doc.title).map(foldName);
    const same = profilesOf(files).filter((p) => p.path !== path && p.title !== null
      && titleSpellings(p.title).map(foldName).some((x) => spell.includes(x)));
    if (same.length) {
      head.push(`<p class="k-markers">${badge('same name, different profile', 'warn')}${same.map((p) =>
        a(href('/knowledge/person', { path: p.path }, state), `${esc(p.title ?? p.path)} <code>${esc(p.path)}</code>`)).join(', ')}
 <span class="meta">a shared name is not evidence of identity</span></p>`);
    }
  }
  const flagTarget = (n: number | null) => href('/knowledge/feedback/new', { target: n === null ? path : `${path}#${n}`, rev: loaded.commit });
  const actions = [
    raw ? a(href('/knowledge/doc', { path }, state), 'Readable view') : a(href('/knowledge/doc', { path, raw: '1' }, state), 'Raw document'),
    a(href('/knowledge/history', { path, rev: null }, state), 'History'),
    doc.kind === 'person' ? a(href('/knowledge/person', { path }, state), 'Identity') : '',
    doc.kind === 'person' || doc.kind === 'relationship' ? a(href('/knowledge/relations', { path: doc.kind === 'relationship' ? doc.markers.persons[0] ?? path : path }, state), 'Relations') : '',
    a(href('/knowledge/timeline', { path }, state), 'Timeline'),
    a(href('/knowledge/recall', { q: doc.title ?? title }, state), 'Agent recall', 'title="What would the agent retrieve about this?"'),
    a(flagTarget(null), 'Flag'),
  ].filter(Boolean);
  head.push(`<nav class="k-actions" aria-label="Entry">${actions.join('')}</nav>`);
  if (!raw && !NO_UNCITED.has(doc.kind)) {
    head.push(`<p class="k-legend"><span class="k-key">seen in a record</span><span class="k-key k-key-told">told by someone else</span>
<span class="k-key k-key-guess">inferred or unverified</span><span class="k-key k-key-src">opens the source</span></p>`);
  }

  const body: string[] = [];
  let citeLine: string | null = null;
  if (raw) {
    body.push(`<p class="meta">The stored text, exactly as ${loaded.commit ? `committed at <code>${esc(short(loaded.commit))}</code>` : 'indexed'}.</p>
<pre class="k-raw">${esc(loaded.raw)}</pre>`);
  } else {
    const numbers = new Map<string, number>();
    for (const s of doc.sections) {
      const r = renderSection(doc, s, { state, states, cite, target, active, commit: loaded.commit, numbers });
      body.push(r.html);
      citeLine ??= r.citeLine;
    }
    if (doc.sections.length === 0) body.push(emptyState('Empty document', 'This file has no text.'));
  }
  const related = await relatedEntries(deps, doc, files, state);
  const main = `${head.join('\n')}${body.join('\n')}${related}</article>`;
  let aside: string | null = null;
  if (cite) {
    const back = `${href('/knowledge/doc', { path, cite: null }, state)}${citeLine ? `#${citeLine}` : ''}`;
    aside = `<div id="k-cite"><p class="meta">Citation opened alongside the entry. ${a(back, 'Close')} · ${
      a(href('/knowledge/record', { id: cite }, state), 'Open the full record', 'data-k-item')}</p>${
      await renderRecordAside(deps, cite, req.timeZone, state)}</div>`;
  }
  return page(title, knowledgeBody(doc.kind === 'person' ? 'people' : doc.kind === 'journal' ? 'journal' : 'browse', state, main, aside));
}

function markerSummary(doc: ParsedDoc, state: State): string {
  const m = doc.markers;
  const out: string[] = [];
  if (m.entities.length > 0) {
    out.push(`${badge(m.entities.length > 1 ? `${m.entities.length} linked accounts` : 'linked account', 'info')}${
      a(href('/knowledge/person', { path: doc.path }, state), 'see the stored bindings')}`);
  }
  if (m.mention) {
    out.push(`${badge('no linked account', 'warn')} cannot select a sender or recipient · anchor ${
      a(href('/knowledge/doc', { path: doc.path, cite: m.mention }, state), `<code>${esc(shortId(m.mention))}</code>`, 'class="k-cite"')}`);
  }
  if (doc.kind === 'person' && m.entities.length === 0 && !m.mention) out.push(badge('no stored binding: not linked to any account', 'muted'));
  if (m.persons.length > 0) {
    out.push(`Relationship between ${m.persons.map((p) => a(href('/knowledge/person', { path: p }, state), esc(p))).join(' and ')}
 <span class="meta">(an unordered pair: direction is only what each entry's text says)</span>`);
  }
  return out.length ? `<p class="k-markers">${out.join(' · ')}</p>` : '';
}

interface SectionCtx {
  state: State;
  states: ReadonlyMap<string, CiteState>;
  cite: string | null;
  target: number | null;
  active: ReadonlySet<string>;
  commit: string | null;
  /** The page's sources numbered in order of first appearance, like footnotes; the id stays in the link and its title. */
  numbers: Map<string, number>;
}

const NO_UNCITED: ReadonlySet<DocKind> = new Set(['core', 'inbox', 'other']);

function renderSection(doc: ParsedDoc, s: { section: number; heading: string | null; text: string }, ctx: SectionCtx)
  : { html: string; citeLine: string | null } {
  const lines = s.text.split('\n');
  const start = s.section === 0 ? 0 : 1;
  const out: string[] = [];
  let list: string[] = [];
  let fence: string[] | null = null;
  let citeLine: string | null = null;
  const flushList = () => { if (list.length) { out.push(`<ul>${list.join('')}</ul>`); list = []; } };
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (/^\s*(```|~~~)/.test(line)) {
      if (fence === null) { flushList(); fence = []; } else { out.push(`<pre><code>${esc(fence.join('\n'))}</code></pre>`); fence = null; }
      continue;
    }
    if (fence !== null) { fence.push(line); continue; }
    if (line.trim() === '') { flushList(); continue; }
    if (s.section === 0 && (/^sbrain-(entity|mention|person):/.test(line.trim()) || /^#[ \t]+/.test(line))) continue;
    const anchor = `l${s.section}-${i}`;
    const h = /^(#{3,6})[ \t]+(.*)$/.exec(line);
    if (h) { flushList(); out.push(`<h3 id="${anchor}" class="k-line">${esc(h[2] ?? '')}</h3>`); continue; }
    const item = /^(\s*)[-*•]\s+(.*)$/.exec(line);
    const r = renderLine(doc, item ? item[2] ?? '' : line, anchor, ctx, Boolean(item));
    if (r.cited && citeLine === null) citeLine = anchor;
    if (item) list.push(`<li id="${anchor}" class="k-line k-${r.mark}">${r.html}</li>`);
    else { flushList(); out.push(`<p id="${anchor}" class="k-line">${r.html}</p>`); }
  }
  if (fence !== null) out.push(`<pre><code>${esc(fence.join('\n'))}</code></pre>`);
  flushList();
  const jh = journalHeading(s.heading);
  const id = `${doc.path}#${s.section}`;
  const jBadge = !jh ? '' : jh.through === 'archive' ? badge('archived', 'muted') : ctx.active.has(id)
    ? badge(jh.through === 'open' ? 'open (in fresh context)' : `active through ${jh.through}`, 'ok')
    : badge(jh.through === 'open' ? 'open, closed by a later entry or not yet in fresh context' : `expired ${jh.through}`, 'muted');
  const tools = `<span class="k-secno">#${s.section} · ${a(`${href('/knowledge/correct', { path: doc.path, section: s.section, rev: ctx.commit })}`, 'correct')} · ${
    a(href('/knowledge/feedback/new', { target: id, rev: ctx.commit }), 'flag')}</span>`;
  const shown = jh ? `<span title="${esc(s.heading ?? '')}">${esc(jh.kind.charAt(0).toUpperCase() + jh.kind.slice(1))}</span>` : esc(s.heading ?? '');
  const heading = s.section === 0 ? `<p class="k-secno">${tools}</p>` : `<h2>${shown} ${jBadge}${tools}</h2>`;
  const unknown = s.section > 0 && doc.kind !== 'journal' && s.heading !== null && /^[a-z]+ through /.test(s.heading) && !jh
    ? `<p class="meta">${badge('unrecognised heading', 'muted')} shown as written</p>` : '';
  return { html: `<section id="s${s.section}" class="k-sec${ctx.target === s.section ? ' k-target' : ''}">${heading}${unknown}${out.join('\n')}</section>`, citeLine };
}

const STATE_LABEL: Partial<Record<CiteState, string>> = { erased: 'erased', unavailable: 'unavailable' };

/**
 * One line of an entry. `mark` is how the line is known, drawn as its bullet: `seen` (it cites a record), `told`
 * (reported by someone else), `guess` (inferred or unverified) or `bare` (no evidence cited).
 */
function renderLine(doc: ParsedDoc, text: string, anchor: string, ctx: SectionCtx, isItem: boolean)
  : { html: string; cited: boolean; mark: 'seen' | 'told' | 'guess' | 'bare' } {
  const c = lineCitations(text);
  const q = lineQualifiers(c.text);
  const rel = /^\[([^\]·]+?) · ([a-z]+)\] /.exec(c.text);
  const tags: string[] = [];
  if (rel?.[2]) tags.push(badge(rel[2], rel[2] === 'observed' ? 'ok' : rel[2] === 'reported' ? 'warn' : 'muted'));
  if (q.indirect) tags.push(badge(`reported by ${q.indirect.join(', ')}`, 'warn'));
  if (q.unverified) tags.push(badge('unverified', 'warn'));
  if (c.state) tags.push(badge(String(c.state.nature), 'info'), ...(c.state.waits ? [badge(`waits for: ${c.state.waits}`, 'muted')] : []));
  let cited = false;
  const chip = (id: string) => {
    const st = ctx.states.get(id) ?? 'unavailable';
    if (id === ctx.cite) cited = true;
    const label = STATE_LABEL[st];
    if (!ctx.numbers.has(id)) ctx.numbers.set(id, ctx.numbers.size + 1);
    return `${a(`${href('/knowledge/doc', { path: doc.path, cite: id }, ctx.state)}#${anchor}`, String(ctx.numbers.get(id) ?? ''),
      `class="k-cite k-cite-${st}" data-k-item title="${esc(id)}"${id === ctx.cite ? ' aria-current="true"' : ''}`)}${label ? ` ${badge(label, 'err')}` : ''}`;
  };
  const cites: string[] = [];
  if (c.evidence.length) cites.push(`<span class="k-sr">evidence</span>${c.evidence.map(chip).join(' ')}`);
  const more = compactCount(text);
  if (more !== null) cites.push(badge(`${more} more id${more === 1 ? '' : 's'} in the source file`, 'muted'));
  if (c.closes.length) cites.push(`closes ${c.closes.map(chip).join(' ')}`);
  if (isItem && c.evidence.length === 0 && c.closes.length === 0 && !NO_UNCITED.has(doc.kind)) tags.push(badge('no evidence cited', 'muted'));
  const opened = cited ? ` <a class="k-opened" href="#k-cite">opened below</a>` : '';
  const mark = q.indirect || rel?.[2] === 'reported' ? 'told' : q.unverified || rel?.[2] === 'inferred' ? 'guess'
    : c.evidence.length + c.closes.length > 0 ? 'seen' : 'bare';
  return { html: `${links(esc(c.text))}${tags.length ? ` ${tags.join('')}` : ''}${cites.length ? ` <span class="k-cites">${cites.join(' ')}</span>` : ''}${opened}`, cited, mark };
}

async function relatedEntries(deps: KnowledgeDeps, doc: ParsedDoc, files: readonly FileRow[], state: State): Promise<string> {
  const known = new Set(files.map((f) => f.path));
  const titles = new Map(files.map((f) => [f.path, docTitle(f.first)]));
  const link = (p: string) => `<li>${docLink(p, titles.get(p) ?? null, state)} <span class="meta">${esc(DOC_KIND_LABEL[docKind(p)])}</span></li>`;
  const groups: string[] = [];
  const out = linkedPaths(doc.raw, doc.path, known);
  if (out.length) groups.push(`<h3>Linked from this entry</h3><ul class="k-list">${out.map(link).join('')}</ul>`);
  const back = await deps.sql<{ path: string }[]>`
    SELECT DISTINCT path FROM knowledge_files WHERE path <> ${doc.path} AND strpos(text, ${doc.path}) > 0`;
  const backs = back.map((r) => r.path).filter((p) => !out.includes(p) && docKind(p) !== 'relationship').sort(byPath);
  if (backs.length) groups.push(`<h3>Entries that mention this one</h3><ul class="k-list">${backs.map(link).join('')}</ul>`);
  if (doc.kind === 'person') {
    const pairs = files.filter((f) => docKind(f.path) === 'relationship' && markers(f.first).persons.includes(doc.path));
    if (pairs.length) {
      groups.push(`<h3>Relationship records</h3><ul class="k-list">${pairs.map((f) => {
        const other = markers(f.first).persons.filter((p) => p !== doc.path);
        return `<li>${docLink(f.path, docTitle(f.first), state)} <span class="meta">with ${other.map((p) =>
          esc(docLabel(p, titles.get(p) ?? null))).join(', ') || 'this profile'} · ${a(href('/knowledge/relations', { path: doc.path }, state), 'relations')}</span></li>`;
      }).join('')}</ul>`);
    }
  }
  if (doc.project) {
    const same = files.filter((f) => f.path !== doc.path && docProject(f.path) === doc.project && !out.includes(f.path)).map((f) => f.path);
    if (same.length) groups.push(`<h3>Same project</h3><ul class="k-list">${same.map(link).join('')}</ul>`);
  }
  return groups.length ? `<section class="item"><h2>Related entries</h2>${groups.join('')}</section>` : '';
}

// ───────────────────────────── records ─────────────────────────────

interface EventRow {
  id: string;
  source_id: string;
  connector: string | null;
  direction: string;
  occurred_at: Date;
  thread_key: string | null;
  author_id: string | null;
  author: string | null;
  text: string | null;
  permalink: string | null;
  erased_at: Date | null;
  scope: string | null;
  origin: string;
}

/** The record an id names, in the order the agents' memory_get resolves them; `today:<id>` and `profile:<path>:…` recall keys too. */
function normaliseId(raw: string): string {
  const id = raw.trim();
  const today = /^(?:today|near):(.+)$/.exec(id);
  if (today?.[1]) return today[1].toLowerCase();
  const prof = /^(?:profile|pair|pair-preview):(.+):[0-9a-f]{64}$/.exec(id);
  if (prof?.[1]) return prof[1];
  const entry = /^state:(.+):(?:open|closed):[0-9a-f]+$/.exec(id);
  if (entry?.[1]) return entry[1];
  return isUuid(id) ? id.toLowerCase() : id;
}

/**
 * One record rendered for the evidence aside (a citation opened beside an entry) or, with `mode: 'page'`, for the
 * record's own page (wider context, everything that cites it). Erased and unavailable ids get a label, never text.
 */
export async function renderRecordAside(deps: KnowledgeDeps, id: string, timeZone: string, state: State): Promise<string> {
  return renderRecord(deps, id, timeZone, state, 'aside');
}

async function renderRecord(deps: KnowledgeDeps, rawId: string, tz: string, state: State, mode: 'aside' | 'page'): Promise<string> {
  const id = normaliseId(rawId);
  const h = mode === 'page' ? 'h1' : 'h2';
  const sql = deps.sql;
  if (!isUuid(id)) {
    if (docPathOk(id) && /\.md(#\d+)?$/.test(id)) {
      const f = await memoryGetFile(sql, null, id);
      if (f) {
        const path = f.path;
        return `<${h}>File section</${h}>${badge('synthesized', 'info')}<p class="meta"><code>${esc(id)}</code> · ${a(
          `${href('/knowledge/doc', { path, section: f.section, cite: null }, state)}${f.section === null ? '' : `#s${f.section}`}`, 'open in the entry')}</p>
<div class="k-quote">${links(esc(f.text)).replace(/\n/g, '<br>')}</div>`;
      }
    }
    return unavailable(h, rawId);
  }
  const [e] = await sql<EventRow[]>`
    SELECT e.id::text, e.source_id, s.connector, e.direction, e.occurred_at, e.thread_key, e.author_id::text, a.name AS author,
           e.text, e.permalink, e.erased_at, e.scope, e.origin
    FROM events e LEFT JOIN entities a ON a.id = e.author_id LEFT JOIN sources s ON s.id = e.source_id WHERE e.id = ${id}`;
  if (e) return renderEvent(deps, e, tz, state, mode);
  const [m] = await sql<{ id: string; thread_id: string; seq: number; author: string; text: string; at: Date; run_id: string | null;
    agent_id: string; surface: string | null; opened_at: Date; closed_at: Date | null; scope: string | null }[]>`
    SELECT m.id::text, m.thread_id::text, m.seq, m.author, m.text, m.at, m.run_id::text, t.agent_id, t.surface, t.opened_at,
           t.closed_at, t.scope
    FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.id = ${id}`;
  if (m) {
    const span = mode === 'page' ? 4 : 2;
    const near = await sql<{ id: string; seq: number; author: string; text: string; at: Date }[]>`
      SELECT id::text, seq, author, text, at FROM messages WHERE thread_id = ${m.thread_id}
        AND seq BETWEEN ${m.seq - span} AND ${m.seq + span} ORDER BY seq`;
    return `<${h}>Conversation message</${h}>${badge('conversation', 'ok')}${badge(m.author === 'owner' ? 'owner' : `agent ${m.agent_id}`, 'muted')}
<dl class="k-kv"><dt>Thread</dt><dd>${a(`/thread/${m.thread_id}`, `<code>${esc(shortId(m.thread_id))}</code>`)} · ${esc(m.agent_id)}${m.surface ? ` on ${esc(m.surface)}` : ''} · opened ${
      esc(stamp(m.opened_at, tz))}${m.closed_at ? ` · closed ${esc(stamp(m.closed_at, tz))}` : ' · open'} · ${a(href('/knowledge/recall', { thread: m.thread_id }, state), 'inspect its recall')}</dd>
<dt>Author</dt><dd>${m.author === 'owner' ? 'the owner' : `the agent (${esc(m.agent_id)})`}</dd>
<dt>Time</dt><dd>${esc(stamp(m.at, tz))}</dd><dt>Scope</dt><dd>${esc(m.scope ?? 'main')}</dd><dt>Id</dt><dd><code>${esc(m.id)}</code></dd></dl>
<blockquote class="k-quote">${plainText(m.text)}</blockquote>
<h3>Around it in the conversation</h3><ol class="k-list k-context">${near.map((n) => `<li${n.id === m.id ? ' class="k-self"' : ''}><span class="meta">${
      esc(stamp(n.at, tz))} · ${n.author === 'owner' ? 'owner' : 'agent'}</span> ${n.id === m.id ? plainText(n.text)
      : a(href('/knowledge/record', { id: n.id }, state), plainText(n.text), 'data-k-item')}</li>`).join('')}</ol>${await citedBy(deps, id, state)}`;
  }
  const claim = await renderClaim(deps, id, tz, state, h);
  if (claim !== null) return claim;
  const [f] = await sql<{ at: Date }[]>`
    SELECT at FROM audit_log WHERE event = 'memory.forget' AND payload->>'target' = ${id} ORDER BY seq DESC LIMIT 1`;
  if (f) {
    return `<${h}>Erased evidence</${h}>${badge('erased', 'err')}<p class="k-gone">${esc(ERASED_TEXT)}</p>
<p class="meta"><code>${esc(id)}</code> · forgotten ${esc(stamp(f.at, tz))}</p>${await citedBy(deps, id, state)}`;
  }
  return `${unavailable(h, id)}${await citedBy(deps, id, state)}`;
}

function unavailable(h: string, id: string): string {
  return `<${h}>Unavailable record</${h}>${badge('unavailable', 'err')}<p class="k-gone">${esc(UNAVAILABLE_TEXT)}</p><p class="meta"><code>${esc(id)}</code></p>`;
}

function plainText(text: string): string {
  return links(esc(text)).replace(/\n/g, '<br>');
}

async function renderEvent(deps: KnowledgeDeps, e: EventRow, tz: string, state: State, mode: 'aside' | 'page'): Promise<string> {
  const h = mode === 'page' ? 'h1' : 'h2';
  if (e.erased_at !== null || e.text === null) {
    return `<${h}>Erased evidence</${h}>${badge('erased', 'err')}<p class="k-gone">${esc(ERASED_TEXT)}</p>
<p class="meta"><code>${esc(e.id)}</code>${e.erased_at ? ` · erased ${esc(stamp(e.erased_at, tz))}` : ''}</p>${await citedBy(deps, e.id, state)}`;
  }
  const files = await indexedFiles(deps);
  const profiles = profilesOf(files);
  const merges = await mergeMap(deps);
  const authorProfiles = e.author_id ? profilesForEntity(profiles, merges, e.author_id) : [];
  const author = e.author_id === null ? (e.direction === 'out' ? 'the owner' : '<span class="meta">no author recorded</span>')
    : `${esc(e.author ?? 'unnamed')}${authorProfiles.length ? ` · profile ${authorProfiles.map((p) =>
      a(href('/knowledge/person', { path: p.path }, state), esc(docLabel(p.path, p.title)))).join(', ')} <span class="meta">(through its stored binding)</span>`
      : ' <span class="meta">(no profile binds this account)</span>'}`;
  const span = mode === 'page' ? 5 : 2;
  const near = e.thread_key === null ? [] : await deps.sql<{ id: string; occurred_at: Date; author: string | null; text: string | null;
    erased: boolean }[]>`
    (SELECT x.id::text, x.occurred_at, a.name AS author, x.text, x.erased_at IS NOT NULL AS erased FROM events x
       LEFT JOIN entities a ON a.id = x.author_id
     WHERE x.thread_key = ${e.thread_key} AND (x.occurred_at, x.id) < (${e.occurred_at}, ${e.id}::uuid)
     ORDER BY x.occurred_at DESC, x.id DESC LIMIT ${span})
    UNION ALL
    (SELECT x.id::text, x.occurred_at, a.name, x.text, x.erased_at IS NOT NULL FROM events x LEFT JOIN entities a ON a.id = x.author_id
     WHERE x.thread_key = ${e.thread_key} AND (x.occurred_at, x.id) > (${e.occurred_at}, ${e.id}::uuid)
     ORDER BY x.occurred_at, x.id LIMIT ${span})`;
  const ctx = [...near, { id: e.id, occurred_at: e.occurred_at, author: e.author, text: e.text, erased: false }]
    .sort((x, y) => x.occurred_at.getTime() - y.occurred_at.getTime() || byPath(x.id, y.id));
  const context = near.length === 0 ? '' : `<h3>Surrounding context <span class="meta">same conversation, in time order</span></h3>
<ol class="k-list k-context">${ctx.map((n) => `<li${n.id === e.id ? ' class="k-self"' : ''}><span class="meta">${esc(stamp(n.occurred_at, tz))}${
    n.author ? ` · ${esc(n.author)}` : ''}</span> ${n.erased || n.text === null ? `${badge('erased', 'err')}<span class="meta">text not shown</span>`
    : n.id === e.id ? plainText(n.text) : a(href('/knowledge/record', { id: n.id }, state), plainText(n.text), 'data-k-item')}</li>`).join('')}</ol>`;
  return `<${h}>Original record</${h}>${badge('original', 'ok')}${e.direction === 'out' ? badge('sent by the owner', 'muted') : ''}
<dl class="k-kv"><dt>Author</dt><dd>${author}</dd>
<dt>Source</dt><dd>${esc(e.source_id)}${e.connector ? ` <span class="meta">(${esc(e.connector)})</span>` : ''}</dd>
<dt>Time</dt><dd>${esc(stamp(e.occurred_at, tz))} <span class="meta">${esc(tz)}</span></dd>
${e.permalink ? `<dt>Link</dt><dd>${links(esc(e.permalink))}</dd>` : ''}
${e.thread_key ? `<dt>Conversation</dt><dd><code>${esc(e.thread_key)}</code></dd>` : ''}
<dt>Scope</dt><dd>${esc(e.scope ?? 'main')}</dd><dt>Id</dt><dd><code>${esc(e.id)}</code></dd></dl>
<p class="meta">Original wording, as stored:</p><blockquote class="k-quote">${plainText(e.text)}</blockquote>
${context}${await citedBy(deps, e.id, state)}`;
}

async function renderClaim(deps: KnowledgeDeps, id: string, tz: string, state: State, h: string): Promise<string | null> {
  const sql = deps.sql;
  const [c] = await sql<{ id: string; lineage_id: string; kind: string; status: string; text: string; origin: string; author: string;
    scope: string | null; recorded_from: Date; recorded_to: Date | null; valid_from: Date | null; supersedes: string | null; clean_chain: boolean;
    attrs: Record<string, unknown> }[]>`
    SELECT id::text, lineage_id::text, kind, status, text, origin, author, scope, lower(recorded) AS recorded_from,
           upper(recorded) AS recorded_to, lower(valid) AS valid_from, supersedes::text, clean_chain, attrs
    FROM claims WHERE id = ${id}`;
  if (!c) return null;
  if (c.text === FORGOTTEN_CLAIM) {
    return `<${h}>Erased evidence</${h}>${badge('claim', 'info')}${badge('erased', 'err')}<p class="k-gone">${esc(ERASED_TEXT)}</p><p class="meta"><code>${esc(id)}</code></p>`;
  }
  const evidence = await sql<{ event_id: string | null; message_id: string | null; doc_path: string | null; doc_rev: string | null;
    quote: string | null; relation: string; origin: string }[]>`
    SELECT event_id::text, message_id::text, doc_path, doc_rev, quote, relation, origin FROM claim_evidence WHERE claim_id = ${id}`;
  const states = await citeStates(deps, evidence.flatMap((x) => [x.event_id, x.message_id].filter((v): v is string => v !== null)));
  const lineage = await sql<{ id: string; status: string; author: string; text: string; from: Date; to: Date | null }[]>`
    SELECT id::text, status, author, text, lower(recorded) AS from, upper(recorded) AS to FROM claims
    WHERE lineage_id = ${c.lineage_id} ORDER BY lower(recorded), id`;
  const current = c.recorded_to === null;
  const ev = evidence.map((x) => {
    const target = x.event_id ?? x.message_id;
    const st = target ? states.get(target) ?? 'unavailable' : null;
    const gone = st === 'erased' || st === 'unavailable';
    const where = target ? `${a(href('/knowledge/record', { id: target }, state), `<code>${esc(shortId(target))}</code>`, 'data-k-item')}${gone ? ` ${badge(st ?? '', 'err')}` : ''}`
      : x.doc_path ? docLink(x.doc_path, null, state, x.doc_rev ? { rev: x.doc_rev } : {}) : '<span class="meta">no target</span>';
    const quote = x.quote && !gone ? `<blockquote class="k-quote">${plainText(x.quote)}</blockquote>` : gone ? '<p class="meta">quote not shown: its record is gone</p>' : '';
    return `<li>${badge(x.relation, 'muted')}${where} <span class="meta">origin ${esc(x.origin)}</span>${quote}</li>`;
  });
  return `<${h}>Claim</${h}>${badge('claim', 'info')}${statusBadge(c.status)}${badge(c.kind, 'muted')}${current ? badge('current', 'ok') : badge('history', 'muted')}
<blockquote class="k-quote">${plainText(c.text)}</blockquote>
<dl class="k-kv"><dt>Author</dt><dd>${esc(c.author)}${c.author === 'owner' ? ' <span class="meta">(the owner)</span>' : ''}</dd>
<dt>Origin</dt><dd>${esc(c.origin)}${c.clean_chain ? '' : ' <span class="meta">(not a clean chain)</span>'}</dd>
<dt>Recorded</dt><dd>${esc(stamp(c.recorded_from, tz))}${c.recorded_to ? ` until ${esc(stamp(c.recorded_to, tz))}` : ''}</dd>
${c.valid_from ? `<dt>Valid from</dt><dd>${esc(stamp(c.valid_from, tz))}</dd>` : ''}
<dt>Scope</dt><dd>${esc(c.scope ?? 'main')}</dd><dt>Id</dt><dd><code>${esc(c.id)}</code></dd></dl>
<h3>Evidence</h3>${ev.length ? `<ul class="k-list">${ev.join('')}</ul>` : `<p>${badge('no evidence', 'warn')} this claim cites nothing.</p>`}
${lineage.length > 1 ? `<h3>Lineage <span class="meta">oldest first</span></h3><ol class="k-list">${lineage.map((l) => `<li${l.id === c.id ? ' class="k-self"' : ''}>${
    statusBadge(l.status)}${l.to === null ? badge('current', 'ok') : ''}${l.id === c.id ? `<code>${esc(shortId(l.id))}</code>`
    : a(href('/knowledge/record', { id: l.id }, state), `<code>${esc(shortId(l.id))}</code>`, 'data-k-item')} <span class="meta">${esc(l.author)} · ${
    esc(stamp(l.from, tz))}${l.to ? ` → ${esc(stamp(l.to, tz))}` : ''}</span><br>${l.text === FORGOTTEN_CLAIM ? badge('erased', 'err') : plainText(l.text)}</li>`).join('')}</ol>` : ''}`;
}

/** The files (sections) and claims that cite an id. */
async function citedBy(deps: KnowledgeDeps, id: string, state: State): Promise<string> {
  const files = await deps.sql<{ path: string; section: number; heading: string | null }[]>`
    SELECT path, section, heading FROM knowledge_files WHERE strpos(text, ${id}) > 0`;
  const claims = isUuid(id) ? await deps.sql<{ id: string; status: string; current: boolean }[]>`
    SELECT DISTINCT c.id::text, c.status, upper_inf(c.recorded) AS current FROM claim_evidence ce JOIN claims c ON c.id = ce.claim_id
    WHERE ce.event_id = ${id}::uuid OR ce.message_id = ${id}::uuid ORDER BY 1` : [];
  if (files.length === 0 && claims.length === 0) return '<p class="meta">Nothing in the index cites this id.</p>';
  const sorted = [...files].sort((x, y) => byPath(x.path, y.path) || x.section - y.section);
  return `<h3>Cited by</h3><ul class="k-list">${sorted.map((f) => `<li>${a(`${href('/knowledge/doc', { path: f.path, cite: id, section: f.section }, state)}#s${f.section}`,
    esc(f.path), 'data-k-item')} <span class="meta">#${f.section}${f.heading ? ` ${esc(f.heading)}` : ''}</span></li>`).join('')}${claims.map((c) =>
    `<li>${a(href('/knowledge/record', { id: c.id }, state), `claim <code>${esc(shortId(c.id))}</code>`, 'data-k-item')} ${statusBadge(c.status)}${
      c.current ? '' : badge('history', 'muted')}</li>`).join('')}</ul>`;
}

async function recordPage(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  const id = (req.url.searchParams.get('id') ?? '').trim();
  if (id === '') throw new KnowledgeHttpError(400, 'a record id is required');
  const body = await renderRecord(deps, id, req.timeZone, state, 'page');
  const back = state.q ? `<p class="meta">${a(href('/knowledge/search', {}, state), '← Back to the results')}</p>` : '';
  return page(`Record ${shortId(id)}`, knowledgeBody('search', state, `${back}${body}`));
}

// ───────────────────────────── identity ─────────────────────────────

interface EntityRow {
  id: string;
  kind: string;
  name: string;
  status: string;
  merged_into: string | null;
}

async function personPage(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  const path = req.url.searchParams.get('path') ?? '';
  if (!docPathOk(path) || docKind(path) !== 'person') throw new KnowledgeHttpError(400, 'a profile path (people/<name>.md) is required');
  const loaded = await loadDoc(deps, path, state.rev ?? null);
  if (!loaded) {
    return page('Not found', knowledgeBody('people', state, `<h1>${esc(path)}</h1>${emptyState('No such profile',
      `${a(href('/knowledge/browse', { kind: 'person' }, state), 'Browse the people')}.`)}`), 404);
  }
  const doc = parseDoc(path, loaded.raw);
  const sql = deps.sql;
  const files = await indexedFiles(deps);
  const profiles = profilesOf(files);
  const merges = await mergeMap(deps);
  const bound = doc.markers.entities;
  // The chain each binding follows (a merged record points at the record it became) and what was merged into those.
  const chainIds = new Set<string>(bound);
  for (const b of bound) {
    let cur = b;
    const seen = new Set<string>();
    while (merges.has(cur) && !seen.has(cur)) { seen.add(cur); cur = merges.get(cur) ?? cur; chainIds.add(cur); }
  }
  const finals = new Set(bound.map((b) => canonical(merges, b)));
  for (const [from] of merges) if (finals.has(canonical(merges, from))) chainIds.add(from);
  const ids = [...chainIds];
  const ents = ids.length ? await sql<EntityRow[]>`
    SELECT id::text, kind, name, status, merged_into::text FROM entities WHERE id = ANY(${ids}::uuid[])` : [];
  const byId = new Map(ents.map((x) => [x.id, x]));
  const aliases = ids.length ? await sql<{ entity_id: string; alias_kind: string; value: string }[]>`
    SELECT entity_id::text, alias_kind, value FROM entity_aliases WHERE entity_id = ANY(${ids}::uuid[]) ORDER BY alias_kind, value` : [];
  const aliasOf = (e: string) => aliases.filter((x) => x.entity_id === e);
  const title = doc.title ?? docLabel(path, null);
  const parts: string[] = [`<h1>${esc(title)} <span class="meta">identity</span></h1>`,
    `<p class="meta"><code>${esc(path)}</code> · ${a(href('/knowledge/doc', { path }, state), 'the profile')} · ${
      a(href('/knowledge/relations', { path }, state), 'relations')} · ${a(href('/knowledge/timeline', { path }, state), 'timeline')} · ${
      a(href('/knowledge/history', { path, rev: null }, state), 'history')} · ${a(href('/knowledge/feedback/new', { kind: 'identity', target: path, rev: loaded.commit }),
      'flag a mistaken identity link')}</p>`,
    '<p class="meta">Identity comes only from the bindings stored in the profile (<code>sbrain-entity:</code> lines) and the account records '
      + 'they name. A shared name, a file name or a shared conversation is not evidence of identity.</p>'];

  // Linked accounts.
  if (bound.length > 0) {
    parts.push(`<h2>Linked accounts <span class="meta">${bound.length}</span></h2><ul class="k-list">${bound.map((b, i) => {
      const e = byId.get(b);
      if (!e) return `<li>${badge('unavailable', 'err')}<code>${esc(b)}</code> <span class="meta">bound, but no such account record in this instance</span></li>`;
      const chain: string[] = [];
      let cur = e;
      const seen = new Set<string>();
      while (cur.merged_into && !seen.has(cur.id)) {
        seen.add(cur.id);
        const next = byId.get(cur.merged_into);
        chain.push(next ? `merged into <strong>${esc(next.name)}</strong> <code>${esc(shortId(next.id))}</code>` : `merged into <code>${esc(cur.merged_into)}</code>`);
        if (!next) break;
        cur = next;
      }
      const absorbed = ents.filter((x) => x.merged_into !== null && canonical(merges, x.id) === canonical(merges, b) && x.id !== b && !bound.includes(x.id));
      return `<li>${i === 0 ? badge('primary', 'info') : ''}<strong>${esc(e.name)}</strong> ${badge(e.kind, 'muted')}${e.status !== 'active' ? badge(e.status, 'warn') : ''}
 <span class="meta"><code>${esc(e.id)}</code></span>${aliasList(aliasOf(e.id))}${chain.length ? `<p class="meta">${chain.join(' · ')}</p>` : ''}${
   absorbed.length ? `<p class="meta">Records merged into it: ${absorbed.map((x) => `<strong>${esc(x.name)}</strong> <code>${esc(shortId(x.id))}</code>${
     aliasList(aliasOf(x.id))}`).join('; ')}</p>` : ''}</li>`;
    }).join('')}</ul>`);
  } else if (doc.markers.mention) {
    parts.push(`<h2>No linked account</h2><p>${badge('no linked account', 'warn')}This profile cites a source record `
      + `(<code>sbrain-mention:</code>). The evidence may include direct conversations or mentions. This profile cannot select a sender or recipient.</p>`
      + `<p class="meta">Anchor: ${a(href('/knowledge/record', { id: doc.markers.mention }, state), `<code>${esc(doc.markers.mention)}</code>`, 'data-k-item')}</p>`);
  } else {
    parts.push(`<h2>No stored binding</h2><p>${badge('no stored binding', 'muted')}This profile names no account and no mention anchor. `
      + 'Nothing links it to a sender or recipient.</p>');
  }

  // A rename: the profile's title against the bound accounts' current names (both shown, neither rewritten).
  const names = bound.map((b) => byId.get(b)).filter((e): e is EntityRow => e !== undefined).map((e) => {
    let cur = e;
    const seen = new Set<string>();
    while (cur.merged_into && byId.has(cur.merged_into) && !seen.has(cur.id)) { seen.add(cur.id); cur = byId.get(cur.merged_into) ?? cur; }
    return cur.name;
  });
  if (doc.title && names.length > 0) {
    const spell = titleSpellings(doc.title).map(foldName);
    if (!names.some((n) => spell.includes(foldName(n)))) {
      parts.push(`<div class="item k-namesake"><strong>The profile's title differs from the account's current name.</strong>
<p>Profile title: <strong>${esc(doc.title)}</strong> · current account name${names.length > 1 ? 's' : ''}: ${names.map((n) => `<strong>${esc(n)}</strong>`).join(', ')}</p>
<p class="meta">The binding, not the name, links them; the title is kept as written until the profile is rewritten.</p></div>`);
    }
  }

  // Namesakes: other profiles with the same title, other accounts with the same name as a bound one.
  const mine = new Set(bound.map((b) => canonical(merges, b)));
  const spellings = doc.title ? titleSpellings(doc.title).map(foldName) : [];
  const sameTitle = profiles.filter((p) => p.path !== path && p.title !== null && titleSpellings(p.title).map(foldName).some((s) => spellings.includes(s)));
  const sameAccount = profiles.filter((p) => p.path !== path && p.entities.some((e) => mine.has(canonical(merges, e))));
  const boundNames = [...new Set(bound.map((b) => byId.get(b)?.name).filter((n): n is string => n !== undefined))];
  const twins = boundNames.length ? await sql<EntityRow[]>`
    SELECT id::text, kind, name, status, merged_into::text FROM entities
    WHERE kind = 'person' AND name = ANY(${boundNames}::text[]) AND NOT (id = ANY(${ids.length ? ids : ['00000000-0000-0000-0000-000000000000']}::uuid[]))
    ORDER BY name, id` : [];
  const twinsOut = twins.filter((t) => !mine.has(canonical(merges, t.id)));
  if (sameTitle.length || twinsOut.length) {
    const twinAliases = twinsOut.length ? await sql<{ entity_id: string; alias_kind: string; value: string }[]>`
      SELECT entity_id::text, alias_kind, value FROM entity_aliases WHERE entity_id = ANY(${twinsOut.map((t) => t.id)}::uuid[]) ORDER BY alias_kind, value` : [];
    parts.push(`<h2>Same name, different profile</h2><p class="meta">A shared name is not evidence of identity: these are kept separate.</p><ul class="k-list">${
      sameTitle.map((p) => `<li class="k-namesake">${badge('namesake', 'warn')}${a(href('/knowledge/person', { path: p.path }, state), esc(p.title ?? p.path), 'data-k-item')}
 <span class="meta"><code>${esc(p.path)}</code> · ${p.entities.length ? `bound to ${p.entities.map((e) => `<code>${esc(shortId(e))}</code>`).join(', ')}`
   : p.mention ? 'no linked account' : 'no stored binding'}${p.entities.some((e) => mine.has(canonical(merges, e))) ? ' · binds the same account' : ' · a different account'}</span></li>`).join('')}${
      twinsOut.map((t) => {
        const holders = profilesForEntity(profiles, merges, t.id);
        return `<li class="k-namesake">${badge('same account name', 'warn')}<strong>${esc(t.name)}</strong> <code>${esc(shortId(t.id))}</code>${
          aliasList(twinAliases.filter((x) => x.entity_id === t.id))} <span class="meta">${holders.length ? `bound by ${holders.map((p) =>
          a(href('/knowledge/person', { path: p.path }, state), esc(docLabel(p.path, p.title)))).join(', ')}` : 'bound by no profile'}${t.merged_into ? ' · merged' : ''}</span></li>`;
      }).join('')}</ul>`);
  }
  if (sameAccount.length) {
    parts.push(`<h2>Other profiles binding the same account</h2><ul class="k-list">${sameAccount.map((p) =>
      `<li>${badge('same binding', 'warn')}${a(href('/knowledge/person', { path: p.path }, state), esc(docLabel(p.path, p.title)), 'data-k-item')} <span class="meta"><code>${esc(p.path)}</code></span></li>`).join('')}</ul>`);
  }

  // What the bound accounts wrote (records through the binding, not through the name).
  const authorIds = ids;
  if (authorIds.length) {
    const [n] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM events WHERE author_id = ANY(${authorIds}::uuid[]) AND erased_at IS NULL`;
    const latest = await sql<{ id: string; occurred_at: Date; source_id: string; text: string | null }[]>`
      SELECT id::text, occurred_at, source_id, text FROM events WHERE author_id = ANY(${authorIds}::uuid[]) AND erased_at IS NULL
      ORDER BY occurred_at DESC, id DESC LIMIT 10`;
    parts.push(`<h2>Records from the linked accounts <span class="meta">${n?.n ?? 0}</span></h2>${latest.length ? `<ul class="k-list">${latest.map((r) =>
      `<li><span class="meta">${esc(stamp(r.occurred_at, req.timeZone))} · ${esc(r.source_id)}</span> ${a(href('/knowledge/record', { id: r.id }, state),
        plainText((r.text ?? '').slice(0, 200)), 'data-k-item')}</li>`).join('')}</ul>${(n?.n ?? 0) > latest.length
      ? `<p class="meta">The latest ${latest.length}; ${a(href('/knowledge/timeline', { path }, state), 'the timeline')} has the rest.</p>` : ''}`
      : '<p class="meta">No stored record from these accounts.</p>'}`);
  }
  return page(`${title}: identity`, knowledgeBody('people', state, parts.join('\n')));
}

function aliasList(rows: readonly { alias_kind: string; value: string }[]): string {
  return rows.length ? ` <span class="meta">${rows.map((r) => `${esc(r.alias_kind)} <code>${esc(r.value)}</code>`).join(', ')}</span>` : '';
}
