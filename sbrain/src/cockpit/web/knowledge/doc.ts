// Parsing of knowledge documents for the explorer (issue #103). Pure and read-only: it never reshapes a stored file. It
// reuses the agent paths' own parsers (orch/knowledge.ts splitSections, harness/knowledge.ts profileIds,
// orch/relationships.ts pairFile, orch/day.ts JOURNAL) and only adds what a reader needs on top: the document's kind
// from its path, its markers, and the citations on each line. A section it does not recognise is kept as written, and
// the raw document is always available beside the richer view.

import type { StateMark } from '../../../gate/state.js';
import { profileIds } from '../../../harness/knowledge.js';
import { JOURNAL } from '../../../orch/day.js';
import { splitSections, type Section } from '../../../orch/knowledge.js';
import { pairFile } from '../../../orch/relationships.js';

/** A document's kind, derived from its path only (the layout of MEMORY.md §8.1); `other` for anything unfamiliar. */
export type DocKind = 'core' | 'person' | 'relationship' | 'project' | 'topic' | 'procedure' | 'research' | 'note'
  | 'journal' | 'archive' | 'inbox' | 'other';

export const DOC_KINDS: readonly DocKind[] = ['core', 'person', 'relationship', 'project', 'topic', 'procedure', 'research',
  'note', 'journal', 'archive', 'inbox', 'other'];

/** Interface labels (English, independent of the stored content's language). */
export const DOC_KIND_LABEL: Readonly<Record<DocKind, string>> = {
  core: 'Core files', person: 'People', relationship: 'Relationships', project: 'Projects', topic: 'Topics',
  procedure: 'Procedures', research: 'Research', note: 'Session notes', journal: 'Journal', archive: 'Archive',
  inbox: 'Inbox', other: 'Other documents',
};

const CORE = new Set(['SOUL.md', 'USER.md', 'MEMORY.md', 'STYLE.md']);
const PERSON_RE = /^people\/[^/]+\.md$/;
const PROJECT_RE = /^projects\/([a-z0-9][a-z0-9_-]{0,31})\//;
const NOTE_RE = /^(?:projects\/[a-z0-9][a-z0-9_-]{0,31}\/)?notes\//;

export function docKind(path: string): DocKind {
  if (CORE.has(path)) return 'core';
  if (PERSON_RE.test(path)) return 'person';
  if (pairFile.test(path)) return 'relationship';
  if (JOURNAL.test(path)) return 'journal';
  if (NOTE_RE.test(path)) return 'note';
  if (PROJECT_RE.test(path)) return 'project';
  if (path.startsWith('topics/')) return 'topic';
  if (path.startsWith('procedures/')) return 'procedure';
  if (path.startsWith('research/')) return 'research';
  if (path.startsWith('archive/')) return 'archive';
  if (path.startsWith('inbox/')) return 'inbox';
  return 'other';
}

/** The project slug of a path under `projects/<slug>/`, else null. */
export function docProject(path: string): string | null {
  return PROJECT_RE.exec(path)?.[1] ?? null;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_RE = new RegExp(`^${UUID}$`, 'i');
const EVIDENCE_RE = new RegExp(` · evidence ((?:${UUID})(?: ${UUID})*)(?: \\(\\+\\d+ in file\\))?`, 'gi');
const STATE_RE = / · state (\{.*\})$/;
const CLOSES_RE = new RegExp(` · closes ((?:${UUID})(?: ${UUID})*)`, 'gi');

export const isUuid = (s: string): boolean => UUID_RE.test(s);

/** The markers before a document's title: account bindings, a mention anchor, a relationship's two profiles. */
export interface DocMarkers {
  /** `sbrain-entity: <uuid>` lines (a person's linked accounts, in order; the first is the primary one). */
  entities: string[];
  /** `sbrain-mention: <uuid>`: a person known only through a cited mention (D-397); null otherwise. */
  mention: string | null;
  /** `sbrain-person: <path>` lines of a relationship file (D-402). */
  persons: string[];
}

export function markers(text: string): DocMarkers {
  const entities = profileIds(text);
  const first = text.split('\n', 1)[0]?.trim() ?? '';
  const mention = /^sbrain-mention:\s*([0-9a-f-]{36})$/i.exec(first)?.[1]?.toLowerCase() ?? null;
  const persons: string[] = [];
  for (const line of text.split('\n')) {
    const m = /^sbrain-person:\s*(\S.*)$/.exec(line.trim());
    if (!m?.[1]) break;
    persons.push(m[1]);
  }
  return { entities, mention, persons };
}

/** The document's `# Title` (the first level-1 heading), else null. */
export function docTitle(text: string): string | null {
  for (const line of text.split('\n')) {
    const m = /^#[ \t]+(.+?)[ \t#]*$/.exec(line);
    if (m?.[1]) return m[1];
    if (/^##/.test(line)) break;
  }
  return null;
}

/** A citation found on a line: the ids after ` · evidence ` (or ` · closes `), and whether the line abbreviated them. */
export interface LineCitation {
  /** The line's text without the citation suffix. */
  text: string;
  evidence: string[];
  closes: string[];
  /** The line was written with a compact citation (`(+N in file)`, D-395): more ids exist in the source file. */
  compact: boolean;
  /** A journal line's state mark (D-422, gate/state.ts): what kind of statement it is and what it waits for. */
  state?: StateMark;
}

export function lineCitations(line: string): LineCitation {
  let state: StateMark | undefined;
  line = line.replace(STATE_RE, (whole, json: string) => {
    try {
      state = JSON.parse(json) as StateMark;
      return '';
    } catch {
      return whole;
    }
  });
  const evidence: string[] = [];
  const closes: string[] = [];
  let compact = false;
  let text = line.replace(EVIDENCE_RE, (m, ids: string) => {
    evidence.push(...ids.toLowerCase().split(' '));
    if (/\(\+\d+ in file\)$/.test(m)) compact = true;
    return '';
  });
  text = text.replace(CLOSES_RE, (_m, ids: string) => {
    closes.push(...ids.toLowerCase().split(' '));
    return '';
  });
  return { text: text.replace(/\s+$/, ''), evidence, closes, compact, ...(state ? { state } : {}) };
}

/** Every distinct evidence id cited in a text, in order of first appearance. */
export function citedIds(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split('\n')) for (const id of lineCitations(line).evidence) out.add(id);
  return [...out];
}

/** Attribution markers a profile line may carry (D-401): `[indirect · who, …]`, `[unverified]`. */
export interface LineQualifiers {
  indirect: string[] | null;
  unverified: boolean;
}

export function lineQualifiers(text: string): LineQualifiers {
  const ind = /\[indirect · ([^\]]+)\]/.exec(text);
  return { indirect: ind?.[1] ? ind[1].split(',').map((s) => s.trim()).filter(Boolean) : null, unverified: /\[unverified\]/i.test(text) };
}

