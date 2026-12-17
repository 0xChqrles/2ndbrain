// Raw ingestion for the Slack connector (ARCHITECTURE.md §7.1–7.3; D-114, D-126; issue #45). The connector only
// INSERTs into raw_inbound (dedup on source + account + external id) and keeps one `ts` cursor per conversation in
// source_cursors. Normalizing into `events` is orch's job (normalize.ts).

import { z } from 'zod';
import type { Db, Sql } from '../../core/db.js';
import { insertAttachments, prepareAttachments, type AttachmentOptions, type PreparedAttachment } from '../attachments.js';
import { slackAttachmentRefs, type SlackFileDownloader } from './files.js';
import { tsToDate } from './normalize.js';
import { compareTs, externalId, RawSlack, SlackMessage, SlackMessageEvent, type ChannelType } from './raw.js';
import type { SlackConversation, SlackWebApi } from './web.js';

/** Attachment download for a Slack source (D-128); without it, files are neither downloaded nor recorded. */
export interface SlackFiles extends AttachmentOptions {
  download: SlackFileDownloader;
}

export interface SlackSource {
  id: string; // sources.id
  account: string; // sources.account_ref: `<team id>/<owner user id>`
  teamId: string;
  ownerUserId: string;
  teamUrl: string;
  /** Looks up authors' display names (the connector sets it over users.info, with a cache; D-284 (12)). */
  userEmails?: ReadonlyMap<string, string>;
  userNames?: (userIds: readonly string[]) => Promise<Record<string, string>>;
  /**
   * Conversation names by channel id (D-430), for `channel_name` on the raw rows: the connector sets the map, every
   * sweep fills it from users.conversations, and live events read it. Absent: sweeps still name their rows.
   */
  conversationNames?: Map<string, string>;
}

/**
 * A conversation's name (D-430): a channel's own; for a DM or group DM, the other members' display names (the
 * source's userNames lookup, members from conversations.members). A DM's name is looked up once per process (it
 * is cached in `conversationNames`); a channel's is read on every sweep, so a rename shows. Null when unknown; a
 * failed lookup is no name, never a failed sweep.
 */
export async function conversationName(src: SlackSource, web: SlackWebApi, conv: SlackConversation): Promise<string | null> {
  if (conv.type === 'channel' || conv.type === 'group') return conv.name ?? null;
  const cached = src.conversationNames?.get(conv.id);
  if (cached !== undefined) return cached;
  if (!src.userNames) return null;
  const ids = conv.type === 'im' ? (conv.user ? [conv.user] : []) : ((await web.members?.(conv.id).catch(() => [])) ?? []);
  const others = [...new Set(ids)].filter((u) => u !== src.ownerUserId);
  if (others.length === 0) return null;
  const names = await src.userNames(others).catch((): Record<string, string> => ({}));
  const known = others.flatMap((id) => (names[id] ? [names[id]] : []));
  return known.length > 0 ? known.join(', ').slice(0, 200) : null;
}

/** The raw row with its authors' display names (other than the owner), when the source can look them up. */
async function withNames(src: SlackSource, raw: RawSlack): Promise<RawSlack> {
  if (!src.userNames) return raw;
  const m = raw.message as Partial<SlackMessageEvent>;
  const ids = [...new Set([m.user, m.message?.user, m.previous_message?.user]
    .filter((u): u is string => typeof u === 'string' && u !== src.ownerUserId))];
  if (ids.length === 0) return raw;
  const names = await src.userNames(ids).catch(() => ({}));
  const emails = Object.fromEntries(ids.flatMap((id) => {
    const email = src.userEmails?.get(id);
    return email ? [[id, email]] : [];
  }));
  return { ...raw, ...(Object.keys(names).length ? { user_names: names } : {}),
    ...(Object.keys(emails).length ? { user_emails: emails } : {}) };
}

/**
 * The source must exist, be a Slack source and be active (§7.2: a connector refuses to start without an active sources
 * row; `sbrain source add` registers it), and the token must belong to the account the row names. There is no
 * direction check: source authorization is gone (D-239, plan T3).
 */
export async function loadSlackSource(sql: Db, sourceId: string, auth: { teamId: string; userId: string; url: string })
  : Promise<SlackSource> {
  const [row] = await sql<{ connector: string; account_ref: string; status: string }[]>`
    SELECT connector, account_ref, status FROM sources WHERE id = ${sourceId}`;
  if (!row) throw new Error(`source ${sourceId}: not found`);
  if (row.connector !== 'slack') throw new Error(`source ${sourceId}: not a slack source`);
  if (row.status !== 'active') throw new Error(`source ${sourceId}: ${row.status}`);
  const account = `${auth.teamId}/${auth.userId}`;
  if (row.account_ref !== account) throw new Error(`source ${sourceId}: token belongs to another account`);
  return { id: sourceId, account, teamId: auth.teamId, ownerUserId: auth.userId, teamUrl: auth.url };
}

