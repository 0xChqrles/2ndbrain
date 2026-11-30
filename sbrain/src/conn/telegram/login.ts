// `sbrain telegram login` (D-127): the one-time interactive login of the owner's Telegram account. A separate process
// in `login` mode: the read allowlist plus auth.sendCode, auth.signIn, account.getPassword and auth.checkPassword
// (guard.ts). It writes the session file (session.ts) and prints the user id for the `sources` row, never the session.

import { createTelegramClient } from './mtproto.js';
import { writeSessionFile } from './session.js';

export interface LoginIo {
  /** Asks the owner; `hidden` input is not echoed (the 2FA password). */
  ask(question: string, hidden: boolean): Promise<string>;
  say(line: string): void;
}

export async function telegramLogin(opts: { apiId: number; apiHash: string; sessionFile: string; io: LoginIo }): Promise<string> {
  let tries = 0;
  const client = createTelegramClient('login', { apiId: opts.apiId, apiHash: opts.apiHash, session: '' });
  try {
    await client.start({
      phoneNumber: () => opts.io.ask('Phone number (international format, e.g. +33…): ', false),
      phoneCode: () => opts.io.ask('Login code (sent by Telegram): ', false),
      password: () => opts.io.ask('Two-step verification password: ', true),
      onError: async (err) => {
        const code = (err as { errorMessage?: unknown }).errorMessage;
        const why = typeof code === 'string' ? code : err.name;
        // A typo in the phone, code or password asks again; anything else stops.
        const retry = /^(PHONE_NUMBER_INVALID|PHONE_CODE_INVALID|PASSWORD_HASH_INVALID)$/.test(why) && ++tries < 5;
        opts.io.say(retry ? `${why}: try again` : `login failed: ${why}`);
        return !retry; // true stops the login
      },
    });
    const me = await client.getMe();
    const userId = String(me.id);
    const session = String(client.session.save());
    await writeSessionFile(opts.sessionFile, { v: 1, api_id: opts.apiId, api_hash: opts.apiHash, session, user_id: userId });
    return userId;
  } finally {
    await client.destroy();
  }
}
