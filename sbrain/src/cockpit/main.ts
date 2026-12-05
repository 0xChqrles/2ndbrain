// `sbrain cockpit`: the Telegram cockpit (issue #11, D-121). No LLM. Until `sbrain serve` composes the modules
// (D-113), it also runs standalone for development:
//   SBRAIN_DATABASE_URL=postgres://… SBRAIN_TELEGRAM_OWNER_ID=… sbrain cockpit
// Bot token: credential `telegram-bot-token` (systemd credentials; in dev SBRAIN_CRED_TELEGRAM_BOT_TOKEN or
// TELEGRAM_BOT_TOKEN). Owner: SBRAIN_TELEGRAM_OWNER_ID (or TELEGRAM_OWNER_ID); the chat id defaults to the owner
// id, which is what a private chat's id is. The forum (optional, D-279): SBRAIN_TELEGRAM_FORUM_CHAT_ID, the supergroup
// whose topics `sbrain topics setup` made. Cursor: <data dir>/cockpit/telegram.offset.

import { join } from 'node:path';
import { loadInstanceConfig, readCredential } from '../core/config.js';
import { createPool } from '../core/db.js';
import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';
import { gateRegistry } from '../gate/actions.js';
import { haltSentinelPath } from '../halt/sentinel.js';
import { startHaltWatcher } from '../halt/watch.js';
import { renderBriefNotification } from './brief.js';
import { startCockpit } from './cockpit.js';
import { telegramBotApi } from './telegram.js';

const log = createLogger('cockpit');

export function ownerIdsFromEnv(env: NodeJS.ProcessEnv = process.env): { ownerId: number; ownerChatId: number; forumChatId: number | null } {
  const id = Number(env['SBRAIN_TELEGRAM_OWNER_ID'] ?? env['TELEGRAM_OWNER_ID']);
  const chat = Number(env['SBRAIN_TELEGRAM_OWNER_CHAT_ID'] || env['TELEGRAM_OWNER_CHAT_ID'] || id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('SBRAIN_TELEGRAM_OWNER_ID is not set');
  if (chat !== id) throw new Error('the owner chat must be the private chat with the owner (chat id = owner id)');
  return { ownerId: id, ownerChatId: chat, forumChatId: forumChatIdFromEnv(env) };
}

/** SBRAIN_TELEGRAM_FORUM_CHAT_ID: the cockpit's forum supergroup (D-279), or null when unset. */
export function forumChatIdFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = (env['SBRAIN_TELEGRAM_FORUM_CHAT_ID'] ?? '').trim();
  if (raw === '') return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error('SBRAIN_TELEGRAM_FORUM_CHAT_ID is not a chat id');
  return n;
}

export async function botTokenFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const cfg = loadInstanceConfig(env);
  try {
    return await readCredential('telegram-bot-token', cfg, env);
  } catch (err) {
    const dev = env['TELEGRAM_BOT_TOKEN'];
    if (cfg.env === 'dev' && dev) return dev;
    throw err;
  }
}

export const main: EntryMain = async (argv) => {
  // `sbrain cockpit pair | devices | revoke <id>`: the web cockpit's devices (M3 #44, D-201).
  if (argv.length > 0) {
    const { isWebCliCommand, runWebCli, WEB_CLI_USAGE } = await import('./web/cli.js');
    if (!isWebCliCommand(argv)) {
      process.stderr.write(`${WEB_CLI_USAGE}\n`);
      return 64;
    }
    const wcfg = loadInstanceConfig();
    const db = createPool({ url: await readCredential('db-url', wcfg), role: 'sbrain_deploy', max: 1 });
    try {
      // Codes are checked against serve's clock, which in dev includes the `sbrain sim clock` offset: stamp them on it.
      let offset = 0;
      if (wcfg.env === 'dev') {
        const [row] = await db<{ offset_ms: string }[]>`SELECT offset_ms::text FROM sim_clock WHERE id`;
        offset = Number(row?.offset_ms ?? 0);
      }
      return await runWebCli(argv, db, { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) },
        process.env, () => new Date(Date.now() + offset));
    } finally {
      await db.end({ timeout: 2 });
    }
  }
  const url = process.env['SBRAIN_DATABASE_URL'];
  if (!url) {
    log.error('SBRAIN_DATABASE_URL is not set');
    return 2;
  }
  const cfg = loadInstanceConfig();
  const { ownerId, ownerChatId, forumChatId } = ownerIdsFromEnv();
  const api = telegramBotApi({ token: await botTokenFromEnv() });
  const sentinel = haltSentinelPath();
  const sql = createPool({ url, role: 'sbrain_cockpit' });
  const watcher = startHaltWatcher({ sentinel, log });
  const cockpit = startCockpit({
    sql,
    api,
    ownerId,
    ownerChatId,
    forumChatId,
    gate: { registry: gateRegistry(), timeZone: process.env['SBRAIN_TIME_ZONE'] ?? 'Europe/Paris', haltSentinel: sentinel },
    cursorFile: join(cfg.dataDir, 'cockpit', 'telegram.offset'),
    renderers: { brief: renderBriefNotification },
    haltSentinel: sentinel,
    log,
  });
  try {
    await cockpit.ready;
  } catch {
    await cockpit.stop();
    watcher.stop();
    await sql.end();
    return 1;
  }
  await new Promise<void>((resolve) => {
    process.once('SIGTERM', () => resolve());
    process.once('SIGINT', () => resolve());
  });
  await cockpit.stop();
  watcher.stop();
  await sql.end();
  return 0;
};
