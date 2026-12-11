// Read-only memory tools served by the gate to harness sessions (`memory_search`, `memory_get`; ORGANIZATION.md
// §4.2; MEMORY.md §8.6). Full-text search over every event, the owner's conversations with the agents (`messages`),
// the current claims and the sections of the `knowledge/` files (orch/knowledge.ts), ranked by `ts_rank × status boost
// × recency decay × scope boost × use` (D-336), top 10. Every agent reads all memory (D-240): the domain filter is gone
// (D-256); the session's project only ranks its own items first (§8.7). Domain survives only as synthetic versus real
// (ARCHITECTURE §7.1, D-257): a synthetic session sees only the synthetic world and a real one never sees it, so
// made-up people never reach a real prompt and real memory never reaches a recorded cassette. The knowledge
// repository is the instance's: real memory as soon as the instance ingests a real source. The owner's CLI passes no
// scope and sees everything. Nothing here writes.

import type { Db } from '../core/db.js';

export interface MemoryHit {
  /**
   * `event` (a recorded message from a source), `message` (a turn of the owner's conversation with an agent; `source`
   * is `thread`, `thread_key` the thread id), `claim` (a belief with provenance and status) or `file` (a section of a
   * `knowledge/` file; `id` is `<path>#<section>`, `source` is `knowledge`).
   */
  type: 'event' | 'message' | 'claim' | 'file';
  id: string;
  occurred_at: string;
  source: string;
  thread_key: string | null;
  author: string | null;
  snippet: string;
  /** Claims only: kind, epistemic status and computed origin (§5.3: epistemics are rendered). */
  kind?: string;
  status?: string;
  origin?: string;
}

export interface MemoryEvent extends MemoryHit {
  direction: string;
  permalink: string | null;
  text: string;
}

export interface MemoryClaim {
  type: 'claim';
  id: string;
  kind: string;
  status: string;
  origin: string;
  clean_chain: boolean;
  text: string;
  author: string;
  recorded_at: string;
  valid_from: string;
  attrs: Record<string, unknown>;
  evidence: { event_id: string | null; message_id: string | null; doc_path: string | null; quote: string | null; origin: string }[];
  /** Something it rests on changed and it has not been re-read yet (life-context §3.5, D-377): read it with care. */
  suspect: boolean;
}

/** Hits by default; a caller asks for more with `limit` and pages with `offset` (no maximum, D-319). */
export const MEMORY_SEARCH_DEFAULT = 10;
/** A hit's snippet: a pointer, not the text; memory_get returns the whole text. */
const SNIPPET_CHARS = 280;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Events carry no epistemic status; they rank like an `observed` claim [ASSUMPTION: 0.9]. */
const EVENT_BOOST = 0.9;

/** A thread's message, by id (memory_get). */
export interface MemoryMessage {
  type: 'message';
  id: string;
  thread_id: string;
  agent_id: string;
  seq: number;
  author: 'owner' | 'agent';
  at: string;
  text: string;
}

/** A `knowledge/` file's section (`path#n`), or the whole file (`path`), as indexed at HEAD (memory_get). */
export interface MemoryFile {
  type: 'file';
  id: string;
  path: string;
  /** The section's number; null when the whole file was asked for. */
  section: number | null;
  heading: string | null;
  commit: string;
  changed_at: string;
  text: string;
}

/** Items of the session's own project rank this much higher (§8.7) [ASSUMPTION: a tuning default]. */
export const SCOPE_BOOST = 1.5;

/**
 * A session's domain and project, or null for the owner (no filter). Only `synthetic` versus real filters (D-257);
 * `project` (`project:<slug>`, a Project Lead's) ranks that project's items first.
 */
export type MemoryScope = { domain: string; project?: string | null } | null;

/** A session's scope: its domain, and the project of a Project Lead (`pl:<slug>`). */
export function sessionScope(s: { agentId: string; domain: string }): Exclude<MemoryScope, null> {
  return { domain: s.domain, project: s.agentId.startsWith('pl:') ? `project:${s.agentId.slice(3)}` : null };
}

/** SQL parameters for the synthetic/real split: `all` skips it, otherwise rows must match `synthetic`. */
function split(scope: MemoryScope): { all: boolean; synthetic: boolean } {
  return { all: scope === null, synthetic: scope?.domain === 'synthetic' };
}

