// Raw ingestion for the Slack connector (ARCHITECTURE.md §7.1–7.3; D-114, D-126; issue #45). The connector only
// INSERTs into raw_inbound (dedup on source + account + external id) and keeps one `ts` cursor per conversation in
// source_cursors. Normalizing into `events` is orch's job (normalize.ts).

import { z } from 'zod';
import type { Db, Sql } from '../../core/db.js';
import { compareTs, externalId, RawSlack, SlackMessage, SlackMessageEvent, type ChannelType } from './raw.js';
import type { SlackConversation, SlackWebApi } from './web.js';

export interface SlackSource {
  id: string; // sources.id
  account: string; // sources.account_ref: `<team id>/<owner user id>`
  teamId: string;
  ownerUserId: string;
  teamUrl: string;
}

/**
 * The source must exist, be a Slack source, be active and allow inbound (§7.2: a connector refuses to start
 * without an active sources row), and the token must belong to the account the row names.
 */
export async function loadSlackSource(sql: Db, sourceId: string, auth: { teamId: string; userId: string; url: string })
  : Promise<SlackSource> {
  const [row] = await sql<{ connector: string; account_ref: string; status: string; directions: string[] }[]>`
    SELECT connector, account_ref, status, directions FROM sources WHERE id = ${sourceId}`;
  if (!row) throw new Error(`source ${sourceId}: not found`);
  if (row.connector !== 'slack') throw new Error(`source ${sourceId}: not a slack source`);
  if (row.status !== 'active') throw new Error(`source ${sourceId}: ${row.status}`);
  if (!row.directions.includes('in')) throw new Error(`source ${sourceId}: inbound not authorized`);
  const account = `${auth.teamId}/${auth.userId}`;
  if (row.account_ref !== account) throw new Error(`source ${sourceId}: token belongs to another account`);
  return { id: sourceId, account, teamId: auth.teamId, ownerUserId: auth.userId, teamUrl: auth.url };
}

