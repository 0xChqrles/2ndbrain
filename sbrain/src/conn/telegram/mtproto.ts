// The only module that imports mtcute (npm `@mtcute/node`, `@mtcute/convert`; D-244, D-269). It builds the client
// on the owner's MTProto session and implements TelegramApi over it with raw TL calls, so what the connector stores
// stays the RawTelegram v1 payload (shape.ts maps mtcute's TL names to the gramjs-style ones v1 rows use).
//
// No guard and no modes (D-239 withdrew the read-only account, D-127/D-132): the client may call anything, and sends
// as the owner through `mtcuteTelegramSend` (the gate's executor, D-271). Peers live
// in memory (MemoryStorage: better-sqlite3's native addon is never built under `ignoreScripts`); every call result
// caches the users and chats it carries, and the connector's dialogs sweep at start fills the cache.

import { convertFromGramjsSession } from '@mtcute/convert';
import { FileLocation, Long, MemoryStorage, Photo, TelegramClient, tl, type ConnectionState, type RawUpdateInfo } from '@mtcute/node';
import type { AttachmentRef } from '../attachments.js';
import { TelegramSendError, type TelegramApi, type TelegramLiveHandlers, type TelegramSendApi, type TgDialog, type TgItem,
  type TgOwnMessage, type TgSendOptions, type TgSent, type TgState } from './api.js';
import type { TelegramSessionFile } from './session.js';
import { chatOf, mediaInfo, Peer, peerKey, telegramPermalink, tlToJson, type Json, type TgChat } from './shape.js';

export interface TelegramCredentials {
  apiId: number;
  apiHash: string;
}

/** mtcute's log level for errors only (its LogManager.ERROR; the class is not exported). */
const LOG_ERRORS = 1;

/** A session string, or the parsed session `@mtcute/convert` makes from another library's. */
export type MtcuteSession = Parameters<TelegramClient['importSession']>[0];

/**
 * A client on an empty in-memory storage; nothing connects until `connectTelegram` (or the first call). `updates:
 * false` (the login command) runs no updates loop.
 */
export function createTelegramClient(creds: TelegramCredentials, opts: { updates?: boolean } = {}): TelegramClient {
  return new TelegramClient({
    apiId: creds.apiId,
    apiHash: creds.apiHash,
    storage: new MemoryStorage(),
    initConnectionOptions: { deviceModel: 'sbrain', appVersion: '0.0.0' }, // what the owner sees under Settings → Devices
    logLevel: LOG_ERRORS,
    ...(opts.updates === false ? { disableUpdates: true } : {}),
  });
}

/**
 * The session to import from the session file: a v1 file holds a GramJS StringSession (the login before D-269),
 * converted here in memory and never rewritten (the file stays valid for a rollback); a v2 file holds mtcute's string.
 * Conversion is local: it parses the DC, address and the 256-byte auth key, nothing is sent.
 */
export function sessionOf(file: TelegramSessionFile): MtcuteSession {
  return file.v === 1 ? convertFromGramjsSession(file.session) : file.session;
}

/**
 * Imports the session and checks it with `users.getUsers(self)`; resolves to the owner's user id. Never prompts: a
 * session Telegram no longer accepts (AUTH_KEY_UNREGISTERED, SESSION_REVOKED…) throws its RpcError. Telling the
 * client it is logged in starts mtcute's updates loop (live updates).
 */
export async function connectTelegram(client: TelegramClient, session: MtcuteSession): Promise<string> {
  await client.importSession(session);
  const me = await client.getMe();
  await client.notifyLoggedIn(me.raw);
  return String(me.id);
}

/** mtcute's per-call options (timeout, retries, flood-wait sleep). */
type CallParams = Parameters<TelegramClient['call']>[1];

type Entities = Map<string, { chat: TgChat; bot: boolean; phone?: string }>;

/**
 * The input peer a full (not `min`) User, Chat or Channel gives, keyed by its marked id; null for a min entity or one
 * without an access hash. Telegram sends a user or channel as `min` (its access hash only good for its photo) when
 * it appears in another chat: a group's member, a forward's origin.
 */
