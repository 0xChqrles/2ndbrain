// normalizeSlack: raw_inbound payload → NormalizedEvent (ARCHITECTURE.md §7.1 normalize, §7.3; D-126).
//
// Pure and deterministic: same row, same output; no I/O, no clock, no model. Orch calls it and writes `events`.
// Like every normalizer (D-65) it returns no origin, integrity or domain: orch derives those from the sources row
// and from provider-authenticated fields. `direction` and `author` come from Slack's `user` field, which Slack sets
// (it is not message text), compared with the owner id the connector got from `auth.test`.

import { sha256 } from '../../core/hash.js';
import { CONTENT_SUBTYPES, RawSlack, type ChannelType, type SlackMessage, type SlackMessageEvent } from './raw.js';

export interface NormalizedEvent {
  kind: 'message' | 'edit' | 'delete';
  /** events.object_key: one per message, across its versions. */
  objectKey: string;
  /** events.object_version: 1 for the original, the edit time in seconds for an edit, DELETE_VERSION for a delete. */
  objectVersion: number;
  occurredAt: string; // ISO 8601 (ms precision)
  direction: 'in' | 'out';
  threadKey: string;
  conversation: { key: string; type: ChannelType };
  author: { kind: 'slack_user' | 'slack_bot'; id: string } | null;
  /** Slack mrkdwn as sent; null for a delete. */
  text: string | null;
  contentHash: string; // sha256 hex of the text ('' for a delete)
  permalink: string;
  mentionsOwner: boolean;
}

/** A delete is the last version a message can have. */
export const DELETE_VERSION = 2_147_483_647;

/**
 * Returns null when the payload carries nothing someone said (a join, a topic change, a thread-reply counter
 * update). Throws on a payload that is not a valid stored Slack row.
 */
export function normalizeSlack(input: unknown): NormalizedEvent | null {
  const raw = RawSlack.parse(input);
  const m = raw.message as SlackMessage & Partial<SlackMessageEvent>;

  if (m.subtype === 'message_deleted') {
    const ts = m.deleted_ts ?? m.previous_message?.ts;
    if (!ts) return null;
    const prev = m.previous_message;
    return build(raw, { kind: 'delete', ts, threadTs: prev?.thread_ts, version: DELETE_VERSION,
      at: m.event_ts ?? m.ts, author: prev ?? null, text: null });
  }

  if (m.subtype === 'message_changed') {
    const inner = m.message;
    // No `edited`: Slack only updated metadata (reply count, unfurls). Not a new version of what was said.
    if (!inner?.edited || !CONTENT_SUBTYPES.has(inner.subtype)) return null;
    return build(raw, { kind: 'edit', ts: inner.ts, threadTs: inner.thread_ts, version: seconds(inner.edited.ts),
      at: inner.edited.ts, author: inner, text: inner.text ?? '' });
  }

  if (!CONTENT_SUBTYPES.has(m.subtype)) return null;
  if (m.edited) {
    // Seen by the history sweep after an edit: only the current version exists any more.
    return build(raw, { kind: 'edit', ts: m.ts, threadTs: m.thread_ts, version: seconds(m.edited.ts), at: m.edited.ts,
      author: m, text: m.text ?? '' });
  }
  return build(raw, { kind: 'message', ts: m.ts, threadTs: m.thread_ts, version: 1, at: m.ts, author: m, text: m.text ?? '' });
}

interface Parts {
  kind: NormalizedEvent['kind'];
  ts: string;
  threadTs: string | undefined;
  version: number;
  at: string;
  author: Pick<SlackMessage, 'user' | 'bot_id'> | null;
  text: string | null;
}

function build(raw: RawSlack, p: Parts): NormalizedEvent {
  const conv = `slack:${raw.team_id}:${raw.channel}`;
  // A channel message is its own thread; a DM without a thread is one conversation-long thread.
  const dm = raw.channel_type === 'im' || raw.channel_type === 'mpim';
  const threadKey = p.threadTs !== undefined ? `${conv}:${p.threadTs}` : dm ? conv : `${conv}:${p.ts}`;
  const author = p.author?.user !== undefined
    ? { kind: 'slack_user' as const, id: p.author.user }
    : p.author?.bot_id !== undefined ? { kind: 'slack_bot' as const, id: p.author.bot_id } : null;
  return {
    kind: p.kind,
    objectKey: `${conv}:${p.ts}`,
    objectVersion: p.version,
    occurredAt: tsToDate(p.at).toISOString(),
    direction: author?.kind === 'slack_user' && author.id === raw.owner_user_id ? 'out' : 'in',
    threadKey,
    conversation: { key: conv, type: raw.channel_type },
    author,
    text: p.text,
    contentHash: sha256(p.text ?? '').toString('hex'),
    permalink: permalink(raw.team_url, raw.channel, p.ts, p.threadTs),
    mentionsOwner: p.text !== null && p.text.includes(`<@${raw.owner_user_id}>`),
  };
}

/** The web permalink Slack itself produces for a message (and for a thread reply, with its thread). */
export function permalink(teamUrl: string, channel: string, ts: string, threadTs?: string): string {
  const base = `${teamUrl}archives/${channel}/p${ts.replace('.', '')}`;
  return threadTs !== undefined && threadTs !== ts ? `${base}?thread_ts=${threadTs}&cid=${channel}` : base;
}

export function tsToDate(ts: string): Date {
  const [s = '0', us = '0'] = ts.split('.');
  return new Date(Number(s) * 1000 + Math.floor(Number(us) / 1000));
}

function seconds(ts: string): number {
  return Number(ts.split('.')[0]);
}
