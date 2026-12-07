// The `sim` source (ROADMAP.md §15.1; issue #12): `sbrain sim say` stores a synthetic message as a raw row, like a
// connector would, and `normalizeSim` is its pure normalizer (orch calls it, like normalizeSlack).
//
// The payload is our own JSON. `as: "me"` is the owner (direction out); everyone else is inbound. Forwards and files
// are surfaced with the same D-66 badges as Telegram, so the S-audit analog (an intro in a group chat with a
// forwarded audit file) exercises the same path.

import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Sql } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import { insertAttachments, prepareAttachments } from './attachments.js';

export const SIM_SOURCE = 'sim';
export const SIM_ACCOUNT = 'sim';
/** The owner's handle in the sim world. */
export const SIM_OWNER = 'me';

const Handle = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const ChannelName = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/);
const Id = z.string().regex(/^[a-z0-9]{1,40}$/);

export const RawSim = z.strictObject({
  v: z.literal(1),
  id: Id,
  as: Handle,
  channel: ChannelName,
  channel_type: z.enum(['channel', 'group', 'im']),
  /** The thread's root message id; null starts a new thread rooted at this message. */
  thread: Id.nullable(),
  text: z.string().min(1).max(8000),
  ts: z.iso.datetime({ offset: true }),
  forwarded: z.strictObject({ from_name: z.string().min(1).max(100), date: z.iso.datetime({ offset: true }) }).nullable(),
  attachments: z.array(z.strictObject({ name: z.string().min(1).max(200), mime: z.string().max(100).nullable(),
    size: z.number().int().nonnegative().nullable() })).max(10),
});
export type RawSim = z.infer<typeof RawSim>;

export interface NormalizedSimEvent {
  kind: 'message';
  objectKey: string;
  objectVersion: number;
  occurredAt: string;
  direction: 'in' | 'out';
  threadKey: string;
  conversation: { key: string; type: 'channel' | 'group' | 'im'; title: string };
  author: { kind: 'sim_user'; id: string };
  text: string;
  contentHash: string;
  permalink: null;
  mentionsOwner: boolean;
  forwarded: { from: null; fromName: string; date: string } | null;
  attachments: { name: string; mime: string | null; size: number | null }[];
  badges: ('forwarded' | 'attachment')[];
}

export function simConversationKey(channel: string): string {
  return `sim:${channel}`;
}

export function simThreadKey(channel: string, rootId: string): string {
  return `sim:${channel}:${rootId}`;
}

/** Pure: same payload, same output. Throws on a payload that is not a valid sim row. */
export function normalizeSim(input: unknown): NormalizedSimEvent {
  const raw = RawSim.parse(input);
  const badges: NormalizedSimEvent['badges'] = [];
  if (raw.forwarded) badges.push('forwarded');
  if (raw.attachments.length > 0) badges.push('attachment');
  return {
    kind: 'message',
    objectKey: `sim:${raw.channel}:${raw.id}`,
    objectVersion: 1,
    occurredAt: new Date(raw.ts).toISOString(),
    direction: raw.as === SIM_OWNER ? 'out' : 'in',
    threadKey: simThreadKey(raw.channel, raw.thread ?? raw.id),
    conversation: { key: simConversationKey(raw.channel), type: raw.channel_type, title: raw.channel },
    author: { kind: 'sim_user', id: raw.as },
    text: raw.text,
    contentHash: sha256(raw.text).toString('hex'),
    permalink: null,
    mentionsOwner: /(^|[^\w@])@(me|owner)\b/i.test(raw.text),
    forwarded: raw.forwarded ? { from: null, fromName: raw.forwarded.from_name, date: new Date(raw.forwarded.date).toISOString() } : null,
    attachments: raw.attachments.map((a) => ({ name: a.name, mime: a.mime, size: a.size })),
    badges,
  };
}

export interface SimFile {
  name: string;
  mime: string | null;
  bytes: Uint8Array;
}

export interface SimSayInput {
  as: string;
  channel: string;
  channelType?: 'channel' | 'group' | 'im';
  thread?: string | null;
  text: string;
  at: Date;
  forwardedFrom?: { name: string; date: Date } | null;
  files?: readonly SimFile[];
  /** Also deliver the same message a second time (a duplicate delivery, dropped by UNIQUE). */
  dup?: boolean;
}

export interface SimSayResult {
  id: string;
  threadKey: string;
  /** One entry per delivery: the raw row id, or null when the delivery was a duplicate. */
  deliveries: (string | null)[];
}

export function newSimId(at: Date): string {
  return `${at.getTime().toString(36)}${randomBytes(3).toString('hex')}`;
}

/**
 * Stores a sim message in raw_inbound (source `sim`), with its files when given (stored like a connector's, D-128).
 * The insert trigger enqueues orch's normalize job in the same transaction.
 */
export async function simSay(sql: Sql, input: SimSayInput, opts: { dataDir?: string } = {}): Promise<SimSayResult> {
  const id = newSimId(input.at);
  const files = input.files ?? [];
  const raw: RawSim = RawSim.parse({
    v: 1,
    id,
    as: input.as,
    channel: input.channel,
    channel_type: input.channelType ?? 'channel',
    thread: input.thread ?? null,
    text: input.text,
    ts: input.at.toISOString(),
    forwarded: input.forwardedFrom ? { from_name: input.forwardedFrom.name, date: input.forwardedFrom.date.toISOString() } : null,
    attachments: files.map((f) => ({ name: f.name, mime: f.mime, size: f.bytes.byteLength })),
  });
  const prepared = files.length === 0 || opts.dataDir === undefined ? [] : await prepareAttachments(sql, SIM_SOURCE,
    files.map((f) => ({ fileKey: `sim:${sha256(f.bytes).toString('hex').slice(0, 32)}`, name: f.name, mime: f.mime,
      size: f.bytes.byteLength, link: null, fetch: async () => f.bytes })), { dataDir: opts.dataDir, maxBytes: Number.POSITIVE_INFINITY });
  const deliveries: (string | null)[] = [];
  for (let i = 0; i < (input.dup === true ? 2 : 1); i++) {
    deliveries.push(await sql.begin(async (tx) => {
      const rows = await tx<{ id: string }[]>`
        INSERT INTO raw_inbound (source_id, account, external_id, payload)
        VALUES (${SIM_SOURCE}, ${SIM_ACCOUNT}, ${id}, ${tx.json(raw as never)})
        ON CONFLICT (source_id, account, external_id) DO NOTHING
        RETURNING id`;
      const rawId = rows[0]?.id ?? null;
      if (rawId !== null) await insertAttachments(tx, rawId, SIM_SOURCE, prepared);
      return rawId;
    }));
  }
  return { id, threadKey: simThreadKey(raw.channel, raw.thread ?? raw.id), deliveries };
}