function inputPeerOf(e: unknown): [string, tl.TypeInputPeer] | null {
  const o = e as { _?: unknown; id?: unknown; min?: unknown; accessHash?: unknown };
  if (typeof o?.id !== 'number') return null;
  if (o._ === 'chat' || o._ === 'chatForbidden') return [`-${o.id}`, { _: 'inputPeerChat', chatId: o.id }];
  if (o.min === true || !Long.isLong(o.accessHash)) return null;
  if (o._ === 'user') return [String(o.id), { _: 'inputPeerUser', userId: o.id, accessHash: o.accessHash }];
  if (o._ === 'channel' || o._ === 'channelForbidden') {
    return [`-100${o.id}`, { _: 'inputPeerChannel', channelId: o.id, accessHash: o.accessHash }];
  }
  return null;
}

/**
 * Each chat's full input peer, per client: the connector's api (dialogs, history, difference, live) fills it and the
 * gate's sending surface (mtcuteTelegramSend) reads it, since account.ts leases them one shared client (D-430).
 */
const INPUT_PEERS = new WeakMap<TelegramClient, Map<string, tl.TypeInputPeer>>();
function inputPeers(client: TelegramClient): Map<string, tl.TypeInputPeer> {
  const m = INPUT_PEERS.get(client) ?? new Map<string, tl.TypeInputPeer>();
  INPUT_PEERS.set(client, m);
  return m;
}

function entitiesOf(...lists: Iterable<unknown>[]): Entities {
  const map: Entities = new Map();
  for (const list of lists) {
    for (const e of list) {
      const chat = chatOf(e);
      if (chat) {
        const { phone, bot } = e as { phone?: unknown; bot?: unknown };
        map.set(chat.peer, { chat, bot: bot === true, ...(typeof phone === 'string' && phone ? { phone } : {}) });
      }
    }
  }
  return map;
}

/** The file location mtcute downloads a stored message's photo or document from (the raw object keeps the bytes). */
function fileOf(msg: tl.TypeMessage): FileLocation | null {
  const media = msg._ === 'message' ? msg.media : undefined;
  if (media?._ === 'messageMediaPhoto' && media.photo?._ === 'photo') return new Photo(media.photo, media);
  if (media?._ === 'messageMediaDocument' && media.document?._ === 'document') {
    const d = media.document;
    return new FileLocation({ _: 'inputDocumentFileLocation', id: d.id, accessHash: d.accessHash, fileReference: d.fileReference,
      thumbSize: '' }, d.size, d.dcId);
  }
  return null;
}

const MESSAGE_UPDATES = new Set(['updateNewMessage', 'updateEditMessage', 'updateNewChannelMessage', 'updateEditChannelMessage']);

function messageOf(u: tl.TypeUpdate): tl.TypeMessage | null {
  return MESSAGE_UPDATES.has(u._) ? (u as { message: tl.TypeMessage }).message : null;
}

/**
 * The TelegramApi the connector uses, over a client `connectTelegram` connected. `release` replaces destroying the
 * client on `disconnect` (account.ts shares one client per process).
 */
