// `sbrain set-aside` and `sbrain put-back` (D-451): the messages the owner keeps for themselves leave every reader (search,
// the door, the nightly reading) without being deleted. The work is migration 0058's two functions; this module calls them
// in batches, in one transaction with one audit row that holds counts and reasons, never content.

import type { Sql } from '../core/db.js';
import { audit } from './gateway.js';

const BATCH = 2_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface AsideRow { id: string; reason: string }

/** `<event id>[<tab><reason>]` per line; blank lines and # comments are skipped. Throws RangeError naming the first bad line. */
export function parseAside(text: string): AsideRow[] {
  const out = new Map<string, AsideRow>();
  text.split('\n').forEach((l, i) => {
    if (l.trim() === '' || l.startsWith('#')) return;
    const [id = '', reason = ''] = l.split('\t').map((x) => x.trim());
    if (!UUID.test(id)) throw new RangeError(`line ${i + 1}: not a message id`);
    if (!out.has(id.toLowerCase())) out.set(id.toLowerCase(), { id: id.toLowerCase(), reason: reason || 'owner' });
  });
  return [...out.values()];
}

export async function setAside(sql: Sql, rows: readonly AsideRow[]): Promise<number> {
  return sql.begin(async (tx) => {
    let n = 0;
    for (let i = 0; i < rows.length; i += BATCH) {
      const part = rows.slice(i, i + BATCH);
      const [r] = await tx<{ n: number }[]>`SELECT event_set_aside(${part.map((x) => x.id)}::uuid[], ${part.map((x) => x.reason)}::text[]) AS n`;
      n += r?.n ?? 0;
    }
    if (n > 0) await audit(tx, { actor: 'owner:cli', event: 'memory.set_aside', ref: null, payload: { asked: rows.length, events: n } });
    return n;
  });
}

export async function putBack(sql: Sql, which: { ids: readonly string[] } | { reason: string }): Promise<number> {
  return sql.begin(async (tx) => {
    const ids = 'ids' in which ? [...which.ids]
      : (await tx<{ id: string }[]>`SELECT event_id::text AS id FROM set_aside WHERE reason = ${which.reason}`).map((r) => r.id);
    let n = 0;
    for (let i = 0; i < ids.length; i += BATCH) {
      const [r] = await tx<{ n: number }[]>`SELECT event_put_back(${ids.slice(i, i + BATCH)}::uuid[]) AS n`;
      n += r?.n ?? 0;
    }
    if (n > 0) await audit(tx, { actor: 'owner:cli', event: 'memory.put_back', ref: null, payload: { events: n } });
    return n;
  });
}

/** How many are aside, by reason and source: counts only. */
export async function asideCounts(sql: Sql): Promise<{ reason: string; source: string; n: number }[]> {
  return sql<{ reason: string; source: string; n: number }[]>`
    SELECT a.reason, e.source_id AS source, count(*)::int AS n FROM set_aside a JOIN events e ON e.id = a.event_id
    GROUP BY 1, 2 ORDER BY length(a.reason), a.reason, 2`;
}
