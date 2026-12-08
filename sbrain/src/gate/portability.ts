// Memory portability (M4, issue #34; MEMORY.md §8.8 "Portability"; D-210). `sbrain export --jsonl` writes the claim
// memory as JSON lines; `sbrain import --jsonl` loads such a file into an empty database, every id, status, origin,
// clean_chain, lineage and time preserved. CI round-trips it (test/memory.ops.test.ts): export → import into a fresh
// database → export again gives the same bytes.
//
// Format (version 1): the first line is the header {"type":"header","counts":{…},"domain":…,"format":…,"version":1};
// then one line per row, `{"type":"<type>",…}` with the row's columns as RFC 8785 canonical JSON (sorted keys), in
// TYPE_ORDER and, within a type, by primary key. Times are PostgreSQL's ISO text in UTC (microseconds kept), ranges
// their text form, bytea `\x…` hex. No export time: the same memory gives the same bytes.
//
// What is exported: claims (every version), their evidence and transitions, commitments, the entity directory, and
// what those rows point at so the graph re-imports: the events and thread messages cited as evidence (and their
// threads), the sources of those events, and the sessions and agents the claims and threads name (as stubs: the
// fields below). Operational state is not memory and stays behind (§8.2): proposals, runs, raw rows,
// `messages.run_id`, `events.raw_id` (D-210).
//
// This module is the only caller of memory_import_* (test/writers.test.ts); the SQL refuses a non-empty database.

import { canonicalJson, type JsonObject, type JsonValue } from '../core/hash.js';
import type { Db, Sql, TxSql } from '../core/db.js';
import { audit } from './gateway.js';

export const EXPORT_FORMAT = 'sbrain.memory.jsonl';
export const EXPORT_VERSION = 1;

/** Line types, in file (and import) order: every row's references come before it. */
export const TYPE_ORDER = ['source', 'agent', 'entity', 'entity_alias', 'session', 'event', 'thread', 'message', 'claim',
  'claim_evidence', 'claim_transition', 'commitment'] as const;
export type LineType = (typeof TYPE_ORDER)[number];

const IMPORT_BATCH = 500;

/**
 * One SELECT per type, each yielding `j` (the row as jsonb) in a deterministic order. `$1` is the domain filter (NULL:
 * everything). Claims are filtered by lineage, so a lineage is never split.
 */
