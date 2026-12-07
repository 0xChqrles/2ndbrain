// A scripted Slack for the send executor's tests (D-267): an in-memory workspace that implements the gate's
// SlackSendApi (posts, reactions, and the history/replies/reactions reads reconcile makes), with failure modes that
// model the ambiguous ends of a write. Synthetic ids only (test/fixtures/slack/README.md); Slack is never called.

import { SlackApiError, type SlackMetadata, type SlackSendApi } from '../../src/conn/slack/web.js';
import { compareTs } from '../../src/conn/slack/raw.js';

export const TEAM = 'T0SYNTH01';
export const OWNER = 'U0OWNER01';
export const TEAM_URL = 'https://synthetic-example.slack.com/';

export interface FakeMessage {
  type: 'message';
  channel: string;
  user: string;
  text: string;
  ts: string;
  thread_ts?: string;
  client_msg_id?: string;
  metadata?: SlackMetadata;
}

/**
 * How the next write ends: `ok`; `posted_then_error` (Slack posted, then the reply was lost: a 502 or a timeout);
 * `error_before_post` (the same ambiguous error, but nothing was posted); `rejected` (Slack refused: not sent).
 */
export type WriteMode = 'ok' | 'posted_then_error' | 'error_before_post' | 'rejected';

export class FakeSlackSend implements SlackSendApi {
  messages: FakeMessage[] = [];
  reactionsOn = new Map<string, Map<string, string[]>>(); // `${channel}:${ts}` → emoji → users
  mode: WriteMode = 'ok';
  /** Reads fail (Slack down for the lookup too). */
  readsFail = false;
  /** Messages per history page. */
  pageSize = 200;
  /** Strip client_msg_id and metadata from what reads return (a user token that does not keep them [UNVERIFIED]). */
  dropMarkers = false;
  /** Posts that reached Slack (whatever the reply said). */
  posts = 0;
  writes = 0;
  authCalls = 0;
  team = TEAM;
  /** Runs inside auth.test (a halt landing between the claim and the post). */
  onAuth: (() => void) | null = null;
  /** A post waits for this before it reaches Slack (a write still in flight). */
  hold: Promise<void> | null = null;
  /** Store a post's bare URLs as Slack's `<https://…>` link markup [UNVERIFIED for user-token posts]. */
  rewriteLinks = false;
  #clock = Math.floor(Date.now() / 1000); // seconds (the wall clock, as Slack's ts are); every post gets a fresh ts
  #seq = 0;

  async authTest() {
    this.authCalls++;
    this.onAuth?.();
    if (this.readsFail) throw new SlackApiError('auth.test', 'http_503');
    return { teamId: this.team, userId: OWNER, url: TEAM_URL };
  }

  nextTs(): string {
    this.#seq++;
    return `${this.#clock + this.#seq}.${String(this.#seq).padStart(6, '0')}`;
  }

  /** A message someone (by default the owner, by hand) posts, as Slack would list it. */
  add(m: Omit<FakeMessage, 'type' | 'ts' | 'user'> & { user?: string; ts?: string }): FakeMessage {
    const msg: FakeMessage = { type: 'message', user: OWNER, ts: this.nextTs(), ...m };
    this.messages.push(msg);
    return msg;
  }

  /** DMs opened with conversations.open (D-318): the users key → its D channel, stable like Slack's. */
  dms = new Map<string, string>();
  openFails = false;

  async openConversation(users: readonly string[]): Promise<string> {
    if (this.openFails) throw new SlackApiError('conversations.open', 'user_not_found');
    const key = [...users].sort().join(',');
    let ch = this.dms.get(key);
    if (ch === undefined) {
      ch = `D0DM${String(this.dms.size + 1).padStart(5, '0')}`;
      this.dms.set(key, ch);
    }
    return ch;
  }