/**
 * Inserts one raw row, and its attachment rows when it is new; false when it was already there (a redelivery, or
 * the same message seen by the sweep).
 */
export async function insertRaw(tx: Db, src: SlackSource, raw: RawSlack, attachments: readonly PreparedAttachment[] = []): Promise<boolean> {
  const rows = await tx<{ id: string }[]>`
    INSERT INTO raw_inbound (source_id, account, external_id, payload)
    VALUES (${src.id}, ${src.account}, ${externalId(raw)}, ${tx.json(raw as never)})
    ON CONFLICT (source_id, account, external_id) DO NOTHING
    RETURNING id`;
  const id = rows[0]?.id;
  if (id !== undefined) await insertAttachments(tx, id, src.id, attachments);
  return id !== undefined;
}

/**
 * Downloads the files of a raw row that is not stored yet (outside any transaction: a download can take a while).
 * Null when there is nothing to download or the row already exists.
 */
async function prepareFiles(sql: Db, src: SlackSource, raw: RawSlack, files: SlackFiles | undefined): Promise<PreparedAttachment[] | null> {
  if (!files) return null;
  const refs = slackAttachmentRefs(raw, files.download);
  if (refs.length === 0) return null;
  const [seen] = await sql`
    SELECT 1 FROM raw_inbound WHERE source_id = ${src.id} AND account = ${src.account} AND external_id = ${externalId(raw)}`;
  if (seen) return null;
  return prepareAttachments(sql, src.id, refs, files);
}

const EventCallback = z.looseObject({
  type: z.literal('event_callback'),
  team_id: z.string(),
  event_id: z.string(),
  event: z.looseObject({ type: z.string() }),
});

/**
 * One Events API payload from Socket Mode. Message events of the source's own workspace are stored; anything else
 * is acknowledged and dropped ('ignored'). Throws on a database error, so the envelope stays unacked.
 */
export async function ingestEvent(sql: Sql, src: SlackSource, payload: unknown, files?: SlackFiles)
  : Promise<'stored' | 'duplicate' | 'ignored'> {
  const cb = EventCallback.safeParse(payload);
  if (!cb.success || cb.data.team_id !== src.teamId || cb.data.event.type !== 'message') return 'ignored';
  const ev = SlackMessageEvent.safeParse(cb.data.event);
  if (!ev.success) return 'ignored';
  const channelType = ev.data.channel_type ?? null;
  if (channelType === null) return 'ignored';
  // The name the last sweep listed (D-430); a conversation no sweep has listed yet stays unnamed until the next one.
  const name = src.conversationNames?.get(ev.data.channel);
  const raw = await withNames(src, RawSlack.parse({ v: 1, via: 'events', team_id: src.teamId, owner_user_id: src.ownerUserId,
    team_url: src.teamUrl, channel: ev.data.channel, channel_type: channelType, event_id: cb.data.event_id, message: ev.data,
    ...(name ? { channel_name: name } : {}) }));
  const prepared = await prepareFiles(sql, src, raw, files);
  const stored = prepared === null ? await insertRaw(sql, src, raw) : await sql.begin((tx) => insertRaw(tx, src, raw, prepared));
  return stored ? 'stored' : 'duplicate';
}

export function cursorKey(channel: string): string {
  return `ts:${channel}`;
}

/**
 * How far before a conversation's cursor a wide sweep looks for thread roots with new replies (D-430): 30 days
 * [ASSUMPTION]. A correctness window, not a limit on any agent's work (D-315): a reply posted while the connector was
 * down, to a root older than the cursor, is only in conversations.replies, so the sweep must find its root first.
 */
export const THREAD_LOOKBACK_MS = 30 * 86_400_000;

export interface SweepOptions {
  now: Date;
  /**
   * Also reads the replies posted after the cursor to roots up to `threadLookbackMs` before it (D-430). The connector
   * sets it on the sweep after a Socket Mode hello, the one that recovers a gap; the 15-minute sweeps run while the
   * socket is up and leave it off, so the extra history pages are read once per (re)connect.
   */
  wide?: boolean;
  /** The wide sweep's window before the cursor (default THREAD_LOOKBACK_MS). */
  threadLookbackMs?: number;
  /** How far back the first sweep of a conversation reaches; absent (the default since D-321): the whole history. */
  backfillMs?: number;
  /** Download files on the swept messages (D-128). */
  files?: SlackFiles;
}

export interface SweepResult {
  conversations: number;
  stored: number;
  duplicates: number;
  /** Conversations whose cursor could not advance (an API error); retried on the next sweep. */
  incomplete: string[];
}

/**
 * History reconciliation (§7.1: push is only a latency optimization). For each conversation the owner is in,
 * fetches everything after its `ts` cursor, plus the replies of threads active in that window, stores them, and
 * advances the cursor in the same transaction. Live events never move the cursor, so a gap while the socket was
 * down is always swept. A reply to a thread whose root predates the cursor is in no history page: the wide sweep
 * after a (re)connect finds those roots in the window before the cursor (`wide`, D-430).
 */