function exportQueries(): Record<LineType, string> {
  const claims = `SELECT c.* FROM claims c WHERE $1::text IS NULL
                    OR c.lineage_id IN (SELECT lineage_id FROM claims WHERE domain = $1::text)`;
  const commitments = `SELECT k.* FROM commitments k WHERE $1::text IS NULL OR k.domain = $1::text
                         OR k.claim_id IN (SELECT id FROM (${claims}) x)`;
  const evidence = `SELECT e.* FROM claim_evidence e WHERE e.claim_id IN (SELECT id FROM (${claims}) x)`;
  const events = `SELECT ev.* FROM events ev WHERE ev.id IN (SELECT event_id FROM (${evidence}) x WHERE event_id IS NOT NULL
                    UNION SELECT source_event FROM (${commitments}) y WHERE source_event IS NOT NULL)`;
  const messages = `SELECT m.* FROM messages m WHERE m.id IN (SELECT message_id FROM (${evidence}) x WHERE message_id IS NOT NULL)`;
  const threads = `SELECT t.* FROM threads t WHERE t.id IN (SELECT thread_id FROM (${messages}) x)`;
  const sessions = `SELECT s.* FROM sessions s WHERE s.id IN (SELECT created_session FROM (${claims}) x WHERE created_session IS NOT NULL
                      UNION SELECT session_id FROM (${threads}) y WHERE session_id IS NOT NULL)`;
  return {
    source: `SELECT jsonb_build_object('id', s.id, 'connector', s.connector, 'account_ref', s.account_ref, 'domain', s.domain,
               'directions', s.directions, 'default_scope', s.default_scope) AS j
             FROM sources s WHERE s.id IN (SELECT source_id FROM (${events}) x) ORDER BY s.id`,
    agent: `SELECT jsonb_build_object('id', a.id, 'role', a.role, 'runtime', a.runtime, 'def', a.def, 'def_sha', a.def_sha) AS j
            FROM agents a WHERE a.id IN (SELECT agent_id FROM (${sessions}) x UNION SELECT agent_id FROM (${threads}) y)
            ORDER BY a.id`,
    entity: `SELECT to_jsonb(e) AS j FROM entities e ORDER BY e.id`,
    entity_alias: `SELECT to_jsonb(a) AS j FROM entity_aliases a ORDER BY a.alias_kind, a.value`,
    session: `SELECT jsonb_build_object('id', s.id, 'tree_id', s.tree_id, 'agent_id', s.agent_id, 'domain', s.domain,
                'origin_channel', s.origin_channel, 'created_at', s.created_at) AS j
              FROM (${sessions}) s ORDER BY s.id`,
    event: `SELECT to_jsonb(ev) - 'tsv' - 'raw_id' AS j FROM (${events}) ev ORDER BY ev.id`,
    // engine_session_id names a transcript on this host and engine_lane the lane it lives on (a cache, §5.5): never
    // exported (D-277, D-287); nor are the pack (D-338) and note_committed_at (this host's knowledge/, D-343).
    thread: `SELECT to_jsonb(t) - 'engine_session_id' - 'engine_lane' - 'pack' - 'pack_hash' - 'pack_commit' - 'pack_items' - 'note_committed_at' AS j FROM (${threads}) t ORDER BY t.id`,
    message: `SELECT to_jsonb(m) - 'tsv' - 'run_id' AS j FROM (${messages}) m ORDER BY m.id`,
    claim: `SELECT to_jsonb(c) - 'tsv' AS j FROM (${claims}) c ORDER BY c.id`,
    claim_evidence: `SELECT to_jsonb(e) AS j FROM (${evidence}) e ORDER BY e.claim_id, to_jsonb(e)::text`,
    claim_transition: `SELECT to_jsonb(t) AS j FROM claim_transitions t WHERE t.claim_id IN (SELECT id FROM (${claims}) x) ORDER BY t.id`,
    commitment: `SELECT to_jsonb(k) AS j FROM (${commitments}) k ORDER BY k.id`,
  };
}

function line(type: string, row: JsonValue): string {
  if (row === null || typeof row !== 'object' || Array.isArray(row) || 'type' in row) {
    throw new Error(`export: a ${type} row is not an object without a "type" key`);
  }
  const body = canonicalJson(row as JsonObject);
  return body === '{}' ? `{"type":${JSON.stringify(type)}}` : `{"type":${JSON.stringify(type)},${body.slice(1)}`;
}

export interface ExportResult {
  lines: string[];
  counts: Record<LineType, number>;
}

/**
 * The export as lines (header first), from one consistent snapshot. Read-only: it runs in a read-only, repeatable-read
 * transaction with the session settings that make PostgreSQL's text output of times, ranges and bytes fixed.
 */
export async function exportMemory(sql: Sql, opts: { domain?: string | null } = {}): Promise<ExportResult> {
  const domain = opts.domain ?? null;
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    await tx`SET LOCAL TimeZone = 'UTC'`;
    await tx`SET LOCAL DateStyle = 'ISO, YMD'`;
    await tx`SET LOCAL bytea_output = 'hex'`;
    await tx`SET LOCAL extra_float_digits = 1`;
    const queries = exportQueries();
    const counts = {} as Record<LineType, number>;
    const body: string[] = [];
    for (const type of TYPE_ORDER) {
      const q = queries[type];
      const rows = await tx.unsafe<{ j: JsonValue }[]>(q, q.includes('$1') ? [domain] : []);
      counts[type] = rows.length;
      for (const r of rows) body.push(line(type, r.j));
    }
    const header = line('header', { counts, domain, format: EXPORT_FORMAT, version: EXPORT_VERSION } as unknown as JsonObject);
    return { lines: [header, ...body], counts };
  });
}

