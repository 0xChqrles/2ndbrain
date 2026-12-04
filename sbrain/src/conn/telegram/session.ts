// The Telegram session file (D-127, D-269): written by `sbrain telegram login`, read by the `telegram_user` connector.
// v1 holds a GramJS StringSession (logins before the mtcute migration; converted in memory at each start, mtproto.ts
// `sessionOf`, and never rewritten), v2 an mtcute session string (logins since).
// Its path is `SBRAIN_TELEGRAM_SESSION_FILE` (default `/srv/sbrain/<instance>/secrets/telegram.session`, core/config.ts).
// The session string is full access to the owner's account; the file is created 0600 in a 0700 directory.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';

const fields = {
  api_id: z.number().int().positive(),
  api_hash: z.string().regex(/^[0-9a-f]{32}$/),
  session: z.string().min(1),
  user_id: z.string().regex(/^\d+$/),
};

export const TelegramSessionFile = z.discriminatedUnion('v', [
  z.strictObject({ v: z.literal(1), ...fields }), // GramJS StringSession
  z.strictObject({ v: z.literal(2), ...fields }), // mtcute exportSession()
]);
export type TelegramSessionFile = z.infer<typeof TelegramSessionFile>;

export async function readSessionFile(path: string): Promise<TelegramSessionFile> {
  return TelegramSessionFile.parse(JSON.parse(await readFile(path, 'utf8')));
}

export async function writeSessionFile(path: string, data: TelegramSessionFile): Promise<void> {
  const body = `${JSON.stringify(TelegramSessionFile.parse(data))}\n`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.tmp-${randomBytes(8).toString('hex')}`);
  try {
    await writeFile(tmp, body, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** api_id/api_hash from the environment (my.telegram.org → API development tools). */
export function apiCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): { apiId: number; apiHash: string } {
  const id = Number(env['TELEGRAM_API_ID']);
  const hash = env['TELEGRAM_API_HASH'] ?? '';
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('TELEGRAM_API_ID is not set (my.telegram.org)');
  if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('TELEGRAM_API_HASH is not set (my.telegram.org)');
  return { apiId: id, apiHash: hash };
}
