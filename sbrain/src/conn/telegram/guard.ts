// The read-only guard for the owner's Telegram account (D-127, issue #54). Pure: no gramjs import, so the policy is
// testable on its own; src/conn/telegram/mtproto.ts installs it at gramjs's lowest send layer.
//
// Every request gramjs puts on the wire passes one of two choke points:
//   • encrypted messages (every `client.invoke`, every `sender.send`, gramjs's own pings and acks, re-sends after a
//     reconnect) are queued through `MessagePacker.append`;
//   • the unencrypted auth-key exchange goes through `MTProtoPlainSender.send`.
// Both call `checkRequest` / `checkPlainRequest` first, and anything not listed throws before it is serialized
// into a message. Names are gramjs class names (`messages.GetHistory` = MTProto `messages.getHistory`).

export type TelegramMode = 'read' | 'login';

/** MTProto service messages gramjs sends by itself (acks, keep-alive, the reply to a state request). */
export const SERVICE_MESSAGES = ['MsgsAck', 'MsgsStateInfo', 'PingDelayDisconnect'] as const;

/** Wrappers gramjs puts around the first request on each connection; allowed only around an allowed query. */
export const WRAPPERS = ['InvokeWithLayer', 'InitConnection'] as const;

/** What the connector may call. Each one only reads. */
export const READ_METHODS = [
  'help.GetConfig', // the query inside InitConnection on every connect; also DC lookup
  'updates.GetState', // the starting pts; gramjs's 30-minute keep-alive
  'updates.GetDifference', // the reconnect sweep
  'messages.GetDialogs', // the chats the owner is in
  'messages.GetHistory', // the per-chat sweep
  'users.GetUsers', // getMe; user entities
  'messages.GetChats', // basic-group entities
  'channels.GetChannels', // supergroup/channel entities
  'upload.GetFile', // attachment download (D-128)
  // Files often live on another data centre: gramjs copies this session's authorization there before
  // `upload.GetFile` (auth.exportAuthorization on the home DC, auth.importAuthorization on the file DC).
  // Neither sends, reads, marks or changes anything visible; they are the only auth.* methods outside login (D-132).
  'auth.ExportAuthorization',
  'auth.ImportAuthorization',
] as const;

/** Added only in `sbrain telegram login` (a separate process): phone, code, 2FA password. */
export const LOGIN_METHODS = ['auth.SendCode', 'auth.SignIn', 'account.GetPassword', 'auth.CheckPassword'] as const;

/** The unencrypted auth-key exchange (MTProtoPlainSender), needed before anything else on a new connection. */
export const KEY_EXCHANGE = ['ReqPqMulti', 'ReqDHParams', 'SetClientDHParams'] as const;

const READ = new Set<string>([...SERVICE_MESSAGES, ...READ_METHODS]);
const LOGIN = new Set<string>([...READ, ...LOGIN_METHODS]);
const WRAP = new Set<string>(WRAPPERS);
const PLAIN = new Set<string>(KEY_EXCHANGE);

export class TelegramMethodBlocked extends Error {
  override name = 'TelegramMethodBlocked';
  readonly method: string;
  constructor(method: string, mode: TelegramMode | null) {
    super(`telegram ${mode ?? 'unset'} mode: ${method} is not allowed`);
    this.method = method;
  }
}

interface RequestLike {
  className?: unknown;
  query?: unknown;
}

const NONE = new Set<string>();

/**
 * Throws unless `req` (after unwrapping InvokeWithLayer/InitConnection) is allowed in `mode`. With no mode set yet,
 * nothing is allowed.
 */
export function checkRequest(mode: TelegramMode | null, req: unknown): void {
  const allowed = mode === 'login' ? LOGIN : mode === 'read' ? READ : NONE;
  let cur: unknown = req;
  for (let depth = 0; depth < 4; depth++) {
    const name = nameOf(cur);
    if (WRAP.has(name)) {
      cur = (cur as RequestLike).query;
      continue;
    }
    if (allowed.has(name)) return;
    throw new TelegramMethodBlocked(name, mode);
  }
  throw new TelegramMethodBlocked('nested wrappers', mode);
}

export function checkPlainRequest(mode: TelegramMode | null, req: unknown): void {
  const name = nameOf(req);
  if (mode === null || !PLAIN.has(name)) throw new TelegramMethodBlocked(name, mode);
}

function nameOf(req: unknown): string {
  const n = typeof req === 'object' && req !== null ? (req as RequestLike).className : undefined;
  return typeof n === 'string' ? n : '<unnamed>';
}
