// One mtcute client per process and session file (D-269): the `telegram_user` connector and the gate's Telegram
// executor (gate/executors.ts, D-271) lease the same connected client, so `serve --connectors` holds a single connection set
// on the owner's auth key (two clients on one key risk AUTH_KEY_DUPLICATED) and one peer cache. The last release
// destroys the client.

import type { TelegramClient } from '@mtcute/node';
import type { TelegramApi } from './api.js';
import { connectTelegram, createTelegramClient, mtcuteTelegramApi, sessionOf } from './mtproto.js';
import { readSessionFile } from './session.js';

export interface TelegramLease {
  /** The owner's user id, from `users.getUsers(self)` on this session. */
  ownerId: string;
  client: TelegramClient;
  /** A TelegramApi over the shared client; its `disconnect` releases this lease. */
  api: TelegramApi;
  /** Gives the lease back (idempotent); the last one destroys the client. */
  release(): Promise<void>;
}

export interface TelegramAccountDeps {
  read: typeof readSessionFile;
  create: typeof createTelegramClient;
  connect: typeof connectTelegram;
}

const defaults: TelegramAccountDeps = { read: readSessionFile, create: createTelegramClient, connect: connectTelegram };

interface Entry {
  refs: number;
  ready: Promise<{ client: TelegramClient; ownerId: string }>;
}

const open = new Map<string, Entry>();

/**
 * Leases the process's client for `sessionFile`, connecting it on first use. Throws (and keeps nothing open) when the
 * file is missing or invalid or Telegram refuses the session; the next call tries again.
 */
export async function leaseTelegramAccount(sessionFile: string, deps: TelegramAccountDeps = defaults): Promise<TelegramLease> {
  let entry = open.get(sessionFile);
  if (!entry) {
    const ready = (async () => {
      const file = await deps.read(sessionFile);
      const client = deps.create({ apiId: file.api_id, apiHash: file.api_hash });
      try {
        return { client, ownerId: await deps.connect(client, sessionOf(file)) };
      } catch (err) {
        await client.destroy().catch(() => undefined);
        throw err;
      }
    })();
    entry = { refs: 0, ready };
    open.set(sessionFile, entry);
    ready.catch(() => {
      if (open.get(sessionFile) === entry) open.delete(sessionFile);
    });
  }
  const e = entry;
  e.refs++;
  let acct: { client: TelegramClient; ownerId: string };
  try {
    acct = await e.ready;
  } catch (err) {
    e.refs--;
    throw err;
  }
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    if (--e.refs > 0) return;
    if (open.get(sessionFile) === e) open.delete(sessionFile);
    await acct.client.destroy();
  };
  return { ownerId: acct.ownerId, client: acct.client, api: mtcuteTelegramApi(acct.client, { release }), release };
}
