// The store behind the OwnTracks listener (D-385): one post's messages into raw_inbound, as a connector (raw rows and
// its own cursors only; the rows' insert trigger enqueues their normalize jobs, migration 0005). One transaction per
// post: the listener answers 200 only after it committed, so a post that failed is the phone's to send again, and a
// post sent again stores nothing twice (ON CONFLICT on the message's dedup key, conn/owntracks/raw.ts).

import type { Sql } from '../../core/db.js';
import { ownTracksExternalId, RawOwnTracks } from './raw.js';

export interface OwnTracksPost {
  /** The user and device the request named, null when it named none. */
  user: string | null;
  device: string | null;
  /** The posted messages (a body that is one object is one message). */
  messages: Record<string, unknown>[];
  receivedAt: Date;
}

export interface OwnTracksStoreResult {
  source: string;
  stored: number;
  duplicates: number;
}

/** No active owntracks source takes this post: the listener answers 503 and the phone keeps the messages queued. */
export class OwnTracksNoSourceError extends Error {
  override name = 'OwnTracksNoSourceError';
}

/**
 * The active owntracks source of a post: the one whose account is `<user>/<device>`; else, when only one is active,
 * that one (a phone whose user or device id differs from the account still lands somewhere, with what it named kept in
 * the payload).
 */
async function sourceOf(sql: Sql, user: string | null, device: string | null): Promise<{ id: string; account: string }> {
  const rows = await sql<{ id: string; account_ref: string }[]>`
    SELECT id, account_ref FROM sources WHERE connector = 'owntracks' AND status = 'active' ORDER BY id`;
  const exact = user !== null && device !== null ? rows.find((r) => r.account_ref === `${user}/${device}`) : undefined;
  const row = exact ?? (rows.length === 1 ? rows[0] : undefined);
  if (!row) {
    throw new OwnTracksNoSourceError(rows.length === 0 ? 'no active owntracks source (sbrain source add … --connector owntracks)'
      : `no active owntracks source has the account ${user ?? '?'}/${device ?? '?'}`);
  }
  return { id: row.id, account: row.account_ref };
}

export async function storeOwnTracks(sql: Sql, post: OwnTracksPost): Promise<OwnTracksStoreResult> {
  const src = await sourceOf(sql, post.user, post.device);
  const at = post.receivedAt.toISOString();
  return sql.begin(async (tx) => {
    let stored = 0;
    for (const message of post.messages) {
      const raw = RawOwnTracks.parse({ v: 1, account: src.account, user: post.user, device: post.device, received_at: at, message });
      const rows = await tx`
        INSERT INTO raw_inbound (source_id, account, external_id, payload)
        VALUES (${src.id}, ${src.account}, ${ownTracksExternalId(message)}, ${tx.json(raw as never)})
        ON CONFLICT (source_id, account, external_id) DO NOTHING RETURNING id`;
      stored += rows.length;
    }
    // `sbrain status` shows the last post in place of a heartbeat (no connector process runs for this source).
    await tx`INSERT INTO source_cursors (source_id, cursor_key, value, updated_at) VALUES (${src.id}, '_last_push', ${at}, now())
             ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    return { source: src.id, stored, duplicates: post.messages.length - stored };
  });
}
