// The only module that imports mtcute (npm `@mtcute/node`, `@mtcute/convert`; D-244, D-269). It builds the client
// on the owner's MTProto session and implements TelegramApi over it with raw TL calls, so what the connector stores
// stays the RawTelegram v1 payload (shape.ts maps mtcute's TL names to the gramjs-style ones v1 rows use).
//
// No guard and no modes (D-239 withdrew the read-only account, D-127/D-132): the client may call anything. Peers live
// in memory (MemoryStorage: better-sqlite3's native addon is never built under `ignoreScripts`); every call result
// caches the users and chats it carries, and the connector's dialogs sweep at start fills the cache.

import { convertFromGramjsSession } from '@mtcute/convert';
import { FileLocation, Long, MemoryStorage, Photo, TelegramClient, type ConnectionState, type RawUpdateInfo,
  type tl } from '@mtcute/node';
import type { AttachmentRef } from '../attachments.js';
import type { TelegramApi, TelegramLiveHandlers, TgDialog, TgItem, TgState } from './api.js';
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

type Entities = Map<string, { chat: TgChat; bot: boolean }>;

function entitiesOf(...lists: Iterable<unknown>[]): Entities {
  const map: Entities = new Map();
  for (const list of lists) {
    for (const e of list) {
      const chat = chatOf(e);
      if (chat) map.set(chat.peer, { chat, bot: (e as { bot?: unknown }).bot === true });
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
export function mtcuteTelegramApi(client: TelegramClient, opts: { release?: () => Promise<void> } = {}): TelegramApi {
  // Chats seen in dialogs or updates: their kind and title for scope, and whether a user is a bot (D-265).
  const known: Entities = new Map();
  const remember = (m: Entities): Entities => {
    for (const [k, v] of m) known.set(k, v);
    return m;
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
    // bot's User entity carries `bot` (D-265), so orch can drop it as noise like any bot.
    const from = Peer.safeParse(json['fromId']);
    const sender = from.success ? from.data : json['out'] !== true ? peer.data : null;
    const senderBot = sender?._ === 'PeerUser' && (ents.get(sender.userId) ?? known.get(sender.userId))?.bot === true;
    return { chat: chatFor(peer.data, ents), message: json, attachments, ...(senderBot ? { senderBot: true as const } : {}) };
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
      const msgs = [...r.newMessages, ...r.otherUpdates.map(messageOf).filter((m) => m !== null)];
      const s = r._ === 'updates.differenceSlice' ? r.intermediateState : r.state;
      return { items: toItems(msgs, ents), state: { pts: s.pts, qts: s.qts, date: s.date }, final: r._ === 'updates.difference' };
    },

    async dialogs() {
      const out = new Map<string, TgDialog>();
      let offsetDate = 0, offsetId = 0;
      let offsetPeer: tl.TypeInputPeer = { _: 'inputPeerEmpty' };
      for (let page = 0; page < 50; page++) {
        const r = await client.call({ _: 'messages.getDialogs', offsetDate, offsetId, offsetPeer, limit: 100, hash: Long.ZERO });
        if (r._ === 'messages.dialogsNotModified') break;
        const ents = remember(entitiesOf(r.users, r.chats));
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
        const lastKey = last.key;
        const top = r.messages.find((m) => m.id === last.top && m._ !== 'messageEmpty' && keyOf(m.peerId) === lastKey);
        if (!top || top._ === 'messageEmpty') break;
        try {
          offsetPeer = await client.resolvePeer(Number(lastKey)); // cached from this page's chats and users
        } catch {
          break;
        }
        offsetDate = top.date;
        offsetId = top.id;
      }
      return [...out.values()];
    },

    async history(peer, { minId, offsetId, limit }) {
      const input = await client.resolvePeer(Number(peer)); // MtPeerNotFoundError for a chat never seen
      const r = await client.call({ _: 'messages.getHistory', peer: input, offsetId, offsetDate: 0, addOffset: 0, limit, maxId: 0,
        minId, hash: Long.ZERO });
      if (r._ === 'messages.messagesNotModified') return [];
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
