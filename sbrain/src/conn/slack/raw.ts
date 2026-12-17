// What the Slack connector stores in raw_inbound.payload, and its dedup key (D-114, D-126; issue #45).
//
// The stored payload is the Slack message object exactly as Slack sent it, wrapped with the few facts the
// connector learned from authenticated API calls (`auth.test`, the conversation type): team, owner user, workspace
// URL, channel. That makes `normalizeSlack(raw)` a pure function of the row alone, re-runnable at any time.

import { z } from 'zod';

/** A Slack timestamp: seconds and microseconds, the message id within a conversation. */
export const Ts = z.string().regex(/^\d{9,10}\.\d{6}$/);
export type Ts = z.infer<typeof Ts>;

export const ChannelType = z.enum(['channel', 'group', 'im', 'mpim']);
export type ChannelType = z.infer<typeof ChannelType>;

const Edited = z.looseObject({ user: z.string().optional(), ts: Ts });

/** A message as conversations.history/replies return it, or the inner `message` of a message_changed event. */
export const SlackMessage = z.looseObject({
  type: z.literal('message'),
  subtype: z.string().optional(),
  ts: Ts,
  thread_ts: Ts.optional(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  text: z.string().optional(),
  edited: Edited.optional(),
  hidden: z.boolean().optional(),
});
export type SlackMessage = z.infer<typeof SlackMessage>;

/** A `message` event from the Events API (message.channels / .groups / .im / .mpim user events). */
export const SlackMessageEvent = SlackMessage.extend({
  channel: z.string(),
  channel_type: ChannelType.optional(),
  event_ts: Ts.optional(),
  message: SlackMessage.optional(), // message_changed
  previous_message: SlackMessage.optional(), // message_changed, message_deleted
  deleted_ts: Ts.optional(), // message_deleted
});
export type SlackMessageEvent = z.infer<typeof SlackMessageEvent>;

export const RawSlack = z.strictObject({
  v: z.literal(1),
  via: z.enum(['events', 'history']),
  team_id: z.string().min(1),
  owner_user_id: z.string().min(1),
  team_url: z.string().regex(/^https:\/\/[^\s/]+\/$/), // from auth.test, e.g. https://example.slack.com/
  channel: z.string().min(1),
  channel_type: ChannelType,
  event_id: z.string().nullable(), // the Events API delivery id; null for history
  message: SlackMessageEvent.or(SlackMessage),
  /** Display names of the message's authors (users.info; D-284 (12)), so orch names a first-seen person. Optional. */
  user_emails: z.record(z.string(), z.string()).optional(),
  user_names: z.record(z.string(), z.string().min(1).max(200)).optional(),
  /**
   * The conversation's name when the connector knew it (D-430): a channel's own name without `#`, or a DM's or group
   * DM's other members' display names. Orch reads it as the conversation title (`slackConversationTitle`). Optional:
   * absent on older rows and on a live event in a conversation no sweep has listed yet.
   */
  channel_name: z.string().min(1).max(200).optional(),
});
export type RawSlack = z.infer<typeof RawSlack>;

/** The title a conversation shows (D-430): `#name` for a channel or private channel, the members' names for a DM. */
export function slackConversationTitle(type: ChannelType, name: string): string {
  return type === 'channel' || type === 'group' ? `#${name}` : name;
}

/** Message subtypes that carry something someone said. Everything else (joins, topic changes, …) is not content. */
export const CONTENT_SUBTYPES: ReadonlySet<string | undefined> = new Set([undefined, 'thread_broadcast', 'file_share', 'me_message', 'bot_message']);

/**
 * raw_inbound.external_id for a Slack message: per message version, not per delivery, so the same message seen
 * live and again by the history sweep is stored once.
 *   `<channel>:<ts>` · an edit `<channel>:<ts>:e<edited ts>` · a delete `<channel>:<ts>:d`
 * A message_changed without an edit (Slack sends one when a thread gets a reply) is keyed by its event_ts.
 */
export function externalId(raw: Pick<RawSlack, 'channel' | 'message'>): string {
  const m = raw.message;
  const ev = m as Partial<SlackMessageEvent>;
  if (m.subtype === 'message_deleted') return `${raw.channel}:${ev.deleted_ts ?? ev.previous_message?.ts ?? m.ts}:d`;
  if (m.subtype === 'message_changed' && ev.message) {
    return `${raw.channel}:${ev.message.ts}:e${ev.message.edited?.ts ?? ev.event_ts ?? m.ts}`;
  }
  return m.edited ? `${raw.channel}:${m.ts}:e${m.edited.ts}` : `${raw.channel}:${m.ts}`;
}

/** Orders two Slack timestamps (fixed six-digit fractions, so a numeric compare of the digits is exact). */
export function compareTs(a: string, b: string): number {
  const n = (t: string): bigint => BigInt(t.replace('.', ''));
  const x = n(a), y = n(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