export function mtcuteTelegramApi(client: TelegramClient, opts: { release?: () => Promise<void>; call?: CallParams } = {}): TelegramApi {
  // Chats seen in dialogs or updates: their kind and title for scope, and whether a user is a bot (D-265).
  const known: Entities = new Map();
  const remember = (m: Entities): Entities => {
    for (const [k, v] of m) known.set(k, v);
    return m;
  };
  // Each chat's full input peer, from the entities of every call result (dialogs first), so history never goes
  // through mtcute's peer storage. That storage (MemoryStorage, 0.32) overwrites a full user or channel with the
  // `min` form the next result carries (a group's member list, a forward's origin), and resolving it afterwards
  // fails (MtPeerNotFoundError, or a 400 on the min access hash): one chat's history page could break every later
  // chat that shares a person or a forward source with it (D-430). A min entity never replaces a full one here. The
  // map is the client's, shared with the sending surface.
  const inputs = inputPeers(client);
  const rememberInputs = (...lists: Iterable<unknown>[]): void => {
    for (const list of lists) {
      for (const e of list) {
        const hit = inputPeerOf(e);
        if (hit) inputs.set(hit[0], hit[1]);
      }
    }
  };

  const chatFor = (peer: Peer, ents: Entities): TgChat => {
    const key = peerKey(peer);
    const hit = ents.get(key) ?? known.get(key);
    if (hit) return hit.chat;
    // Without its entity a channel's kind is unknown: treat it as a broadcast channel, out of scope unless listed.
    return { peer: key, kind: peer._ === 'PeerUser' ? 'user' : peer._ === 'PeerChat' ? 'group' : 'channel', title: null };
  };

  const toItem = (msg: tl.TypeMessage, ents: Entities): TgItem | null => {
    if (msg._ !== 'message' && msg._ !== 'messageService') return null;
    const json = tlToJson(msg) as { [k: string]: Json };
    const peer = Peer.safeParse(json['peerId']);
    if (!peer.success) return null;
    const media = mediaInfo(json);
    const file = media === null ? null : fileOf(msg);
    const attachments: AttachmentRef[] = media === null || file === null ? [] : [{
      fileKey: media.fileKey, name: media.name, mime: media.mime, size: media.size,
      link: telegramPermalink(peer.data, msg.id),
      fetch: () => client.downloadAsBuffer(file), // upload.getFile, on the file's data centre
    }];
    // The sender (fromId; in a private chat Telegram omits it and the peer is the sender of an incoming message): a
    // bot's User entity carries `bot` (D-265), which normalize keeps as a `telegram_bot` author.
    const from = Peer.safeParse(json['fromId']);
    const sender = from.success ? from.data : json['out'] !== true ? peer.data : null;
    const senderEnt = sender?._ === 'PeerUser' ? ents.get(sender.userId) ?? known.get(sender.userId) : undefined;
    const senderBot = senderEnt?.bot === true;
    // The sender's display name (its User entity), so orch names a first-seen person (D-284 (12)).
    const senderName = senderEnt?.chat.title ?? null;
    return { chat: chatFor(peer.data, ents), message: json, attachments, ...(senderBot ? { senderBot: true as const } : {}),
      ...(senderEnt?.phone ? { senderPhone: senderEnt.phone } : {}),
      ...(senderName !== null ? { senderName: senderName.slice(0, 200) } : {}) };
  };

  const toItems = (msgs: readonly tl.TypeMessage[], ents: Entities): TgItem[] =>
    msgs.flatMap((m) => {
      const it = toItem(m, ents);
      return it ? [it] : [];
    });

  const live: { raw: (i: RawUpdateInfo) => void; state: (s: ConnectionState) => void; server: (u: tl.TypeUpdates) => void }[] = [];

  return {
    async me() {
      const me = await client.getMe();
      return String(me.id);
    },

    async getState() {
      const s = await client.call({ _: 'updates.getState' });
      return { pts: s.pts, qts: s.qts, date: s.date };
    },

    async getDifference(st: TgState) {
      const r = await client.call({ _: 'updates.getDifference', pts: st.pts, qts: st.qts, date: st.date });
      if (r._ === 'updates.differenceEmpty') return { items: [], state: { ...st, date: r.date }, final: true };
      if (r._ === 'updates.differenceTooLong') return { items: [], state: { ...st, pts: r.pts }, final: true };
      const ents = remember(entitiesOf(r.users, r.chats));
      rememberInputs(r.users, r.chats);
      const msgs = [...r.newMessages, ...r.otherUpdates.map(messageOf).filter((m) => m !== null)];
      const s = r._ === 'updates.differenceSlice' ? r.intermediateState : r.state;
      return { items: toItems(msgs, ents), state: { pts: s.pts, qts: s.qts, date: s.date }, final: r._ === 'updates.difference' };
    },

    async dialogs() {
      const out = new Map<string, TgDialog>();
      let offsetDate = 0, offsetId = 0;
      let offsetPeer: tl.TypeInputPeer = { _: 'inputPeerEmpty' };
      for (let page = 0; page < 50; page++) {
        const r = await client.call({ _: 'messages.getDialogs', offsetDate, offsetId, offsetPeer, limit: 100, hash: Long.ZERO }, opts.call);
        if (r._ === 'messages.dialogsNotModified') break;
        const ents = remember(entitiesOf(r.users, r.chats));
        rememberInputs(r.users, r.chats);
        let last: { key: string; top: number } | null = null;
        for (const d of r.dialogs) {
          if (d._ !== 'dialog') continue;
          const p = Peer.safeParse(tlToJson(d.peer));
          if (!p.success) continue;
          const key = peerKey(p.data);
          out.set(key, { chat: chatFor(p.data, ents), topMessage: d.topMessage });
          last = { key, top: d.topMessage };
        }
        if (r._ === 'messages.dialogs' || r.dialogs.length < 100 || last === null) break;
        const lastKey: string = last.key;
        const top = r.messages.find((m) => m.id === last.top && m._ !== 'messageEmpty' && keyOf(m.peerId) === lastKey);
        if (!top || top._ === 'messageEmpty') break;
        try {
          offsetPeer = inputs.get(lastKey) ?? await client.resolvePeer(Number(lastKey)); // from this page's chats and users
        } catch {
          break;
        }
        offsetDate = top.date;
        offsetId = top.id;
      }
      return [...out.values()];
    },

    async history(peer, { minId, offsetId, limit }) {
      // A chat the dialogs listed has its input peer; anything else goes through mtcute (MtPeerNotFoundError if unseen).
      const input = inputs.get(peer) ?? await client.resolvePeer(Number(peer));
      const r = await client.call({ _: 'messages.getHistory', peer: input, offsetId, offsetDate: 0, addOffset: 0, limit, maxId: 0,
        minId, hash: Long.ZERO });
      if (r._ === 'messages.messagesNotModified') return [];
      rememberInputs(r.users, r.chats);
      return toItems(r.messages, remember(entitiesOf(r.users, r.chats)));
    },

    onLive(h: TelegramLiveHandlers) {
      // mtcute emits `connecting` (or `offline`) when the connection drops and `connected` once it is usable again;
      // `updating` / `connected` also toggle while its updates loop catches up, which is not a reconnect. onLive runs
      // on a connected client, so it starts as up.
      let up = true;
      const handlers = {
        state: (s: ConnectionState) => {
          if (s === 'connected') {
            if (!up) h.connected();
            up = true;
          } else if (s === 'connecting' || s === 'offline') up = false;
        },
        // `peers` carries the message's entities. Short forms (updateShortMessage, updateShortChatMessage) come with
        // an empty index, which mtcute's updates manager fills from its peer storage (every call result's users and chats)
        // before dispatching, or, for a peer it has not cached, it fetches the difference instead, whose message
        // carries its entities. So the sender's `bot` flag and the chat's title arrive with the message.
        raw: ({ update, peers }: RawUpdateInfo) => {
          const msg = messageOf(update);
          if (msg === null) return;
          rememberInputs(peers.users.values(), peers.chats.values());
          const items = toItems([msg], remember(entitiesOf(peers.users.values(), peers.chats.values())));
          if (items.length > 0) h.items(items);
        },
        // A gap Telegram reports, seen on the server's update containers: mtcute consumes both signals there and never
        // dispatches them on onRawUpdate. It fetches the difference itself, but for a channel only when it holds a
        // base pts and the channel's peer (not after a start on the in-memory storage), so the sweeps cover the rest.
        server: (u: tl.TypeUpdates) => {
          if (u._ === 'updatesTooLong'
            || ((u._ === 'updates' || u._ === 'updatesCombined') && u.updates.some((x) => x._ === 'updateChannelTooLong'))
            || (u._ === 'updateShort' && u.update._ === 'updateChannelTooLong')) h.gap();
        },
      };
      client.onConnectionState.add(handlers.state);
      client.onRawUpdate.add(handlers.raw);
      client.onServerUpdate.add(handlers.server);
      live.push(handlers);
    },

    async disconnect() {
      for (const l of live.splice(0)) {
        client.onConnectionState.remove(l.state);
        client.onRawUpdate.remove(l.raw);
        client.onServerUpdate.remove(l.server);
      }
      await (opts.release ? opts.release() : client.destroy());
    },
  };
}