/**
 * Top matches for a free-text query: any of its words (OR; hyphenated words stay phrases), simple config,
 * unaccented, over events, thread messages, current claims (`rejected`, `superseded` and `retracted` ones are
 * history, not belief) and `knowledge/` file sections. Score = ts_rank × status boost (confirmed 1.0, observed 0.9,
 * inferred 0.6, proposed 0.5; events and messages 0.9, files 1.0) × a 30-day half-life recency decay (none for
 * decisions, preferences, directives and files: a file is kept current) × SCOPE_BOOST for the session's project ×
 * `1 + ln(1 + use_count)` for claims (D-336). AND semantics missed relevant messages in S05: agents write
 * several-word queries, and one absent word dropped the hit.
 */
export async function memorySearch(sql: Db, scope: MemoryScope, query: string, limit = MEMORY_SEARCH_DEFAULT, offset = 0)
  : Promise<MemoryHit[]> {
  const { all, synthetic } = split(scope);
  const project = scope?.project ?? null;
  const q = query.trim();
  if (q.length === 0) throw new RangeError('query must not be empty');
  const n = Math.max(1, Math.floor(limit));
  const skip = Math.max(0, Math.floor(offset));
  const rows = await sql<(MemoryHit & { score: number; kind: string | null; status: string | null; origin: string | null })[]>`
    WITH q AS (SELECT replace(plainto_tsquery('simple', unaccent_imm(${q}))::text, ' & ', ' | ')::tsquery AS tq,
                      ${project}::text AS project, ${SCOPE_BOOST}::float8 AS boost),
    hits AS (
      SELECT 'event' AS type, e.id::text AS id, e.occurred_at AS at, e.source_id AS source, e.thread_key, a.name AS author,
             left(coalesce(e.text, ''), ${SNIPPET_CHARS}) AS snippet, NULL::text AS kind, NULL::text AS status,
             NULL::text AS origin,
             ts_rank(e.tsv, q.tq) * ${EVENT_BOOST}
               * power(0.5, greatest(extract(epoch FROM now() - e.occurred_at), 0) / (30 * 86400.0))
               * CASE WHEN e.scope = q.project THEN q.boost ELSE 1.0 END AS score
      FROM events e LEFT JOIN entities a ON a.id = e.author_id, q
      WHERE e.erased_at IS NULL AND e.tsv @@ q.tq AND (${all}::boolean OR (e.domain = 'synthetic') = ${synthetic}::boolean)
      UNION ALL
      SELECT 'message', m.id::text, m.at, 'thread', m.thread_id::text, CASE m.author WHEN 'owner' THEN 'owner' ELSE t.agent_id END,
             left(m.text, ${SNIPPET_CHARS}), NULL, NULL, NULL,
             ts_rank(m.tsv, q.tq) * ${EVENT_BOOST} * power(0.5, greatest(extract(epoch FROM now() - m.at), 0) / (30 * 86400.0))
               * CASE WHEN t.scope = q.project THEN q.boost ELSE 1.0 END
      FROM messages m JOIN threads t ON t.id = m.thread_id, q
      WHERE m.tsv @@ q.tq AND (${all}::boolean OR (t.domain = 'synthetic') = ${synthetic}::boolean)
      UNION ALL
      SELECT 'claim', c.id::text, lower(c.recorded), 'memory', NULL, c.author, left(c.text, ${SNIPPET_CHARS}), c.kind, c.status,
             c.origin,
             ts_rank(c.tsv, q.tq)
               * CASE c.status WHEN 'confirmed' THEN 1.0 WHEN 'observed' THEN 0.9 WHEN 'inferred' THEN 0.6 ELSE 0.5 END
               * CASE WHEN c.kind IN ('decision', 'preference', 'directive') THEN 1.0
                      ELSE power(0.5, greatest(extract(epoch FROM now() - lower(c.recorded)), 0) / (30 * 86400.0)) END
               * CASE WHEN c.scope = q.project THEN q.boost ELSE 1.0 END * (1 + ln(1 + c.use_count))
      FROM claims c, q
      WHERE upper_inf(c.recorded) AND (${all}::boolean OR (c.domain = 'synthetic') = ${synthetic}::boolean)
        AND c.status IN ('observed', 'inferred', 'proposed', 'confirmed') AND c.tsv @@ q.tq
      UNION ALL
      SELECT 'file', f.path || '#' || f.section, f.changed_at, 'knowledge', NULL, NULL, left(f.text, ${SNIPPET_CHARS}), NULL,
             NULL, NULL, ts_rank(f.tsv, q.tq) * CASE WHEN f.scope = q.project THEN q.boost ELSE 1.0 END
      FROM knowledge_files f, q
      WHERE f.tsv @@ q.tq AND (${all}::boolean OR NOT ${synthetic}::boolean
        OR NOT EXISTS (SELECT 1 FROM sources WHERE status = 'active' AND domain <> 'synthetic'))
    )
    SELECT type, id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at, source, thread_key,
           author, snippet, kind, status, origin, score
    FROM hits ORDER BY score DESC, at DESC, id LIMIT ${n} OFFSET ${skip}`;
  return rows.map(({ score: _s, kind, status, origin, ...h }) => (h.type === 'claim'
    ? { ...h, kind: kind ?? '', status: status ?? '', origin: origin ?? '' } : h));
}