export async function sweepHistory(sql: Sql, src: SlackSource, web: SlackWebApi, opts: SweepOptions): Promise<SweepResult> {
  const result: SweepResult = { conversations: 0, stored: 0, duplicates: 0, incomplete: [] };
  const fallbackOldest = opts.backfillMs === undefined ? '0' : toTs(new Date(opts.now.getTime() - opts.backfillMs));

  for (let cursor: string | null = null, first = true; first || cursor !== null; first = false) {
    const page: { conversations: SlackConversation[]; next: string | null } = await web.listConversations(cursor);
    cursor = page.next;
    for (const conv of page.conversations) {
      result.conversations++;
      try {
        const r = await sweepConversation(sql, src, web, conv, fallbackOldest, opts.files,
          opts.wide === true ? opts.threadLookbackMs ?? THREAD_LOOKBACK_MS : null);
        result.stored += r.stored;
        result.duplicates += r.duplicates;
      } catch {
        result.incomplete.push(conv.id); // one bad conversation never blocks the others
      }
    }
  }
  return result;
}

async function sweepConversation(sql: Sql, src: SlackSource, web: SlackWebApi, conv: SlackConversation,
  fallbackOldest: string, files: SlackFiles | undefined, lookbackMs: number | null): Promise<{ stored: number; duplicates: number }> {
  const [cur] = await sql<{ value: string }[]>`
    SELECT value FROM source_cursors WHERE source_id = ${src.id} AND cursor_key = ${cursorKey(conv.id)}`;
  const oldest = cur?.value ?? fallbackOldest;
  // A wide sweep reads history from before the cursor, but only to find roots: what is at or before the cursor was
  // stored by an earlier sweep, and only the replies after the cursor are fetched from those roots.
  const from = cur && lookbackMs !== null ? toTs(new Date(Math.max(0, tsToDate(cur.value).getTime() - lookbackMs))) : oldest;
  const name = await conversationName(src, web, conv);
  if (name !== null) src.conversationNames?.set(conv.id, name);

  const messages: SlackMessage[] = [];
  const roots: SlackMessage[] = [];
  // No page cap (D-321): every page until Slack has no next cursor.
  for (let c: string | null = null, first = true; first || c !== null; first = false) {
    const page: { messages: unknown[]; next: string | null } = await web.history(conv.id, from, c);
    c = page.next;
    for (const m of page.messages) {
      const parsed = SlackMessage.safeParse(m);
      if (!parsed.success) continue;
      if (compareTs(parsed.data.ts, oldest) > 0) messages.push(parsed.data);
      else roots.push(parsed.data);
    }
  }
  // Threads with replies after the cursor: their replies are not in conversations.history.
  const threads = [...messages, ...roots].filter((m) => m.thread_ts === m.ts && compareTs(String(m['latest_reply'] ?? m.ts), oldest) > 0);
  for (const t of threads) {
    for (let c: string | null = null, first = true; first || c !== null; first = false) {
      const page: { messages: unknown[]; next: string | null } = await web.replies(conv.id, t.ts, oldest, c);
      c = page.next;
      for (const m of page.messages) {
        const parsed = SlackMessage.safeParse(m);
        if (parsed.success && parsed.data.ts !== t.ts) messages.push(parsed.data);
      }
    }
  }

  const raws: RawSlack[] = [];
  for (const m of messages) {
    raws.push(await withNames(src, RawSlack.parse({ v: 1, via: 'history', team_id: src.teamId, owner_user_id: src.ownerUserId,
      team_url: src.teamUrl, channel: conv.id, channel_type: conv.type satisfies ChannelType, event_id: null, message: m,
      ...(name !== null ? { channel_name: name } : {}) })));
  }
  const prepared: (PreparedAttachment[] | null)[] = [];
  for (const raw of raws) prepared.push(await prepareFiles(sql, src, raw, files));

  return sql.begin(async (tx) => {
    let stored = 0, duplicates = 0;
    for (const [i, raw] of raws.entries()) {
      if (await insertRaw(tx, src, raw, prepared[i] ?? [])) stored++;
      else duplicates++;
    }
    // The cursor follows top-level messages only (history is keyed on them); a failed fetch throws before this.
    const newest = messages.filter((m) => m.thread_ts === undefined || m.thread_ts === m.ts)
      .reduce<string | null>((max, m) => (max === null || compareTs(m.ts, max) > 0 ? m.ts : max), null);
    if (newest !== null && compareTs(newest, oldest) > 0) {
      await tx`
        INSERT INTO source_cursors (source_id, cursor_key, value, updated_at)
        VALUES (${src.id}, ${cursorKey(conv.id)}, ${newest}, now())
        ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
        WHERE source_cursors.value::numeric < EXCLUDED.value::numeric`;
    }
    return { stored, duplicates };
  });
}

/** A Date as a Slack `ts` (for `oldest`). */
export function toTs(d: Date): string {
  const ms = d.getTime();
  return `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1000).padStart(6, '0')}`;
}