function keyOf(p: tl.TypePeer): string | null {
  const parsed = Peer.safeParse(tlToJson(p));
  return parsed.success ? peerKey(parsed.data) : null;
}

// ─────────────────────────────── sending (D-271) ───────────────────────────────

/** How long one send may take before it is an ambiguous failure (the outbox's stuck sweep waits 5 minutes). */
export const TELEGRAM_SEND_TIMEOUT_MS = 15_000;

/**
 * The sending surface's reads (resolving a chat, the dialogs sweep, reconcile's history): each call bounded, a few
 * internal-error retries and short flood waits at most, so an outage never holds the outbox or the reconcile sweep.
 */
export const TELEGRAM_READ_CALL = { timeout: 15_000, maxRetryCount: 2, floodSleepThreshold: 5_000 } as const;
/** How long resolving a chat (with its one dialogs sweep) may take before the send fails as not sent. */
export const TELEGRAM_RESOLVE_TIMEOUT_MS = 30_000;

/** RPC error codes that are a refusal: the request was not carried out (400, 401, 403, 404, 406, 420 flood wait). */
const REFUSED = new Set([400, 401, 403, 404, 406, 420]);

/**
 * Errors whose code says refusal but whose request may have been carried out (D-272): mtcute answers a call whose
 * `timeout` ran out with a synthetic 400 TIMEOUT (session-connection _cancelRpc), even when the request already went
 * out; a duplicate random_id means an earlier call with this key is (or was) being carried out.
 */
