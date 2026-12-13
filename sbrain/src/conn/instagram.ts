// D-401. Instagram's JSON archive usually supplies display names, not stable
// account ids. Keep names as evidence scoped to the conversation.
import { z } from 'zod';
import { sha256 } from '../core/hash.js';
import type { Sql } from '../core/db.js';
import { addSource } from '../gate/sources.js';
import { collectExportFiles } from './aiexport/files.js';
import { readJson } from './aiexport/jsonstream.js';

function decode(s: string) {
  // Some exports serialize the individual bytes of UTF-8 as Latin-1 characters.
  const clean = s.replace(/\0/g, '').toWellFormed();
  if (/[^\u0000-\u00ff]/.test(clean)) return clean;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(clean, 'latin1')); }
  catch { return clean; }
}

const pageSchema = z.object({
  title: z.string().nullish(), thread_path: z.string().optional(),
  participants: z.array(z.object({ name: z.string().transform(decode) })),
  messages: z.array(z.object({
    sender_name: z.string().transform(decode), timestamp_ms: z.number().int().positive(),
    content: z.string().nullish(), is_unsent: z.boolean().optional(),
    share: z.object({ share_text: z.string().nullish() }).nullish(),
  })),
});
const record = z.object({
  thread: z.string().min(1), title: z.string().nullable(), group: z.boolean(),
  sender: z.string(), outgoing: z.boolean(), at: z.iso.datetime(), text: z.string().min(1), shared: z.boolean(),
});
type Message = z.infer<typeof record>;

const key = (m: Message) => sha256(JSON.stringify([m.thread, m.at, m.sender, m.text])).toString('hex');

export async function instagramArchive(inputs: string[], owner: string, emit: (m: Message) => Promise<void>) {
  const { files, errors } = await collectExportFiles(inputs);
  if (errors.length) throw new Error('unreadable Instagram input');
  const pages = files.filter((f) => /^message_\d+\.json$/i.test(f.base));
  if (!pages.length || !owner.trim()) throw new Error('expected Instagram message JSON and owner display name');
  const threads = new Set<string>();
  const stats = { pages: pages.length, rows: 0, skipped: 0, outgoing: 0, listed: 0 };
  for (const f of pages) {
    const page = pageSchema.parse(await readJson(await f.open()));
    const thread = (page.thread_path || f.path.split('/').slice(0, -1).join('/')).split('/').filter(Boolean).at(-1);
    if (!thread) throw new Error('missing Instagram conversation key');
    threads.add(thread);
    const matches = page.participants.filter((p) => p.name === owner);
    if (matches.length > 1) throw new Error('ambiguous owner in Instagram thread');
    for (const m of page.messages) {
      stats.rows++;
      const text = decode(m.content ?? '').trim();
      const quote = decode(m.share?.share_text ?? '').trim();
      if (m.is_unsent || (!text && !quote)) { stats.skipped++; continue; }
      const outgoing = m.sender_name === owner && matches.length === 1;
      await emit(record.parse({ thread, title: page.title ? decode(page.title) : null,
        group: page.participants.length > 2, outgoing, sender: m.sender_name,
        at: new Date(m.timestamp_ms).toISOString(), shared: !!m.share,
        text: [text, quote && '[shared caption] ' + quote].filter(Boolean).join('\n') }));
      stats.listed++;
      if (outgoing) stats.outgoing++;
    }
  }
  return { ...stats, threads: threads.size };
}

export function normalizeInstagram(payload: unknown) {
  const m = record.parse(payload);
  const threadKey = 'instagram:' + m.thread;
  return { kind: 'message' as const, objectKey: 'instagram:' + key(m), objectVersion: 1, occurredAt: m.at,
    direction: m.outgoing ? 'out' as const : 'in' as const, author: null, authorName: m.outgoing ? null : m.sender,
    threadKey, conversation: { key: threadKey, type: m.group ? 'group' : 'user', title: m.title },
    text: m.text, contentHash: sha256(m.text).toString('hex'), permalink: null, mentionsOwner: false,
    forwarded: null, badges: m.shared ? ['shared'] : [] };
}

export async function storeInstagram(sql: Sql, inputs: string[], owner: string, signal: AbortSignal) {
  const id = 'instagram-export';
  const registration = await addSource(sql, { id, domain: 'personal', connector: 'instagram_export',
    defaultScope: null, accountRef: 'owner' }, 'owner:cli');
  if (!registration.ok) throw new Error('incompatible Instagram source');
  let stored = 0;
  const stats = await instagramArchive(inputs, owner, async (m) => {
    signal.throwIfAborted();
    const rows = await sql`INSERT INTO raw_inbound(source_id, account, external_id, payload)
      VALUES (${id}, 'owner', ${key(m)}, ${sql.json(m)})
      ON CONFLICT (source_id, account, external_id) DO NOTHING RETURNING id`;
    stored += rows.length;
  });
  return { ...stats, stored };
}