/** Inserts one raw row; false when it was already there (a redelivery, or the same message seen by the sweep). */
export async function insertRaw(tx: Db, src: SlackSource, raw: RawSlack): Promise<boolean> {
  const rows = await tx`
    INSERT INTO raw_inbound (source_id, account, external_id, payload)
    VALUES (${src.id}, ${src.account}, ${externalId(raw)}, ${tx.json(raw as never)})
    ON CONFLICT (source_id, account, external_id) DO NOTHING
    RETURNING id`;
  return rows.length > 0;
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
export async function ingestEvent(sql: Db, src: SlackSource, payload: unknown): Promise<'stored' | 'duplicate' | 'ignored'> {
  const cb = EventCallback.safeParse(payload);
  if (!cb.success || cb.data.team_id !== src.teamId || cb.data.event.type !== 'message') return 'ignored';
  const ev = SlackMessageEvent.safeParse(cb.data.event);
  if (!ev.success) return 'ignored';
  const channelType = ev.data.channel_type ?? null;
  if (channelType === null) return 'ignored';
  const raw = RawSlack.parse({ v: 1, via: 'events', team_id: src.teamId, owner_user_id: src.ownerUserId,
    team_url: src.teamUrl, channel: ev.data.channel, channel_type: channelType, event_id: cb.data.event_id, message: ev.data });
  return (await insertRaw(sql, src, raw)) ? 'stored' : 'duplicate';
}

export function cursorKey(channel: string): string {
  return `ts:${channel}`;
}

export interface SweepOptions {
  now: Date;
  /** How far back the first sweep of a conversation reaches (default 7 days). */
  backfillMs?: number;
  /** Page cap per conversation: a conversation with more is stored but its cursor is not advanced. */
  maxPages?: number;
}

export interface SweepResult {
  conversations: number;
  stored: number;
  duplicates: number;
  /** Conversations whose cursor could not advance (page cap hit or API error); retried on the next sweep. */
  incomplete: string[];
}

/**
 * History reconciliation (§7.1: push is only a latency optimization). For each conversation the owner is in,
 * fetches everything after its `ts` cursor, plus the replies of threads active in that window, stores them, and
 * advances the cursor in the same transaction. Live events never move the cursor, so a gap while the socket was
 * down is always swept. Known limit: a reply to a thread whose root predates the cursor is only seen live.
 */
export async function sweepHistory(sql: Sql, src: SlackSource, web: SlackWebApi, opts: SweepOptions): Promise<SweepResult> {
  const result: SweepResult = { conversations: 0, stored: 0, duplicates: 0, incomplete: [] };
  const fallbackOldest = toTs(new Date(opts.now.getTime() - (opts.backfillMs ?? 7 * 24 * 3_600_000)));
  const maxPages = opts.maxPages ?? 50;

  for (let cursor: string | null = null, first = true; first || cursor !== null; first = false) {
    const page: { conversations: SlackConversation[]; next: string | null } = await web.listConversations(cursor);
    cursor = page.next;
    for (const conv of page.conversations) {
      result.conversations++;
      try {
        const r = await sweepConversation(sql, src, web, conv, fallbackOldest, maxPages);
        result.stored += r.stored;
        result.duplicates += r.duplicates;
        if (!r.complete) result.incomplete.push(conv.id);
      } catch {
        result.incomplete.push(conv.id); // one bad conversation never blocks the others
      }
    }
  }
  return result;
}

async function sweepConversation(sql: Sql, src: SlackSource, web: SlackWebApi, conv: SlackConversation,
  fallbackOldest: string, maxPages: number): Promise<{ stored: number; duplicates: number; complete: boolean }> {
  const [cur] = await sql<{ value: string }[]>`
    SELECT value FROM source_cursors WHERE source_id = ${src.id} AND cursor_key = ${cursorKey(conv.id)}`;
  const oldest = cur?.value ?? fallbackOldest;

  const messages: SlackMessage[] = [];
  let complete = true;
  let pages = 0;
  for (let c: string | null = null, first = true; first || c !== null; first = false) {
    if (++pages > maxPages) {
      complete = false;
      break;
    }
    const page: { messages: unknown[]; next: string | null } = await web.history(conv.id, oldest, c);
    c = page.next;
    for (const m of page.messages) {
      const parsed = SlackMessage.safeParse(m);
      if (parsed.success) messages.push(parsed.data);
    }
  }
  // Threads with activity in the window: their replies are not in conversations.history.
  const threads = messages.filter((m) => m.thread_ts === m.ts && compareTs(String(m['latest_reply'] ?? m.ts), oldest) > 0);
  for (const t of threads) {
    for (let c: string | null = null, first = true; first || c !== null; first = false) {
      if (++pages > maxPages * 2) {
        complete = false;
        break;
      }
      const page: { messages: unknown[]; next: string | null } = await web.replies(conv.id, t.ts, oldest, c);
      c = page.next;
      for (const m of page.messages) {
        const parsed = SlackMessage.safeParse(m);
        if (parsed.success && parsed.data.ts !== t.ts) messages.push(parsed.data);
      }
    }
  }

  return sql.begin(async (tx) => {
    let stored = 0, duplicates = 0;
    for (const m of messages) {
      const raw = RawSlack.parse({ v: 1, via: 'history', team_id: src.teamId, owner_user_id: src.ownerUserId,
        team_url: src.teamUrl, channel: conv.id, channel_type: conv.type satisfies ChannelType, event_id: null, message: m });
      if (await insertRaw(tx, src, raw)) stored++;
      else duplicates++;
    }
    // The cursor follows top-level messages only (history is keyed on them), and only after a complete fetch.
    const newest = messages.filter((m) => m.thread_ts === undefined || m.thread_ts === m.ts)
      .reduce<string | null>((max, m) => (max === null || compareTs(m.ts, max) > 0 ? m.ts : max), null);
    if (complete && newest !== null && compareTs(newest, oldest) > 0) {
      await tx`
        INSERT INTO source_cursors (source_id, cursor_key, value, updated_at)
        VALUES (${src.id}, ${cursorKey(conv.id)}, ${newest}, now())
        ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
        WHERE source_cursors.value::numeric < EXCLUDED.value::numeric`;
    }
    return { stored, duplicates, complete };
  });
}

/** A Date as a Slack `ts` (for `oldest`). */
export function toTs(d: Date): string {
  const ms = d.getTime();
  return `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1000).padStart(6, '0')}`;
}
