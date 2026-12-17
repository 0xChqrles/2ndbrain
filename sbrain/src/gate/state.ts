// What is settled, what is open, what would change it and how recently sbrain looked, as of a date (issue #105, D-422;
// MEMORY.md §8.5, §8.6). One read path for the main agent (orch/recall.ts, the `memory_state` tool), the Knowledge
// reader and the recall inspector. Nothing here writes and nothing here is stored: the view is computed on every read
// from the dated evidence, so a late import, an edit, a correction, an identity merge or an erasure changes the next
// answer without a rebuild.
//
//   entries     what consolidation wrote (journal sections, orch/sleep.ts), each with its status at the date: a later
//               entry's `closes` settles it, silence never does. An entry that rests on a record after the date, outside
//               the snapshot or the source scope, or erased, is withheld.
//   exchanges   the original records around every match, oldest first, whole conversations at a time: a short "yes" comes
//               with the question it answers, whatever words it contains. Consolidated and later records alike.
//   claims, commitments   beliefs current at the date, with the status they had then.
//   coverage    per source: its last record, when its connector last checked, and the gap up to the date.
//
// Two clocks (§8.5): `at` is world time (what had happened), `known` is the snapshot (what sbrain had received). Code
// does the dates, the provenance and the deduplication. What a record means stays the reader's judgment.

import type { Db } from '../core/db.js';
import { MEMORY_SEARCH_DEFAULT, type MemoryScope } from './memory.js';

export const NATURES = ['request', 'preference', 'decision', 'completed', 'report', 'inference', 'question', 'condition',
  'alternative', 'followup'] as const;
export type Nature = (typeof NATURES)[number];
/** Only a later entry settles these, whatever date their visibility ends on. */
const UNTIL_SETTLED: ReadonlySet<string> = new Set(['request', 'question', 'condition', 'alternative', 'followup']);

/** The optional ` · state {…}` suffix of a journal line (orch/sleep.ts renderJournal writes it). */
export interface StateMark {
  nature: Nature;
  /** A profile, project or topic path, else a short title. */
  subject: string;
  /** Who said or did it. */
  by?: string | null;
  /** Who it concerns, when that is someone else. */
  about?: string | null;
  /** What would settle, lift or trigger it. */
  waits?: string | null;
  /** Records that say otherwise: an unresolved conflict keeps both sides. */
  against?: string[];
}

/** A section of a knowledge file, as `knowledge_files` holds it (or as a pinned snapshot splits it). */
export interface FileSection { path: string; section: number; heading: string | null; text: string }

/** Not settled by the passing of time. Whether a later entry closed it is the view's to say. */
const standing = (e: Pick<JournalEntry, 'through' | 'mark'>): boolean => e.through === 'open' || UNTIL_SETTLED.has(e.mark?.nature ?? '');

export interface JournalEntry {
  /** `<path>#<section>`, its memory_get address. */
  id: string;
  day: string;
  kind: string;
  through: string;
  text: string;
  evidence: string[];
  closes: string[];
  mark: StateMark | null;
}

const JOURNAL_PATH = /^journal\/\d{4}\/(\d{4}-\d\d-\d\d)\.md$/;
const HEADING = /^(observation|situation|pattern|summary) through (\d{4}-\d\d-\d\d|archive|open)$/;
const IDS = '[0-9a-f]{8}-[0-9a-f-]{27}(?: [0-9a-f]{8}-[0-9a-f-]{27})*';
const CITED = new RegExp(`^- (.*?) · evidence (${IDS})(?: · closes (${IDS}))?(?: · state (.*))?$`, 'i');

/** Journal sections as dated entries, oldest first. A line that no longer cites anything (forgotten) is not an entry. */
export function journalEntries(files: Iterable<FileSection>): JournalEntry[] {
  const out: JournalEntry[] = [];
  for (const f of files) {
    const day = JOURNAL_PATH.exec(f.path)?.[1];
    const h = HEADING.exec(f.heading ?? '');
    if (!day || !h) continue;
    const m = f.text.split('\n').map((l) => CITED.exec(l)).find(Boolean);
    if (!m) continue;
    let mark: StateMark | null = null;
    try {
      const v = m[4] ? JSON.parse(m[4]) as StateMark : null;
      if (v && NATURES.includes(v.nature)) mark = v;
    } catch { /* an edited suffix: the entry still reads as plain text */ }
    out.push({ id: `${f.path}#${f.section}`, day, kind: h[1]!, through: h[2]!, text: m[1]!, mark,
      evidence: m[2]!.toLowerCase().split(' '), closes: m[3]?.toLowerCase().split(' ') ?? [] });
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id, 'en', { numeric: true }));
}

// ─────────────────────────────── the cue ───────────────────────────────