const MAYBE_SENT = new Set(['TIMEOUT', 'RANDOM_ID_DUPLICATE']);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  })]).finally(() => clearTimeout(timer));
}

/** A sendMessage failure: provably not sent (a refusal) or maybe sent (everything else). */
function sendFailure(err: unknown): TelegramSendError {
  if (tl.RpcError.is(err)) {
    if (MAYBE_SENT.has(err.text)) return new TelegramSendError(err.text, false, { cause: err });
    return new TelegramSendError(err.text, REFUSED.has(err.code), { cause: err });
  }
  return new TelegramSendError(err instanceof Error ? err.name : 'error', false, { cause: err });
}

const NEW_MESSAGE = new Set(['updateNewMessage', 'updateNewChannelMessage']);

/**
 * The message a sendMessage answer carries: `updateShortSentMessage` (private chats and basic groups), or an
 * `updates` container whose `updateMessageID` maps our random_id to the new id. Null when it holds no such message.
 */
function sentOf(res: tl.TypeUpdates, randomId: Long): TgSent | null {
  if (res._ === 'updateShortSentMessage') return { id: res.id, date: res.date };
  if (res._ !== 'updates' && res._ !== 'updatesCombined') return null;
  const mapped = res.updates.find((u) => u._ === 'updateMessageID' && u.randomId.eq(randomId)) as tl.RawUpdateMessageID | undefined;
  const news = res.updates.flatMap((u) => (NEW_MESSAGE.has(u._) ? [(u as { message: tl.TypeMessage }).message] : []))
    .filter((m): m is tl.RawMessage => m._ === 'message' && m.out === true);
  const msg = mapped ? news.find((m) => m.id === mapped.id) : news.length === 1 ? news[0] : undefined;
  if (msg) return { id: msg.id, date: msg.date };
  return mapped ? { id: mapped.id, date: res.date } : null;
}

/** The forum topic a stored message is in, as normalize reads it (its thread key `…:t<top>`). */
function topicOf(m: tl.RawMessage): number | null {
  const r = m.replyTo;
  if (r?._ !== 'messageReplyHeader' || r.forumTopic !== true) return null;
  return r.replyToTopId ?? r.replyToMsgId ?? null;
}

/**
 * The owner account's sending surface over the shared client. A chat's input peer comes from the client's map of full
 * input peers first (the connector's results fill it): after a history sweep, mtcute's own storage can hold a person
 * in the `min` form a group's member list carries, and resolvePeer would then hand the send a min access hash, which
 * Telegram refuses (PEER_ID_INVALID, D-430). Else mtcute's storage; a chat this process has not seen yet (mtcute keeps
 * its peers in memory, D-269) is looked up once with a dialogs sweep, which fills the map, before giving up.
 */