export interface ImportResult {
  counts: Record<LineType, number>;
}

export class ImportError extends Error {
  override name = 'ImportError';
}

/** Parses and checks an export file's lines: the header, known types in TYPE_ORDER, counts that match. */
export function parseExport(text: string): { header: { domain: string | null; counts: Record<string, number> };
  rows: Map<LineType, JsonObject[]> } {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) throw new ImportError('empty file');
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
  } catch {
    throw new ImportError('line 1: not JSON');
  }
  if (header['type'] !== 'header' || header['format'] !== EXPORT_FORMAT) throw new ImportError(`line 1: not an ${EXPORT_FORMAT} header`);
  if (header['version'] !== EXPORT_VERSION) throw new ImportError(`unsupported version ${String(header['version'])}`);
  const counts = header['counts'];
  if (counts === null || typeof counts !== 'object') throw new ImportError('line 1: no counts');
  const rows = new Map<LineType, JsonObject[]>(TYPE_ORDER.map((t) => [t, []]));
  let at = 0;
  for (let i = 1; i < lines.length; i++) {
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(lines[i] ?? '') as Record<string, unknown>;
    } catch {
      throw new ImportError(`line ${i + 1}: not JSON`);
    }
    if (o === null || typeof o !== 'object' || Array.isArray(o)) throw new ImportError(`line ${i + 1}: not an object`);
    const { type, ...row } = o;
    const idx = TYPE_ORDER.indexOf(type as LineType);
    if (idx < 0) throw new ImportError(`line ${i + 1}: unknown type ${JSON.stringify(type)}`);
    if (idx < at) throw new ImportError(`line ${i + 1}: ${String(type)} after ${TYPE_ORDER[at]}`);
    at = idx;
    rows.get(type as LineType)?.push(row as JsonObject);
  }
  for (const t of TYPE_ORDER) {
    const want = (counts as Record<string, unknown>)[t] ?? 0;
    if (want !== rows.get(t)?.length) throw new ImportError(`header says ${String(want)} ${t} rows, the file has ${rows.get(t)?.length ?? 0}`);
  }
  return { header: { domain: (header['domain'] as string | null) ?? null, counts: counts as Record<string, number> }, rows };
}

/**
 * Loads an export into an empty database in one transaction (all or nothing). Refused when any memory table has rows.
 * An owner operation on the CLI: audited with counts only.
 */
export async function importMemory(sql: Sql, text: string, opts: { actor?: string } = {}): Promise<ImportResult> {
  const parsed = parseExport(text);
  return sql.begin(async (tx: TxSql) => {
    await tx`SET LOCAL TimeZone = 'UTC'`;
    await tx`SET LOCAL DateStyle = 'ISO, YMD'`;
    await tx`SELECT memory_import_open()`;
    const counts = {} as Record<LineType, number>;
    for (const type of TYPE_ORDER) {
      const rows = parsed.rows.get(type) ?? [];
      let n = 0;
      for (let i = 0; i < rows.length; i += IMPORT_BATCH) {
        const [r] = await tx<{ n: number }[]>`
          SELECT memory_import_rows(${type}, ${tx.json(rows.slice(i, i + IMPORT_BATCH) as unknown as JsonValue)}) AS n`;
        n += r?.n ?? 0;
      }
      counts[type] = n;
    }
    await tx`SELECT memory_import_close()`;
    await audit(tx as Db, { actor: opts.actor ?? 'owner:cli', event: 'memory.import',
      payload: { domain: parsed.header.domain, ...counts } as unknown as JsonObject });
    return { counts };
  });
}
