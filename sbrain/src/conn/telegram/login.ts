// `sbrain telegram login` (D-127, D-269): the one-time interactive login of the owner's Telegram account, on mtcute.
// It writes the session file (session.ts, v2: mtcute's session string) and returns the user id for the `sources` row,
// never the session.

import type { TelegramClient } from '@mtcute/node';
import { createTelegramClient } from './mtproto.js';
import { writeSessionFile } from './session.js';

export interface LoginIo {
  /** Asks the owner; `hidden` input is not echoed (the 2FA password). */
  ask(question: string, hidden: boolean): Promise<string>;
  say(line: string): void;
}

/** The part of the mtcute client the login uses (tests pass a scripted one). */
export type LoginClient = Pick<TelegramClient, 'start' | 'exportSession' | 'destroy'>;

export async function telegramLogin(opts: { apiId: number; apiHash: string; sessionFile: string; io: LoginIo;
  client?: LoginClient }): Promise<string> {
  const { io } = opts;
  const client: LoginClient = opts.client ?? createTelegramClient({ apiId: opts.apiId, apiHash: opts.apiHash }, { updates: false });
  try {
    for (let tries = 1; ; tries++) {
      try {
        const me = await client.start({
          phone: () => io.ask('Phone number (international format, e.g. +33…): ', false),
          code: () => io.ask('Login code (sent by Telegram): ', false),
          password: () => io.ask('Two-step verification password: ', true),
          codeSentCallback: (sent) => io.say(`Telegram sent the login code (${sent.type}).`),
          // mtcute asks again itself after a wrong code or password.
          invalidCodeCallback: (kind) => io.say(`${kind === 'code' ? 'PHONE_CODE_INVALID' : 'PASSWORD_HASH_INVALID'}: try again`),
        });
        const userId = String(me.id);
        const session = await client.exportSession();
        await writeSessionFile(opts.sessionFile, { v: 2, api_id: opts.apiId, api_hash: opts.apiHash, session, user_id: userId });
        return userId;
      } catch (err) {
        // A typo in the phone number asks again; anything else stops.
        const code = rpcText(err);
        const retry = code === 'PHONE_NUMBER_INVALID' && tries < 5;
        io.say(retry ? `${code}: try again` : `login failed: ${code ?? (err instanceof Error ? err.name : 'error')}`);
        if (!retry) throw err;
      }
    }
  } finally {
    await client.destroy();
  }
}

/** Telegram's error code on an mtcute RpcError (`text`), else null. */
export function rpcText(err: unknown): string | null {
  const text = (err as { text?: unknown } | null)?.text;
  return typeof text === 'string' && /^[A-Z0-9_]+$/.test(text) ? text : null;
}
