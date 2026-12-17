// Conversation titles on the conversation entities (D-430). A conversation entity (alias kind `conversation`, the
// connector key) carries its routing rule (routing.ts) and, from here, its title in `attrs.title`, so readers can
// name a conversation whose events were normalized before the connector knew the name. Orch owns `entities` and
// `entity_aliases` (test/writers.test.ts): connectors and the CLI come through here.

import type { Sql } from '../core/db.js';

export interface ConversationTitle {
  /** The connector key, e.g. `slack:<team>:<channel>`. */
  key: string;
  title: string;
  /** The connector's conversation type (`channel`, `group`, `im`, `mpim`), kept in attrs. */
  type: string;
}

export interface TitleUpsertResult {
  created: number;
  updated: number;
  unchanged: number;
}

/**
 * Sets the title (and type) of each conversation entity, creating the entity when the conversation has none.
 * Idempotent: a title already there is left alone. Any other attribute, the routing rule (`scope`, `project_id`) and
 * members included, is kept; the entity's name follows the title only while it is still the bare key that
 * `sbrain route set` gave it.
 */
export async function upsertConversationTitles(sql: Sql, rows: readonly ConversationTitle[]): Promise<TitleUpsertResult> {
  const result: TitleUpsertResult = { created: 0, updated: 0, unchanged: 0 };
  await sql.begin(async (tx) => {
    for (const r of rows) {
      const [hit] = await tx<{ entity_id: string }[]>`
        SELECT entity_id FROM entity_aliases WHERE alias_kind = 'conversation' AND value = ${r.key} FOR UPDATE`;
      if (hit) {
        const changed = await tx`
          UPDATE entities SET attrs = attrs || ${tx.json({ title: r.title, type: r.type })},
            name = CASE WHEN name = ${r.key} THEN ${r.title} ELSE name END
          WHERE id = ${hit.entity_id}
            AND (attrs->>'title' IS DISTINCT FROM ${r.title} OR attrs->>'type' IS DISTINCT FROM ${r.type}
              OR name = ${r.key})`;
        if (changed.count > 0) result.updated++;
        else result.unchanged++;
        continue;
      }
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO entities (kind, name, status, attrs)
        VALUES ('channel', ${r.title}, 'active', ${tx.json({ key: r.key, type: r.type, title: r.title })})
        RETURNING id`;
      if (!row) throw new Error('conversation insert failed');
      await tx`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${row.id}, 'conversation', ${r.key})`;
      result.created++;
    }
  });
  return result;
}