const fold = (s: string): string => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const words = (s: string): string[] => fold(s).match(/[\p{L}\p{N}]+/gu) ?? [];
const padded = (s: string): string => ` ${words(s).join(' ')} `;
/** Words that say how a question is asked, not what it is about (EN, FR). */
const ASKING = new Set(`the and for are was were who whom what when where which why how did does has have had can could would
 should will not but with from this that these those about still now today yesterday tomorrow there then than you your our
 his her its their they she him them been being any all some just know tell say said status current
 les des une est sont etait qui que quoi dont quel quelle quels quelles quand comment pourquoi pour dans aux avec chez mes mon
 mais pas sur par cette cet ces comme aussi entre son ses leur leurs ont fait faire tout tous toute plus moi toi nous vous
 elle ils elles encore maintenant aujourd hui hier demain sais dis dire peux peut peuvent doit sera actuel actuelle ou ai as`.split(/\s+/));

/** Search stems: whole words of the cue, folded, with a plural or a final e dropped so `visits`, `visite` and `visit` meet. */
export function cueTerms(text: string): string[] {
  const out = new Set<string>();
  for (const w of words(text)) {
    if (ASKING.has(w) || (w.length < 3 && !/^\d+$/.test(w) && /^[\p{Script=Latin}]+$/u.test(w))) continue;
    out.add(w.length > 4 ? w.replace(/(?:es|s|e)$/, '') : w);
  }
  return [...out];
}

export interface Subject {
  path: string;
  title: string;
  aliases: string[];
  entities: string[];
  /** Another file answers to the same name: the records must tell them apart, never the name. */
  ambiguous: boolean;
}