/** One thread message by id; null when absent or on the other side of the synthetic/real split. */
export async function memoryGetMessage(sql: Db, scope: MemoryScope, id: string): Promise<MemoryMessage | null> {
  if (!UUID_RE.test(id)) return null;
  const { all, synthetic } = split(scope);
  const [row] = await sql<MemoryMessage[]>`
    SELECT 'message' AS type, m.id::text, m.thread_id::text, t.agent_id, m.seq, m.author,
           to_char(m.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, m.text
    FROM messages m JOIN threads t ON t.id = m.thread_id
    WHERE m.id = ${id} AND (${all}::boolean OR (t.domain = 'synthetic') = ${synthetic}::boolean)`;
  return row ?? null;
}

/**
 * A `knowledge/` file's section by the id memory_search returned (`<path>#<n>`), or the whole indexed file by its
 * path; null when not indexed, or for a synthetic session on an instance that ingests a real source.
 */
export async function memoryGetFile(sql: Db, scope: MemoryScope, id: string): Promise<MemoryFile | null> {
  const m = /^(.+)#(\d+)$/.exec(id);
  const path = m?.[1] ?? id;
  const section = m?.[2] === undefined ? null : Number(m[2]);
  const { all, synthetic } = split(scope);
  const rows = await sql<{ section: number; heading: string | null; commit: string; changed_at: string; text: string }[]>`
    SELECT section, heading, commit, to_char(changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS changed_at, text
    FROM knowledge_files
    WHERE path = ${path} AND (${section}::int IS NULL OR section = ${section}::int)
      AND (${all}::boolean OR NOT ${synthetic}::boolean
        OR NOT EXISTS (SELECT 1 FROM sources WHERE status = 'active' AND domain <> 'synthetic'))
    ORDER BY section`;
  const first = rows[0];
  if (!first) return null;
  return { type: 'file', id, path, section, heading: section === null ? null : first.heading, commit: first.commit,
    changed_at: first.changed_at, text: rows.map((r) => r.text).join('\n\n') };
}

/** One event by id; null when absent, erased or on the other side of the synthetic/real split. */
export async function memoryGet(sql: Db, scope: MemoryScope, id: string): Promise<MemoryEvent | null> {
  if (!UUID_RE.test(id)) return null;
  const { all, synthetic } = split(scope);
  const [row] = await sql<MemoryEvent[]>`
    SELECT 'event' AS type, e.id::text, to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at,
           e.source_id AS source, e.thread_key, a.name AS author, left(coalesce(e.text, ''), ${SNIPPET_CHARS}) AS snippet,
           e.direction, e.permalink, coalesce(e.text, '') AS text
    FROM events e LEFT JOIN entities a ON a.id = e.author_id
    WHERE e.id = ${id} AND e.erased_at IS NULL AND (${all}::boolean OR (e.domain = 'synthetic') = ${synthetic}::boolean)`;
  return row ?? null;
}

/**
 * One claim by id, with its evidence (any version of the lineage, so a superseded citation still resolves); null on
 * the other side of the synthetic/real split.
 */
export async function memoryGetClaim(sql: Db, scope: MemoryScope, id: string): Promise<MemoryClaim | null> {
  if (!UUID_RE.test(id)) return null;
  const { all, synthetic } = split(scope);
  const [c] = await sql<Omit<MemoryClaim, 'evidence' | 'type'>[]>`
    SELECT id::text, kind, status, origin, clean_chain, text, author, attrs,
           to_char(lower(recorded) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS recorded_at,
           to_char(lower(valid) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_from
    FROM claims WHERE id = ${id} AND (${all}::boolean OR (domain = 'synthetic') = ${synthetic}::boolean)`;
  if (!c) return null;
  const evidence = await sql<MemoryClaim['evidence']>`
    SELECT event_id::text, message_id::text, doc_path, quote, origin FROM claim_evidence WHERE claim_id = ${id}`;
  const [s] = await sql<{ suspect: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM suspects WHERE item_kind = 'claim' AND item_id = ${id} AND outcome IS NULL) AS suspect`;
  return { type: 'claim', ...c, evidence: [...evidence], suspect: s?.suspect ?? false };
}
