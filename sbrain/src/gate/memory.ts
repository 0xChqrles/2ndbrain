// Read-only memory tools served by the gate to harness sessions (`memory_search`, `memory_get`; ORGANIZATION.md
// §4.2 Project Lead row). M0: full-text search over `events.tsv` in the session's domain, top 10. The grant model of
// §8.7 (project compartments) and the hybrid retrieval of §8.6 come with the memory work (M2); under D-113 the
// domain filter is about relevance, not confidentiality. Nothing here writes.

import type { Db } from '../core/db.js';

export interface MemoryHit {
  id: string;
  occurred_at: string;
  source: string;
  thread_key: string | null;
  author: string | null;
  snippet: string;
}

export interface MemoryEvent extends MemoryHit {
  direction: string;
  integrity: string;
  permalink: string | null;
  text: string;
}

export const MEMORY_SEARCH_MAX = 10;
const SNIPPET_CHARS = 280;
const TEXT_MAX_CHARS = 8000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Top matches for a free-text query: any of its words (OR; hyphenated words stay phrases), ranked by `ts_rank`,
 * newest first on ties. Simple config, unaccented. AND semantics missed relevant messages in S05: agents write
 * several-word queries, and one absent word dropped the hit.
 */
export async function memorySearch(sql: Db, scope: { domain: string }, query: string, limit = MEMORY_SEARCH_MAX): Promise<MemoryHit[]> {
  const q = query.trim();
  if (q.length === 0 || q.length > 500) throw new RangeError('query must be 1–500 characters');
  const n = Math.max(1, Math.min(MEMORY_SEARCH_MAX, Math.floor(limit)));
  return sql<MemoryHit[]>`
    SELECT e.id::text, to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at,
           e.source_id AS source, e.thread_key, a.name AS author, left(coalesce(e.text, ''), ${SNIPPET_CHARS}) AS snippet
    FROM events e LEFT JOIN entities a ON a.id = e.author_id,
         (SELECT replace(plainto_tsquery('simple', unaccent_imm(${q}))::text, ' & ', ' | ')::tsquery AS tq) q
    WHERE e.domain = ${scope.domain} AND e.erased_at IS NULL AND e.tsv @@ q.tq
    ORDER BY ts_rank(e.tsv, q.tq) DESC, e.occurred_at DESC
    LIMIT ${n}`;
}

/** One event by id, in the session's domain; null when absent, erased or out of scope. */
export async function memoryGet(sql: Db, scope: { domain: string }, id: string): Promise<MemoryEvent | null> {
  if (!UUID_RE.test(id)) return null;
  const [row] = await sql<MemoryEvent[]>`
    SELECT e.id::text, to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at,
           e.source_id AS source, e.thread_key, a.name AS author, left(coalesce(e.text, ''), ${SNIPPET_CHARS}) AS snippet,
           e.direction, e.integrity, e.permalink, left(coalesce(e.text, ''), ${TEXT_MAX_CHARS}) AS text
    FROM events e LEFT JOIN entities a ON a.id = e.author_id
    WHERE e.id = ${id} AND e.domain = ${scope.domain} AND e.erased_at IS NULL`;
  return row ?? null;
}