  async postMessage(input: { channel: string; text: string; threadTs: string | null; clientMsgId: string; metadata: SlackMetadata }) {
    this.writes++;
    if (this.hold) await this.hold;
    if (this.mode === 'rejected') throw new SlackApiError('chat.postMessage', 'channel_not_found', true);
    if (this.mode === 'error_before_post') throw new SlackApiError('chat.postMessage', 'http_502');
    const text = this.rewriteLinks ? input.text.replace(/https?:\/\/[^\s<>]+/g, (u) => `<${u}>`) : input.text;
    const msg = this.add({ channel: input.channel, text, client_msg_id: input.clientMsgId, metadata: input.metadata,
      ...(input.threadTs === null ? {} : { thread_ts: input.threadTs }) });
    this.posts++;
    if (this.mode === 'posted_then_error') throw new SlackApiError('chat.postMessage', 'http_502');
    return { channel: input.channel, ts: msg.ts };
  }

  async addReaction(channel: string, ts: string, name: string) {
    this.writes++;
    if (this.mode === 'rejected') throw new SlackApiError('reactions.add', 'message_not_found', true);
    if (this.mode === 'error_before_post') throw new SlackApiError('reactions.add', 'http_502');
    const key = `${channel}:${ts}`;
    const on = this.reactionsOn.get(key) ?? new Map<string, string[]>();
    const users = on.get(name) ?? [];
    if (!users.includes(OWNER)) {
      users.push(OWNER);
      this.posts++;
    }
    on.set(name, users);
    this.reactionsOn.set(key, on);
    if (this.mode === 'posted_then_error') throw new SlackApiError('reactions.add', 'http_502');
  }

  #view(m: FakeMessage): Record<string, unknown> {
    const { channel: _c, ...rest } = m;
    if (!this.dropMarkers) return rest;
    const { client_msg_id: _id, metadata: _md, ...bare } = rest;
    return bare;
  }

  #page(list: FakeMessage[], cursor: string | null): { messages: unknown[]; next: string | null } {
    if (this.readsFail) throw new SlackApiError('conversations.history', 'http_503');
    const at = cursor === null ? 0 : Number(cursor);
    const page = list.slice(at, at + this.pageSize).map((m) => this.#view(m));
    return { messages: page, next: at + this.pageSize < list.length ? String(at + this.pageSize) : null };
  }

  async historyFrom(channel: string, oldest: string, cursor: string | null) {
    const top = this.messages.filter((m) => m.channel === channel && (m.thread_ts === undefined || m.thread_ts === m.ts)
      && compareTs(m.ts, oldest) >= 0).sort((a, b) => compareTs(b.ts, a.ts));
    return this.#page(top, cursor);
  }

  async repliesFrom(channel: string, threadTs: string, oldest: string, cursor: string | null) {
    const parent = this.messages.filter((m) => m.channel === channel && m.ts === threadTs);
    const replies = this.messages.filter((m) => m.channel === channel && m.thread_ts === threadTs && m.ts !== threadTs
      && compareTs(m.ts, oldest) >= 0).sort((a, b) => compareTs(a.ts, b.ts));
    return this.#page([...parent, ...replies], cursor);
  }

  async reactions(channel: string, ts: string) {
    if (this.readsFail) throw new SlackApiError('reactions.get', 'http_503');
    if (!this.messages.some((m) => m.channel === channel && m.ts === ts)) throw new SlackApiError('reactions.get', 'message_not_found');
    return [...(this.reactionsOn.get(`${channel}:${ts}`) ?? new Map<string, string[]>()).entries()].map(([name, users]) => ({ name, users }));
  }

  /** The raw_inbound payload the connector stores for one of these messages (its Socket Mode echo). */
  echo(m: FakeMessage, channelType: 'channel' | 'group' | 'im' | 'mpim' = 'channel'): Record<string, unknown> {
    return { v: 1, via: 'events', team_id: this.team, owner_user_id: OWNER, team_url: TEAM_URL, channel: m.channel,
      channel_type: channelType, event_id: `Ev${m.ts.replace('.', '')}`,
      message: { ...this.#view(m), channel: m.channel, channel_type: channelType, event_ts: m.ts } };
  }
}
