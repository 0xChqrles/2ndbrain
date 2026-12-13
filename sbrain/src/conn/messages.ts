import type { Sql } from '../core/db.js';
import { addSource } from '../gate/sources.js';
// D-400. One-shot Apple Messages import. The exported record contains no attachment
// bytes or local paths. Phone and email handles are provider data, never body text.
import { z } from 'zod';
import { sha256 } from '../core/hash.js';

export const appleMessage = z.strictObject({
  guid: z.string().min(1), conversation: z.string().min(1), title: z.string().nullable(),
  group: z.boolean(), service: z.enum(['iMessage', 'SMS', 'RCS']), at: z.iso.datetime(),
  edited: z.number().int().nonnegative(), outgoing: z.boolean(), sender: z.string().nullable(),
  text: z.string().trim().min(1),
});

export function normalizeAppleMessage(payload: unknown) {
  const m = appleMessage.parse(payload);
  const threadKey = 'messages:' + m.conversation;
  const id = m.sender?.trim().toLowerCase();
  const author = m.outgoing ? null : id ? { kind: 'imessage_user', id } : null;
  return { kind: m.edited ? 'edit' as const : 'message' as const, objectKey: 'messages:' + m.guid,
    objectVersion: m.edited || 1, occurredAt: m.at, direction: m.outgoing ? 'out' as const : 'in' as const,
    threadKey, conversation: { key: threadKey, type: m.group ? 'group' : 'user', title: m.title },
    author, text: m.text, contentHash: sha256(m.text).toString('hex'), permalink: null,
    mentionsOwner: false, forwarded: null, badges: [] };
}

export async function storeMessages(sql: Sql, lines: AsyncIterable<string>, signal: AbortSignal) {
  const id = 'apple-messages';
  const registration = await addSource(sql, { id, domain: 'personal', connector: 'messages_export',
    defaultScope: null, accountRef: 'mac' }, 'owner:cli');
  if (!registration.ok) throw new Error('incompatible Messages source');
  let listed = 0, stored = 0;
  for await (const line of lines) {
    signal.throwIfAborted();
    if (!line.trim()) continue;
    const m = appleMessage.parse(JSON.parse(line));
    listed++;
    const rows = await sql`INSERT INTO raw_inbound(source_id, account, external_id, payload)
      VALUES (${id}, 'mac', ${m.guid + ':' + m.edited}, ${sql.json(m)})
      ON CONFLICT (source_id, account, external_id) DO NOTHING RETURNING id`;
    stored += rows.length;
  }
  return { listed, stored };
}
