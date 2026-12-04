// The only module that imports gramjs (npm `telegram`; D-127, issue #54).
//
// Read-only by construction: on import, before any client can exist, it wraps gramjs's two lowest send layers with
// the allowlist in guard.ts. `MessagePacker.append` is where every encrypted request is queued (each
// `client.invoke`, each `sender.send`, gramjs's own pings, acks and re-sends, on every sender including the ones
// gramjs opens to other data centres); `MTProtoPlainSender.send` carries the auth-key exchange. Until a process
// sets its mode (once: `read` for the connector, `login` for `sbrain telegram login`), both refuse everything.

import { Api, TelegramClient, utils } from 'telegram';
import { Raw } from 'telegram/events/index.js';
import { MessagePacker } from 'telegram/extensions/index.js';
import { Logger, LogLevel } from 'telegram/extensions/Logger.js';
import { returnBigInt } from 'telegram/Helpers.js';
import { MTProtoPlainSender, UpdateConnectionState } from 'telegram/network/index.js';
import { StringSession } from 'telegram/sessions/index.js';
import type { AttachmentRef } from '../attachments.js';
import type { TelegramApi, TgDialog, TgItem, TgState } from './api.js';
import { checkPlainRequest, checkRequest, type TelegramMode } from './guard.js';
import { chatOf, mediaInfo, Peer, peerKey, telegramPermalink, tlToJson, type Json, type TgChat } from './shape.js';

let mode: TelegramMode | null = null;

{
  const append = MessagePacker.prototype.append;
  MessagePacker.prototype.append = function guardedAppend(this: MessagePacker, ...args: Parameters<typeof append>) {
    const state = args[0] as { request?: unknown } | undefined;
    if (state) checkRequest(mode, state.request); // `append(undefined)` is the packer's own wake-up marker
    return append.apply(this, args);
  };
  const send = MTProtoPlainSender.prototype.send;
  MTProtoPlainSender.prototype.send = function guardedPlainSend(this: MTProtoPlainSender, ...args: Parameters<typeof send>) {
    checkPlainRequest(mode, args[0]);
    return send.apply(this, args);
  };
}

/** Sets this process's mode, once. A process is either the connector or the login command, never both. */
export function setTelegramMode(m: TelegramMode): void {
  if (mode !== null && mode !== m) throw new Error(`telegram mode is already ${mode}`);
  mode = m;
}

export interface TelegramCredentials {
  apiId: number;
  apiHash: string;
  session: string; // gramjs StringSession; '' before login
}

export function createTelegramClient(m: TelegramMode, creds: TelegramCredentials): TelegramClient {
  setTelegramMode(m);
  return new TelegramClient(new StringSession(creds.session), creds.apiId, creds.apiHash, {
    connectionRetries: 5,
    autoReconnect: true,
    deviceModel: 'sbrain (read-only)', // what the owner sees under Settings → Devices
    appVersion: '0.0.0',
    baseLogger: new Logger(LogLevel.ERROR),
  });
}

type Entities = Map<string, { chat: TgChat; entity: unknown }>;

function entitiesOf(...lists: unknown[][]): Entities {
  const map: Entities = new Map();
  for (const e of lists.flat()) {
    const chat = chatOf(e);
    if (chat) map.set(chat.peer, { chat, entity: e });
  }
  return map;
}