export function mtcuteTelegramSend(client: TelegramClient): TelegramSendApi {
  const inputs = inputPeers(client);
  let swept: Promise<void> | null = null;
  const lookup = async (peer: string): Promise<tl.TypeInputPeer> => {
    const known = inputs.get(peer);
    if (known) return known;
    try {
      return await client.resolvePeer(Number(peer));
    } catch {
      swept ??= mtcuteTelegramApi(client, { call: TELEGRAM_READ_CALL }).dialogs().then(() => undefined, () => {
        swept = null; // a failed sweep is tried again next time
      });
      await swept;
      return inputs.get(peer) ?? client.resolvePeer(Number(peer));
    }
  };
  // Bounded as a whole: resolvePeer's own lookups run on mtcute's defaults (unbounded internal-error retries).
  const resolve = (peer: string): Promise<tl.TypeInputPeer> => withTimeout(lookup(peer), TELEGRAM_RESOLVE_TIMEOUT_MS);

  return {
    async sendText(peer: string, text: string, opts: TgSendOptions): Promise<TgSent> {
      let input: tl.TypeInputPeer;
      try {
        input = await resolve(peer);
      } catch (err) {
        throw new TelegramSendError('peer_not_found', true, { cause: err });
      }
      if (await opts.beforeSend?.()) throw new TelegramSendError('halted', true);
      const randomId = Long.fromString(opts.randomId.toString());
      const replyTo: tl.TypeInputReplyTo | undefined = opts.replyTo === null && opts.topicId === null ? undefined
        : { _: 'inputReplyToMessage', replyToMsgId: opts.replyTo ?? opts.topicId ?? 0, ...(opts.topicId === null ? {} : { topMsgId: opts.topicId }) };
      let res: tl.TypeUpdates;
      try {
        // One attempt: no flood-wait sleep and no internal-error retry (either could post after a halt or outlive the
        // stuck sweep); mtcute resending the same request after a reconnect reuses this random_id, which Telegram dedups.
        // The timeout ends as RpcError(400, 'TIMEOUT'), which may have posted (MAYBE_SENT).
        res = await client.call({ _: 'messages.sendMessage', peer: input, message: text, randomId, ...(replyTo ? { replyTo } : {}) },
          { maxRetryCount: 0, floodSleepThreshold: 0, timeout: TELEGRAM_SEND_TIMEOUT_MS });
      } catch (err) {
        throw sendFailure(err);
      }
      const sent = sentOf(res, randomId);
      if (sent === null) throw new TelegramSendError('no_message_in_answer', false); // it went out, its id is unknown
      // The updates manager gets the answer (pts stays in step; the connector stores the message live as the owner's).
      if (res._ !== 'updateShortSentMessage') {
        try {
          client.handleClientUpdate(res);
        } catch {
          // the send is done; a gap here is caught by mtcute's next difference
        }
      }
      return sent;
    },

    async ownMessagesSince(peer: string, sinceUnix: number, maxPages: number) {
      const input = await resolve(peer);
      const messages: TgOwnMessage[] = [];
      let offsetId = 0;
      for (let page = 0; page < maxPages; page++) {
        const r = await client.call({ _: 'messages.getHistory', peer: input, offsetId, offsetDate: 0, addOffset: 0, limit: 100, maxId: 0,
          minId: 0, hash: Long.ZERO }, TELEGRAM_READ_CALL);
        if (r._ === 'messages.messagesNotModified') return { messages, complete: true };
        let past = false;
        for (const m of r.messages) {
          if (m._ === 'messageEmpty') continue;
          if (m.date < sinceUnix) past = true;
          else if (m._ === 'message' && m.out === true) messages.push({ id: m.id, date: m.date, text: m.message, topicId: topicOf(m) });
        }
        if (past || r.messages.length < 100) return { messages, complete: true };
        offsetId = Math.min(...r.messages.map((m) => m.id));
      }
      return { messages, complete: false };
    },
  };
}
