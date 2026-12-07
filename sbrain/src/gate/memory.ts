// Read-only memory tools served by the gate to harness sessions (`memory_search`, `memory_get`; ORGANIZATION.md
// §4.2 Project Lead row; MEMORY.md §8.6). Full-text search over every event and current claim, ranked by
// `ts_rank × status boost × recency decay` (§8.6 MVP step 3), top 10. Every agent reads all memory (D-240): the
// domain filter is gone (D-256); a scope boost in the ranking comes later (ROADMAP §16 step 7). Domain survives only
// as synthetic versus real (ARCHITECTURE §7.1, D-257): a synthetic session sees only the synthetic world and a real one
// never sees it, so made-up people never reach a real prompt and real memory never reaches a recorded cassette. The
// owner's CLI passes no scope and sees everything. Nothing here writes.

import type { Db } from '../core/db.js';

export interface MemoryHit {
  /** `event` (a recorded message) or `claim` (a belief with provenance and status). */
  type: 'event' | 'claim';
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
}

/** Hits by default; a caller asks for more with `limit` and pages with `offset` (no maximum, D-319). */
export const MEMORY_SEARCH_DEFAULT = 10;
/** A hit's snippet: a pointer, not the text; memory_get returns the whole text. */
const SNIPPET_CHARS = 280;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Events carry no epistemic status; they rank like an `observed` claim [ASSUMPTION: 0.9]. */
const EVENT_BOOST = 0.9;

/** A session's domain, or null for the owner (no filter). Only `synthetic` versus real matters (D-257). */
export type MemoryScope = { domain: string } | null;

/** SQL parameters for the synthetic/real split: `all` skips it, otherwise rows must match `synthetic`. */
function split(scope: MemoryScope): { all: boolean; synthetic: boolean } {
  return { all: scope === null, synthetic: scope?.domain === 'synthetic' };
}

/**
 * Top matches for a free-text query: any of its words (OR; hyphenated words stay phrases), simple config,
 * unaccented, over events and current claims (`rejected`, `superseded` and `retracted` ones are history, not
 * belief). Score = ts_rank × status boost (confirmed 1.0, observed 0.9, inferred 0.6, proposed 0.5) × a 30-day
 * half-life recency decay (none for decisions, preferences and directives). AND semantics missed relevant messages
 * in S05: agents write several-word queries, and one absent word dropped the hit.
 */
export async function memorySearch(sql: Db, scope: MemoryScope, query: string, limit = MEMORY_SEARCH_DEFAULT, offset = 0)
  : Promise<MemoryHit[]> {
  const { all, synthetic } = split(scope);
  const q = query.trim();
  if (q.length === 0) throw new RangeError('query must not be empty');
  const n = Math.max(1, Math.floor(limit));
  const skip = Math.max(0, Math.floor(offset));
  const rows = await sql<(MemoryHit & { score: number; kind: string | null; status: string | null; origin: string | null })[]>`
    WITH q AS (SELECT replace(plainto_tsquery('simple', unaccent_imm(${q}))::text, ' & ', ' | ')::tsquery AS tq),
    hits AS (
      SELECT 'event' AS type, e.id, e.occurred_at AS at, e.source_id AS source, e.thread_key, a.name AS author,
             left(coalesce(e.text, ''), ${SNIPPET_CHARS}) AS snippet, NULL::text AS kind, NULL::text AS status,
             NULL::text AS origin,
             ts_rank(e.tsv, q.tq) * ${EVENT_BOOST}
               * power(0.5, greatest(extract(epoch FROM now() - e.occurred_at), 0) / (30 * 86400.0)) AS score
      FROM events e LEFT JOIN entities a ON a.id = e.author_id, q
      WHERE e.erased_at IS NULL AND e.tsv @@ q.tq AND (${all}::boolean OR (e.domain = 'synthetic') = ${synthetic}::boolean)
      UNION ALL
      SELECT 'claim', c.id, lower(c.recorded), 'memory', NULL, c.author, left(c.text, ${SNIPPET_CHARS}), c.kind, c.status,
             c.origin,
             ts_rank(c.tsv, q.tq)
               * CASE c.status WHEN 'confirmed' THEN 1.0 WHEN 'observed' THEN 0.9 WHEN 'inferred' THEN 0.6 ELSE 0.5 END
               * CASE WHEN c.kind IN ('decision', 'preference', 'directive') THEN 1.0
                      ELSE power(0.5, greatest(extract(epoch FROM now() - lower(c.recorded)), 0) / (30 * 86400.0)) END
      FROM claims c, q
      WHERE upper_inf(c.recorded) AND (${all}::boolean OR (c.domain = 'synthetic') = ${synthetic}::boolean)
        AND c.status IN ('observed', 'inferred', 'proposed', 'confirmed') AND c.tsv @@ q.tq
    )
    SELECT type, id::text, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at, source, thread_key,
           author, snippet, kind, status, origin, score
    FROM hits ORDER BY score DESC, at DESC, id LIMIT ${n} OFFSET ${skip}`;
  return rows.map(({ score: _s, kind, status, origin, ...h }) => (h.type === 'claim'
    ? { ...h, kind: kind ?? '', status: status ?? '', origin: origin ?? '' } : h));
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
  return { type: 'claim', ...c, evidence: [...evidence] };
}