/** The TelegramApi the connector uses, over a connected gramjs client in `read` mode. */
export function gramjsTelegramApi(client: TelegramClient): TelegramApi {
  // Chats seen in dialogs or updates: their kind for scope, and their input peer (with access hash) for history.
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

  const toItem = (msg: unknown, ents: Entities): TgItem | null => {
    if (!(msg instanceof Api.Message) && !(msg instanceof Api.MessageService)) return null;
    const json = tlToJson(msg) as { [k: string]: Json };
    const peer = Peer.safeParse(json['peerId']);
    if (!peer.success) return null;
    const media = mediaInfo(json);
    const attachments: AttachmentRef[] = media === null ? [] : [{
      fileKey: media.fileKey, name: media.name, mime: media.mime, size: media.size,
      link: telegramPermalink(peer.data, msg.id),
      fetch: async () => {
        const bytes = await client.downloadMedia(msg as Api.Message, {}); // upload.getFile, through the guard
        if (!(bytes instanceof Uint8Array)) throw new Error('telegram download returned no bytes');
        return bytes;
      },
    }];
    // The sender (fromId; in a private chat Telegram omits it and the peer is the sender of an incoming message): a
    // bot's User entity carries `bot` (D-265), so orch can drop it as noise like any bot.
    const from = Peer.safeParse(json['fromId']);
    const sender = from.success ? from.data : json['out'] !== true ? peer.data : null;
    const senderEntity = sender?._ === 'PeerUser' ? (ents.get(sender.userId) ?? known.get(sender.userId))?.entity : undefined;
    const senderBot = (senderEntity as { bot?: unknown } | undefined)?.bot === true;
    return { chat: chatFor(peer.data, ents), message: json, attachments, ...(senderBot ? { senderBot: true as const } : {}) };
  };

  const toItems = (msgs: unknown[], ents: Entities): TgItem[] =>
    msgs.flatMap((m) => {
      const it = toItem(m, ents);
      return it ? [it] : [];
    });

  const fromUpdate = (u: unknown): unknown => {
    if (u instanceof Api.UpdateNewMessage || u instanceof Api.UpdateEditMessage
      || u instanceof Api.UpdateNewChannelMessage || u instanceof Api.UpdateEditChannelMessage) return u.message;
    return null;
  };

  return {
    async me() {
      const me = await client.getMe();
      return String(me.id);
    },

    async getState() {
      const s = await client.invoke(new Api.updates.GetState());
      return { pts: s.pts, qts: s.qts, date: s.date };
    },

    async getDifference(st: TgState) {
      const r = await client.invoke(new Api.updates.GetDifference({ pts: st.pts, qts: st.qts, date: st.date }));
      if (r instanceof Api.updates.DifferenceEmpty) return { items: [], state: { ...st, date: r.date }, final: true };
      if (r instanceof Api.updates.DifferenceTooLong) return { items: [], state: { ...st, pts: r.pts }, final: true };
      const ents = remember(entitiesOf(r.users, r.chats));
      const msgs = [...r.newMessages, ...r.otherUpdates.map(fromUpdate).filter((m) => m !== null)];
      const s = r instanceof Api.updates.DifferenceSlice ? r.intermediateState : r.state;
      return { items: toItems(msgs, ents), state: { pts: s.pts, qts: s.qts, date: s.date }, final: r instanceof Api.updates.Difference };
    },

    async dialogs() {
      const out = new Map<string, TgDialog>();
      let offsetDate = 0, offsetId = 0;
      let offsetPeer: Api.TypeInputPeer = new Api.InputPeerEmpty();
      for (let page = 0; page < 50; page++) {
        const r = await client.invoke(new Api.messages.GetDialogs({ offsetDate, offsetId, offsetPeer, limit: 100, hash: returnBigInt(0) }));
        if (r instanceof Api.messages.DialogsNotModified) break;
        const ents = remember(entitiesOf(r.users, r.chats));
        let last: { peer: Api.TypePeer; top: number } | null = null;
        for (const d of r.dialogs) {
          if (!(d instanceof Api.Dialog)) continue;
          const p = Peer.safeParse(tlToJson(d.peer));
          if (!p.success) continue;
          out.set(peerKey(p.data), { chat: chatFor(p.data, ents), topMessage: d.topMessage });
          last = { peer: d.peer, top: d.topMessage };
        }
        if (r instanceof Api.messages.Dialogs || r.dialogs.length < 100 || last === null) break;
        const lastPeer = last.peer;
        const top = r.messages.find((m) => 'id' in m && m.id === last.top && 'peerId' in m
          && utils.getPeerId(m.peerId) === utils.getPeerId(lastPeer));
        const entity = known.get(peerKey(Peer.parse(tlToJson(lastPeer))))?.entity;
        if (!top || !('date' in top) || entity === undefined) break;
        offsetDate = top.date ?? 0;
        offsetId = top.id;
        offsetPeer = utils.getInputPeer(entity);
      }
      return [...out.values()];
    },

    async history(peer, { minId, offsetId, limit }) {
      const entity = known.get(peer)?.entity;
      if (entity === undefined) throw new Error('telegram history: unknown chat');
      const r = await client.invoke(new Api.messages.GetHistory({ peer: utils.getInputPeer(entity), offsetId, offsetDate: 0,
        addOffset: 0, limit, maxId: 0, minId, hash: returnBigInt(0) }));
      if (r instanceof Api.messages.MessagesNotModified) return [];
      return toItems(r.messages, remember(entitiesOf(r.users, r.chats)));
    },

    onLive(h) {
      // gramjs re-emits `connected` after every successful keep-alive ping (every ~9 s), not only after a reconnect:
      // only a transition from broken/disconnected back to connected is a reconnect worth a sweep. onLive runs on a
      // connected client, so it starts as up.
      let up = true;
      client.addEventHandler((u: unknown) => {
        if (u instanceof UpdateConnectionState) {
          if (u.state === UpdateConnectionState.connected) {
            if (!up) h.connected();
            up = true;
          } else up = false;
          return;
        }
        const msg = fromUpdate(u);
        if (msg !== null) {
          const map = (u as { _entities?: Map<string, unknown> })._entities;
          const items = toItems([msg], remember(entitiesOf(map ? [...map.values()] : [])));
          if (items.length > 0) h.items(items);
          return;
        }
        // Updates without the message (short forms) or a gap Telegram reports: the sweeps fetch what was missed.
        if (u instanceof Api.UpdateShortMessage || u instanceof Api.UpdateShortChatMessage || u instanceof Api.UpdatesTooLong
          || u instanceof Api.UpdateChannelTooLong) h.gap();
      }, new Raw({}));
    },

    async disconnect() {
      await client.destroy();
    },
  };
}