/** One entry of a relationship file (D-402): `- [<date or range> · <kind>] <text> · evidence <ids>`. */
export interface RelationEntry {
  /** `YYYY-MM-DD` or `YYYY-MM-DD…YYYY-MM-DD`, as written. */
  date: string;
  kind: 'observed' | 'reported' | 'inferred' | string;
  text: string;
  evidence: string[];
}

export function relationEntries(text: string): RelationEntry[] {
  const out: RelationEntry[] = [];
  for (const line of text.split('\n')) {
    const m = /^- \[([^\]·]+?) · ([a-z]+)\] (.*)$/.exec(line);
    if (!m) continue;
    const c = lineCitations(m[3] ?? '');
    out.push({ date: (m[1] ?? '').trim(), kind: m[2] ?? '', text: c.text, evidence: c.evidence });
  }
  return out;
}

/** A journal section's heading (D-388): `<kind> through <YYYY-MM-DD|archive|open>`; null for any other heading. */
export interface JournalHeading {
  kind: 'observation' | 'situation' | 'pattern' | 'summary';
  through: string;
}

export function journalHeading(heading: string | null): JournalHeading | null {
  const m = /^(observation|situation|pattern|summary) through (\d{4}-\d\d-\d\d|archive|open)$/.exec(heading ?? '');
  return m ? { kind: m[1] as JournalHeading['kind'], through: m[2] ?? '' } : null;
}

/** The journal file's day, from its path; null for a path that is not a journal file. */
export function journalDay(path: string): string | null {
  return JOURNAL.exec(path)?.[1] ?? null;
}

/**
 * Knowledge paths a text refers to: Markdown links to `*.md` files and bare `dir/file.md` mentions, resolved against
 * the document's directory and kept only when `known` has them. Order of first appearance.
 */
export function linkedPaths(text: string, from: string, known: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  const dir = from.includes('/') ? from.slice(0, from.lastIndexOf('/') + 1) : '';
  const add = (raw: string): void => {
    const clean = raw.replace(/^<|>$/g, '').replace(/#.*$/, '').replace(/^\.\//, '');
    const candidates = [clean, normalise(dir + clean)];
    for (const c of candidates) if (c !== from && known.has(c)) { out.add(c); return; }
  };
  for (const m of text.matchAll(/\]\(([^)\s]+\.md)(?:#[^)]*)?\)/g)) add(m[1] ?? '');
  for (const m of text.matchAll(/(?:^|[\s`(\["'])((?:[\w.-]+\/)+[\w.-]+\.md)\b/g)) add(m[1] ?? '');
  return [...out];
}

function normalise(p: string): string {
  const parts: string[] = [];
  for (const s of p.split('/')) {
    if (s === '..') parts.pop();
    else if (s !== '.' && s !== '') parts.push(s);
  }
  return parts.join('/');
}

/** A parsed document: its kind, markers, title and sections, plus the raw text it came from. */
export interface ParsedDoc {
  path: string;
  kind: DocKind;
  project: string | null;
  title: string | null;
  markers: DocMarkers;
  sections: Section[];
  raw: string;
}

export function parseDoc(path: string, raw: string): ParsedDoc {
  return { path, kind: docKind(path), project: docProject(path), title: docTitle(raw), markers: markers(raw),
    sections: splitSections(raw), raw };
}

/** A display label for a path: the title when it has one, else the file name. */
export function docLabel(path: string, title: string | null): string {
  return title ?? path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '');
}

// ───────────────────────────── additions for the explorer (builder A) ─────────────────────────────

/** The `N` of a compact citation's `(+N in file)` suffix (D-395) on a line; null when the line has none. */
export function compactCount(line: string): number | null {
  const m = new RegExp(` · evidence (?:${UUID})(?: ${UUID})* \\(\\+(\\d+) in file\\)`, 'i').exec(line);
  return m?.[1] ? Number(m[1]) : null;
}

/** A name compared for display only (case, accents and spacing folded). Never evidence of identity. */
export function foldName(name: string): string {
  return name.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** A profile title's spellings: the title, and for `Name (Nickname)` both parts (as orch/recall.ts namedProfiles reads it). */
export function titleSpellings(title: string): string[] {
  const m = /^(.+?)\s+\(([^()]+)\)$/.exec(title.trim());
  return m?.[1] && m[2] ? [title.trim(), m[1], m[2]] : [title.trim()];
}

/** A path git can be asked about in a `cat-file --batch` line (`<rev>:<path>`): non-empty, no control character. */
export function docPathOk(path: string): boolean {
  return path.length > 0 && !/[\0-\x1f]/.test(path);
}