/** The people, projects and topics the cue names, by title, former title or alias (whole words; the longest name wins). */
function namedSubjects(files: readonly FileSection[], cue: string): Subject[] {
  const hay = padded(cue);
  const found: (Subject & { name: string })[] = [];
  for (const f of files) {
    if (f.section !== 0 || !/^(people|projects|topics)\//.test(f.path)) continue;
    const title = /^# (.+)$/m.exec(f.text)?.[1]?.trim();
    if (!title) continue;
    const aliases = [...f.text.matchAll(/^sbrain-alias: (.+)$/gm)].map((m) => m[1]!.trim());
    const names = [title, ...aliases].flatMap((n) => { const m = /^(.+?)\s+\(([^()]+)\)$/.exec(n); return m ? [m[1]!, m[2]!] : [n]; });
    const name = names.map(padded).filter((n) => n.trim() && hay.includes(n)).sort((a, b) => b.length - a.length)[0];
    if (!name) continue;
    found.push({ path: f.path, title, aliases, ambiguous: false, name,
      entities: [...f.text.matchAll(/^sbrain-entity:\s*([0-9a-f-]{36})\s*$/gim)].map((m) => m[1]!.toLowerCase()) });
  }
  return found.filter((s) => !found.some((o) => o.name !== s.name && o.name.includes(s.name)))
    .map(({ name, ...s }) => ({ ...s, ambiguous: found.some((o) => o.path !== s.path && o.name === name) }));
}

// ─────────────────────────────── the view ───────────────────────────────

export interface StateQuery {
  /** What is asked, in the asker's words. */
  about: string;
  /** World time: nothing that happened later is seen. */
  at: Date;
  /** The snapshot: nothing sbrain received later is seen. Absent: everything received. */
  known?: Date | null;
  /** Only these sources (`sbrain`: the owner's conversations with the agents). Absent: all. */
  sources?: readonly string[] | null;
  /** Only the owner's own words, without the conversation around them. */
  ownerOnly?: boolean;
  scope: MemoryScope;
  /** Records retrieval already chose or files already cite: their conversations are read too. */
  seeds?: readonly string[];
  /** A conversation to leave out (the one asking). */
  excludeThread?: string | null;
  /** The sections of a pinned snapshot. Absent: the live index. */
  files?: readonly FileSection[];
  /** Conversations opened around matches, and records read on each side of one (tuning defaults, not caps). */
  matches?: number;
  around?: number;
}

export type Why = 'match' | 'cited' | 'later';

export interface StateRecord {
  id: string;
  type: 'event' | 'message';
  at: Date;
  /** When sbrain received it. */
  learned: Date;
  source: string;
  conversation: string;
  title: string | null;
  author: string | null;
  authorId: string | null;
  /** The profile its author is bound to (a shared display name never identifies anyone). */
  profile: string | null;
  origin: string;
  text: string;
  /**
   * `match`: found by the cue; `cited`: named by a file or the caller; `later`: shares the wording of one of those and
   * came after it (where a plan changes); `around`: the conversation around one.
   */
  why: Why | 'around';
  /** An earlier wording exists: the original was edited. */
  edited: boolean;
}

export interface Exchange {
  source: string;
  conversation: string;
  title: string | null;
  records: StateRecord[];
}

export interface StateEntry extends JournalEntry {
  status: 'open' | 'closed' | 'recorded';
  closedBy: { id: string; day: string } | null;
  /** The cited originals were edited since, or are not stored here. */
  changed: string[];
  missing: string[];
  /** Records of the same conversations after its last evidence: read them before relying on it. */
  since: string[];
}

export interface Coverage {
  source: string;
  connector: string;
  status: string;
  /** Its last record up to the date and snapshot. */
  last: Date | null;
  /** When its connector last reported; null for an import, whose last record is all we know. */
  checked: Date | null;
  /** How far the record is known to reach, never past the date asked about. */
  through: Date | null;
  /** The record stops before the date. */
  gap: boolean;
}

export interface StateClaim {
  id: string; kind: string; status: string; origin: string; text: string; author: string; since: Date; evidence: string[];
  /** The status is history: the claim was replaced or withdrawn after the date. */
  past: boolean;
}

export interface StateCommitment {
  id: string; side: 'me' | 'them'; text: string; due: Date | null; counterparty: string | null; event: string | null;
  /** When it was said. A commitment is an extractor's reading of one message: it is dated by it, and proves nothing since. */
  said: Date;
  /** `noted`: nothing has settled it here, which is not the same as still standing. */
  status: 'noted' | 'done' | 'dropped';
}

export interface Situation {
  about: string;
  at: Date;
  known: Date | null;
  subjects: Subject[];
  entries: StateEntry[];
  /** Entries on the subject left out, and why. */
  withheld: { id: string; day: string; reason: 'after the date or snapshot' | 'outside the sources' | 'erased' }[];
  exchanges: Exchange[];
  claims: StateClaim[];
  commitments: StateCommitment[];
  coverage: Coverage[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Beyond this many records a word says nothing about the question (and ranking it would read them all, D-417). */
const COMMON = 20_000;
const LAG_MS = 3_600_000;
/** Conversations opened around matches (StateQuery.matches). */
const MATCHES = 12;
const uuids = (ids: Iterable<string>): string[] => [...new Set([...ids].map((i) => i.toLowerCase()).filter((i) => UUID.test(i)))];

/** The last instant of a local date, or the instant itself for a full ISO time. Null when it is neither. */
export async function moment(sql: Db, when: string, zone: string): Promise<Date | null> {
  if (/^\d{4}-\d\d-\d\d$/.test(when)) {
    if (Number.isNaN(Date.parse(when))) return null;
    const [r] = await sql<{ at: Date }[]>`
      SELECT ((${when}::date + 1)::timestamp AT TIME ZONE ${zone}) - interval '1 millisecond' AS at`;
    return r?.at ?? null;
  }
  const d = /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:?\d\d)$/.test(when) ? new Date(when) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

function reader(sql: Db, q: StateQuery) {
  const known = q.known ?? null;
  const sources = q.sources ? [...q.sources] : null;
  const all = q.scope === null;
  const synthetic = q.scope?.domain === 'synthetic';
  const learned = (e: string) => sql`coalesce((SELECT r.received_at FROM raw_inbound r WHERE r.id = ${sql(e)}.raw_id),
    uuid_extract_timestamp(${sql(e)}.id), ${sql(e)}.occurred_at)`;
  const within = (e: string) => sql`${sql(e)}.occurred_at <= ${q.at} AND (${known}::timestamptz IS NULL OR ${learned(e)} <= ${known})`;
  // The wording that stood at the date and in the snapshot: a later edit neither hides nor replaces it.
  const visible = sql`e.erased_at IS NULL AND coalesce(e.text, '') <> '' AND ${within('e')} AND s.status <> 'revoked'
    AND (${all}::boolean OR (e.domain = 'synthetic') = ${synthetic}::boolean)
    AND (${sources}::text[] IS NULL OR e.source_id = ANY(${sources}::text[]))
    AND (NOT ${q.ownerOnly === true}::boolean OR e.origin = 'owner')
    AND (${q.excludeThread ?? null}::text IS NULL OR e.thread_key IS DISTINCT FROM ${q.excludeThread ?? null})
    AND NOT EXISTS (SELECT 1 FROM events v WHERE v.source_id = e.source_id AND v.object_key = e.object_key
      AND v.object_version > e.object_version AND ${within('v')})`;
  const said = sql`m.at <= ${q.at} AND (${known}::timestamptz IS NULL OR m.at <= ${known})
    AND (${all}::boolean OR (t.domain = 'synthetic') = ${synthetic}::boolean)
    AND (${sources}::text[] IS NULL OR 'sbrain' = ANY(${sources}::text[]))
    AND (${q.excludeThread ?? null}::text IS NULL OR m.thread_id::text <> ${q.excludeThread ?? null})`;
  return { known, sources, all, synthetic, learned, within, visible, said };
}

interface Hit { id: string; conversation: string; at: Date; score: number }

/** Records by the weight of the cue's rarer words. One conversation never takes every place: each gives its best first. */
async function matching(sql: Db, r: ReturnType<typeof reader>, terms: readonly { q: string; w: number }[], n: number): Promise<Hit[]> {
  if (!terms.length) return [];
  const t = sql`unnest(${terms.map((x) => x.q)}::text[], ${terms.map((x) => x.w)}::float8[]) AS cue(q, w)`;
  // Chosen by the database: a question of common words matches a good part of a large archive.
  const byScore = sql`score DESC, at DESC, id`;
  const first = (order: typeof byScore, share: number) => sql`
    SELECT id, conversation, at, score FROM (
      SELECT hit.*, row_number() OVER (PARTITION BY conversation ORDER BY ${order}) AS k FROM hit WHERE score >= (SELECT top FROM best) * ${share}::float8) x
    ORDER BY k, ${order} LIMIT ${n}`;
  return sql<Hit[]>`
    WITH hit AS MATERIALIZED (
      SELECT e.id::text, e.source_id || ' ' || coalesce(e.thread_key, e.id::text) AS conversation, e.occurred_at AS at,
        -- A long text holds every common word: a newsletter is not about the question for that.
        (sum(cue.w) / sqrt(greatest(1, length(e.text) / 1500.0)))::float8 AS score
      FROM ${t} JOIN events e ON e.tsv @@ to_tsquery('simple', cue.q) JOIN sources s ON s.id = e.source_id
      WHERE ${r.visible} GROUP BY e.id
      -- The owner's own words to sbrain are evidence of what they want. An agent's reply is not: it can be a scenario.
      UNION ALL SELECT m.id::text, 'sbrain ' || m.thread_id, m.at, (sum(cue.w) / sqrt(greatest(1, length(m.text) / 1500.0)))::float8
      FROM ${t} JOIN messages m ON m.tsv @@ to_tsquery('simple', cue.q) JOIN threads t ON t.id = m.thread_id
      WHERE m.author = 'owner' AND ${r.said} GROUP BY m.id),
    best AS (SELECT max(score) AS top FROM hit)
    -- The best matches, and the latest ones even when they share fewer words: that is where a plan changes.
    SELECT * FROM ((${first(byScore, 0.4)}) UNION (${first(sql`at DESC, id`, 0.2)})) y ORDER BY ${byScore}`;
}

/** Words of an original worth following: its longest ones, a cheap stand-in for its rarest. */
const FOLLOWED = 10;
/** A word in more records than this does not lead anywhere in particular. */
const TELLING = 2_000;

/**
 * Later records in the words of earlier ones. A question rarely shares a word with the message that changes its answer
 * (it can be in another language), but that message often repeats the original's own: the sponsor, the artwork.
 */
async function following(sql: Db, r: ReturnType<typeof reader>, anchors: readonly StateRecord[]): Promise<string[]> {
  const asked = anchors.map((a) => ({ a, terms: cueTerms(a.text).filter((t) => !/^\d+$/.test(t)).sort((x, y) => y.length - x.length).slice(0, FOLLOWED) }));
  const weights = new Map((await weigh(sql, [...new Set(asked.flatMap((x) => x.terms))], TELLING)).map((t) => [t.term, t]));
  const rows = asked.flatMap(({ a, terms }) => {
    const mine = terms.flatMap((t) => weights.get(t) ?? []);
    const total = mine.reduce((n, t) => n + t.w, 0);
    return mine.map((t) => ({ anchor: a.id, at: a.at.toISOString(), q: t.q, w: t.w / total }));
  });
  if (!rows.length) return [];
  const found = await sql<{ id: string }[]>`
    SELECT DISTINCT id::text FROM (
      SELECT e.id, row_number() OVER (PARTITION BY f.anchor ORDER BY sum(f.w) DESC, e.occurred_at DESC, e.id) AS place, sum(f.w) AS share
      FROM unnest(${rows.map((x) => x.anchor)}::uuid[], ${rows.map((x) => x.at)}::timestamptz[], ${rows.map((x) => x.q)}::text[],
        ${rows.map((x) => x.w)}::float8[]) AS f(anchor, at, q, w)
      JOIN events e ON e.tsv @@ to_tsquery('simple', f.q) AND e.occurred_at > f.at JOIN sources s ON s.id = e.source_id
      WHERE ${r.visible} GROUP BY f.anchor, e.id) x
    WHERE place <= 3 AND share >= 0.15`;
  return found.map((x) => x.id);
}

async function weigh(sql: Db, terms: readonly string[], common = COMMON): Promise<{ term: string; q: string; w: number }[]> {
  if (!terms.length) return [];
  const rows = await sql<{ term: string; n: number; total: number }[]>`
    SELECT t.term, (SELECT count(*)::int FROM (SELECT 1 FROM events WHERE tsv @@ to_tsquery('simple', t.term || ':*') LIMIT ${common}) x) AS n,
      (SELECT count(*)::int FROM (SELECT 1 FROM events LIMIT ${COMMON}) x) AS total
    FROM unnest(${[...terms]}::text[]) AS t(term)`;
  const rare = rows.filter((r) => r.n < common);
  return (rare.length || common !== COMMON ? rare : rows.slice(0, 1)).map((r) => ({ term: r.term, q: r.term + ':*', w: Math.log(1 + (r.total + 1) / (1 + r.n)) }));
}

/** Whole records with the conversation around each, every record once. */
async function conversations(sql: Db, q: StateQuery, r: ReturnType<typeof reader>, why: ReadonlyMap<string, Why>)
  : Promise<StateRecord[]> {
  const ids = [...why.keys()];
  if (!ids.length) return [];
  const around = q.ownerOnly ? 0 : q.around ?? 6;
  type Row = Omit<StateRecord, 'why' | 'profile'>;
  const events = await sql<Row[]>`
    WITH seed AS (SELECT e.id, e.source_id, e.thread_key, e.occurred_at FROM events e JOIN sources s ON s.id = e.source_id
      WHERE e.id = ANY(${ids}::uuid[]) AND ${r.visible}),
    near AS (SELECT id FROM seed UNION SELECT n.id FROM seed CROSS JOIN LATERAL (
      (SELECT e.id FROM events e JOIN sources s ON s.id = e.source_id WHERE e.source_id = seed.source_id AND e.thread_key = seed.thread_key
        AND (e.occurred_at, e.id) < (seed.occurred_at, seed.id) AND ${r.visible} ORDER BY e.occurred_at DESC, e.id DESC LIMIT ${around})
      UNION ALL
      (SELECT e.id FROM events e JOIN sources s ON s.id = e.source_id WHERE e.source_id = seed.source_id AND e.thread_key = seed.thread_key
        AND (e.occurred_at, e.id) > (seed.occurred_at, seed.id) AND ${r.visible} ORDER BY e.occurred_at, e.id LIMIT ${around})) n)
    SELECT e.id::text, 'event' AS type, e.occurred_at AS at, ${r.learned('e')} AS learned, e.source_id AS source,
      coalesce(e.thread_key, e.id::text) AS conversation, n.result->'conversation'->>'title' AS title,
      CASE e.origin WHEN 'owner' THEN 'owner' WHEN 'owner_approved' THEN 'assistant'
        ELSE coalesce(p.name, a.name, n.result->>'author_name') END AS author,
      coalesce(a.merged_into, e.author_id)::text AS "authorId", e.origin, e.text, e.object_version > 1 AS edited
    FROM near JOIN events e ON e.id = near.id LEFT JOIN entities a ON a.id = e.author_id LEFT JOIN entities p ON p.id = a.merged_into
    LEFT JOIN event_stages n ON n.event_id = e.id AND n.stage = 'normalize'`;
  const messages = await sql<Row[]>`
    WITH seed AS (SELECT thread_id, seq FROM messages WHERE id = ANY(${ids}::uuid[]))
    SELECT DISTINCT m.id::text, 'message' AS type, m.at, m.at AS learned, 'sbrain' AS source, m.thread_id::text AS conversation,
      NULL AS title, CASE m.author WHEN 'owner' THEN 'owner' ELSE t.agent_id END AS author, NULL AS "authorId",
      CASE m.author WHEN 'owner' THEN 'owner' ELSE 'agent' END AS origin, m.text, false AS edited
    FROM seed JOIN messages m ON m.thread_id = seed.thread_id AND m.seq BETWEEN seed.seq - 1 AND seed.seq + 1
    JOIN threads t ON t.id = m.thread_id WHERE ${r.said} AND (NOT ${q.ownerOnly === true}::boolean OR m.author = 'owner')`;
  return [...events, ...messages].map((x) => ({ ...x, profile: null, why: why.get(x.id) ?? 'around' }));
}

export interface MemoryRecordState {
  id: string; at: Date; conversation: string;
  /** `later`: after the date or received after the snapshot; `outside`: not one of the sources asked about. */
  state: 'erased' | 'later' | 'outside' | 'edited' | 'ok';
}

/** What became of the cited records, for the date, the snapshot and the sources asked about. No row: not stored here. */
export async function recordStates(sql: Db, q: StateQuery, cited: Iterable<string>): Promise<Map<string, MemoryRecordState>> {
  const ids = uuids(cited);
  if (!ids.length) return new Map();
  const r = reader(sql, q);
  const rows = await sql<MemoryRecordState[]>`
    SELECT e.id::text, e.occurred_at AS at, e.source_id || ' ' || coalesce(e.thread_key, e.id::text) AS conversation, CASE
      WHEN e.erased_at IS NOT NULL THEN 'erased'
      WHEN NOT (${r.within('e')}) THEN 'later'
      WHEN s.status = 'revoked' OR (${r.sources}::text[] IS NOT NULL AND NOT e.source_id = ANY(${r.sources ?? []}::text[]))
        OR (${q.ownerOnly === true}::boolean AND e.origin <> 'owner') THEN 'outside'
      WHEN EXISTS (SELECT 1 FROM events v WHERE v.source_id = e.source_id AND v.object_key = e.object_key
        AND v.object_version > e.object_version AND ${r.within('v')}) THEN 'edited' ELSE 'ok' END AS state
    FROM events e JOIN sources s ON s.id = e.source_id WHERE e.id = ANY(${ids}::uuid[])
    UNION ALL
    SELECT m.id::text, m.at, 'sbrain ' || m.thread_id, CASE
      WHEN m.at > ${q.at} OR (${r.known}::timestamptz IS NOT NULL AND m.at > ${r.known}) THEN 'later'
      WHEN ${r.sources}::text[] IS NOT NULL AND NOT 'sbrain' = ANY(${r.sources ?? []}::text[]) THEN 'outside' ELSE 'ok' END
    FROM messages m WHERE m.id = ANY(${ids}::uuid[])
    UNION ALL
    SELECT f.id, a.at, 'forgotten', 'erased' FROM audit_log a, jsonb_array_elements_text(a.payload->'forgotten') AS f(id)
    WHERE a.event = 'memory.forget' AND jsonb_typeof(a.payload->'forgotten') = 'array' AND f.id = ANY(${ids}::text[])`;
  return new Map(rows.map((x) => [x.id, x]));
}

export async function coverage(sql: Db, q: Pick<StateQuery, 'at' | 'known' | 'sources' | 'ownerOnly' | 'scope'>): Promise<Coverage[]> {
  const r = reader(sql, { about: '', ...q });
  const rows = await sql<Omit<Coverage, 'through' | 'gap'>[]>`
    SELECT s.id AS source, s.connector, s.status, l.at AS last, least(c.updated_at, ${r.known}::timestamptz) AS checked
    FROM sources s
    LEFT JOIN source_cursors c ON c.source_id = s.id
      AND c.cursor_key = CASE WHEN s.connector IN ('bear', 'owntracks') THEN '_last_push' ELSE '_alive' END
    LEFT JOIN LATERAL (SELECT e.occurred_at AS at FROM events e WHERE e.source_id = s.id AND e.erased_at IS NULL AND ${r.within('e')}
      AND (NOT ${q.ownerOnly === true}::boolean OR e.origin = 'owner') ORDER BY e.occurred_at DESC LIMIT 1) l ON true
    WHERE s.status <> 'revoked' AND (${r.all}::boolean OR (s.domain = 'synthetic') = ${r.synthetic}::boolean)
      AND (${r.sources}::text[] IS NULL OR s.id = ANY(${r.sources}::text[])) AND (l.at IS NOT NULL OR c.updated_at IS NOT NULL)
    ORDER BY s.id`;
  return rows.map((c) => {
    const reach = Math.max(c.last?.getTime() ?? 0, c.checked?.getTime() ?? 0);
    return { ...c, through: new Date(Math.min(reach, q.at.getTime())), gap: q.at.getTime() - reach > LAG_MS };
  });
}

/** The state of what `q.about` asks, as of `q.at`. Deterministic, read-only, no model call. */
export async function situationAt(sql: Db, q: StateQuery): Promise<Situation> {
  const r = reader(sql, q);
  const files = q.files ?? await sql<FileSection[]>`
    SELECT path, section, heading, text FROM knowledge_files
    WHERE (path LIKE 'journal/%' OR (section = 0 AND path ~ '^(people|projects|topics)/'))
      AND (${r.all}::boolean OR NOT ${r.synthetic}::boolean
        OR NOT EXISTS (SELECT 1 FROM sources WHERE status = 'active' AND domain <> 'synthetic'))`;
  const subjects = namedSubjects(files, q.about);
  const names = subjects.filter((s) => !s.ambiguous).flatMap((s) => [s.title, ...s.aliases]);
  const terms = await weigh(sql, cueTerms([q.about, ...names].join(' ')));

  // Consolidated entries: the ones the cue names, then every entry they close or are closed by, then those that rest on
  // a conversation read below. Status comes from visible entries only, so an earlier date sees the earlier state.
  const journal = journalEntries(files);
  const states = await recordStates(sql, q, journal.flatMap((e) => [...e.evidence, ...(e.mark?.against ?? [])]));
  const withheld: Situation['withheld'] = [];
  const usable = new Map<string, JournalEntry>();
  const reasons = new Map<string, Situation['withheld'][number]>();
  for (const e of journal) {
    const st = e.evidence.map((id) => states.get(id)?.state);
    const reason = st.includes('erased') ? 'erased' : st.includes('later') ? 'after the date or snapshot'
      : st.includes('outside') ? 'outside the sources' : null;
    // No cited record is stored here: only the page's own date can place it.
    if (reason) reasons.set(e.id, { id: e.id, day: e.day, reason });
    else if (st.some(Boolean) || Date.parse(`${e.day}T00:00:00Z`) <= q.at.getTime()) usable.set(e.id, e);
  }
  const weight = (e: JournalEntry): number => {
    const hay = words([e.text, e.mark?.subject, e.mark?.waits, e.mark?.by, e.mark?.about].filter(Boolean).join(' '));
    const own = e.mark && subjects.some((s) => s.path === e.mark?.subject || padded(s.title) === padded(e.mark?.subject ?? '')) ? 3 : 0;
    return own + terms.reduce((n, t) => n + (hay.some((w) => w.startsWith(t.term)) ? t.w : 0), 0);
  };
  const weights = new Map(journal.map((e) => [e.id, weight(e)]));
  const floor = Math.max(0, ...weights.values()) * 0.4;
  const relevant = (id: string): boolean => floor > 0 && (weights.get(id) ?? 0) >= floor;
  for (const [id, w] of reasons) if (relevant(id)) withheld.push(w);
  const chosen = new Set([...usable.keys()].filter(relevant));

  // The records: the cue's matches, what the caller and the chosen entries cite, the latest words of whoever is named.
  const hits = await matching(sql, r, terms, q.matches ?? MATCHES);
  const why = new Map<string, Why>(hits.map((h) => [h.id, 'match']));
  const people = subjects.flatMap((s) => s.entities);
  if (people.length) {
    const latest = await sql<{ id: string }[]>`
      SELECT x.id::text FROM unnest(${uuids(people)}::uuid[]) AS p(id) CROSS JOIN LATERAL (
        SELECT e.id FROM events e JOIN sources s ON s.id = e.source_id
        WHERE e.author_id IN (SELECT n.id FROM entities n WHERE n.id = p.id OR n.merged_into = p.id) AND ${r.visible}
        ORDER BY e.occurred_at DESC, e.id DESC LIMIT ${MEMORY_SEARCH_DEFAULT}) x`;
    for (const x of latest) if (!why.has(x.id)) why.set(x.id, 'cited');
  }
  const cite = (ids: Iterable<string>): void => { for (const id of uuids(ids)) if (!why.has(id)) why.set(id, 'cited'); };
  // A question about everything ("what matters now?") names nothing: what is still open is its subject.
  if (!chosen.size && !hits.length && !subjects.length) for (const e of usable.values()) if (standing(e)) chosen.add(e.id);
  cite(q.seeds ?? []);
  for (const id of chosen) { const e = usable.get(id)!; cite([...e.evidence, ...(e.mark?.against ?? [])]); }
  // The records a named subject's own file rests on, the latest first.
  const paths = subjects.map((s) => s.path);
  const pages = !paths.length ? [] : q.files ? q.files.filter((f) => paths.includes(f.path))
    : await sql<{ text: string }[]>`SELECT text FROM knowledge_files WHERE path = ANY(${paths}::text[])`;
  const behind = await recordStates(sql, q, pages.flatMap((f) => [...f.text.matchAll(new RegExp(` · evidence (${IDS})`, 'gi'))].flatMap((m) => m[1]!.split(' '))));
  cite([...behind.values()].filter((x) => x.state === 'ok').sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, q.matches ?? MATCHES).map((x) => x.id));
  let records = await conversations(sql, q, r, why);
  const order = [...why.keys()];
  const anchors = records.filter((x) => x.why !== 'around').sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)).slice(0, q.matches ?? MATCHES);
  const later = (await following(sql, r, anchors)).filter((id) => !why.has(id));
  if (later.length) {
    for (const id of later) why.set(id, 'later');
    records = await conversations(sql, q, r, why);
  }
  const shown = new Set(records.map((x) => x.id));
  const matched = new Set(hits.map((h) => h.id));
  for (const e of usable.values()) if (e.kind !== 'summary' && e.evidence.some((id) => matched.has(id))) chosen.add(e.id);
  for (const e of [...usable.values()].reverse()) {
    const closing = e.closes.some((id) => [...chosen].some((c) => usable.get(c)!.evidence[0] === id));
    if (closing) chosen.add(e.id);
    if (chosen.has(e.id)) for (const o of usable.values()) if (e.closes.includes(o.evidence[0]!)) chosen.add(o.id);
  }
  const entries = [...usable.values()].filter((e) => chosen.has(e.id)).map((e): StateEntry => {
    // `closes` names an entry by its first evidence, which that day's summary or a plain note can share.
    const by = !standing(e) && !e.mark ? undefined : [...usable.values()].find((l) => l.id !== e.id && l.day >= e.day && l.closes.includes(e.evidence[0]!));
    const cited = e.evidence.map((id) => states.get(id)).filter((x) => x !== undefined);
    const last = Math.max(...cited.map((x) => x.at.getTime()));
    const talks = new Set(cited.map((x) => x.conversation));
    return { ...e, closedBy: by ? { id: by.id, day: by.day } : null,
      status: by ? 'closed' : standing(e) ? 'open' : 'recorded',
      changed: e.evidence.filter((id) => states.get(id)?.state === 'edited'),
      missing: e.evidence.filter((id) => !states.has(id)),
      since: records.filter((x) => talks.has(`${x.source} ${x.conversation}`) && x.at.getTime() > last).map((x) => x.id) };
  });

  // Authors by the profile that binds their account, so two people with one name stay two people.
  const bound = new Map(files.flatMap((f) => f.section === 0 && f.path.startsWith('people/')
    ? [...f.text.matchAll(/^sbrain-entity:\s*([0-9a-f-]{36})\s*$/gim)].map((m) => [m[1]!.toLowerCase(), f.path] as const) : []));
  const groups = new Map<string, Exchange>();
  for (const x of records.sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id))) {
    x.profile = bound.get(x.authorId ?? '') ?? null;
    const key = `${x.source} ${x.conversation}`;
    const g = groups.get(key) ?? { source: x.source, conversation: x.conversation, title: x.title, records: [] };
    g.title ??= x.title;
    g.records.push(x);
    groups.set(key, g);
  }
  const score = new Map<string, number>();
  for (const h of hits) score.set(h.conversation, Math.max(score.get(h.conversation) ?? 0, h.score));
  const exchanges = [...groups].sort(([a, x], [b, y]) => (score.get(b) ?? 0) - (score.get(a) ?? 0)
    || y.records.at(-1)!.at.getTime() - x.records.at(-1)!.at.getTime()).map(([, g]) => g);

  // Beliefs: current at the date by belief time, resting on nothing later, with the status they had then.
  const belief = new Date(Math.min(q.at.getTime(), r.known?.getTime() ?? Infinity));
  const claims = q.sources || q.ownerOnly || !terms.length ? [] : await sql<StateClaim[]>`
    SELECT c.id::text, c.kind, st.status, c.origin, c.text, c.author, lower(c.recorded) AS since, NOT upper_inf(c.recorded) AS past,
      ARRAY(SELECT coalesce(v.event_id, v.message_id)::text FROM claim_evidence v
        WHERE v.claim_id = c.id AND coalesce(v.event_id, v.message_id) IS NOT NULL) AS evidence
    FROM claims c CROSS JOIN LATERAL (SELECT coalesce((SELECT x.to_status FROM claim_transitions x
      WHERE x.claim_id = c.id AND x.at <= ${belief} ORDER BY x.id DESC LIMIT 1), c.status) AS status) st
    WHERE c.recorded @> ${belief}::timestamptz AND (${r.all}::boolean OR (c.domain = 'synthetic') = ${r.synthetic}::boolean)
      AND st.status IN ('observed', 'inferred', 'proposed', 'confirmed')
      AND (EXISTS (SELECT 1 FROM claim_evidence v WHERE v.claim_id = c.id AND v.event_id = ANY(${[...matched]}::uuid[]))
        OR (SELECT count(*) FROM unnest(${terms.map((t) => t.q)}::text[]) AS t(q) WHERE c.tsv @@ to_tsquery('simple', t.q))
          >= greatest(1, ceil(${terms.length}::float8 / 2)))
      AND NOT EXISTS (SELECT 1 FROM claim_evidence v JOIN events e ON e.id = v.event_id WHERE v.claim_id = c.id AND NOT (${r.within('e')}))
    ORDER BY lower(c.recorded) DESC, c.id`;
  const commitments = await sql<StateCommitment[]>`
    SELECT k.id::text, k.side, k.text, CASE WHEN k.status IN ('done', 'dropped') THEN k.status ELSE 'noted' END AS status, k.due_at AS due,
      coalesce(p.name, k.counterparty_text) AS counterparty, k.source_event::text AS event, e.occurred_at AS said
    FROM commitments k JOIN events e ON e.id = k.source_event LEFT JOIN entities p ON p.id = k.counterparty_id
    WHERE k.source_event = ANY(${[...shown].filter((id) => UUID.test(id))}::uuid[]) ORDER BY e.occurred_at DESC, k.id`;
  return { about: q.about, at: q.at, known: r.known, subjects, entries, withheld, exchanges, claims: [...claims],
    commitments: [...commitments], coverage: await coverage(sql, q) };
}
