// `sbrain cockpit`: the Telegram cockpit (issue #11, D-121); `sbrain cockpit web`, the web cockpit alone (issue #103,
// src/cockpit/web/cli.ts). No LLM. Until `sbrain serve` composes the modules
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

/**
 * The owner's ids and the forum. A forum setting that is not a chat id never stops the cockpit (its /halt): forumChatId
 * is then null and `forumError` says why, for the cockpit to tell the owner in the private chat (D-280).
 */
export function ownerIdsFromEnv(env: NodeJS.ProcessEnv = process.env)
  : { ownerId: number; ownerChatId: number; forumChatId: number | null; forumError: string | null } {
  const id = Number(env['SBRAIN_TELEGRAM_OWNER_ID'] ?? env['TELEGRAM_OWNER_ID']);
  const chat = Number(env['SBRAIN_TELEGRAM_OWNER_CHAT_ID'] || env['TELEGRAM_OWNER_CHAT_ID'] || id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('SBRAIN_TELEGRAM_OWNER_ID is not set');
  if (chat !== id) throw new Error('the owner chat must be the private chat with the owner (chat id = owner id)');
  const forum = readForumChatId(env);
  if (forum.error !== null) log.error('forum setting unusable: the cockpit runs on the private chat', { reason: forum.error });
  return { ownerId: id, ownerChatId: chat, forumChatId: forum.id, forumError: forum.error };
}

function readForumChatId(env: NodeJS.ProcessEnv): { id: number | null; error: string | null } {
  const raw = (env['SBRAIN_TELEGRAM_FORUM_CHAT_ID'] ?? '').trim();
  if (raw === '') return { id: null, error: null };
  const n = Number(raw);
  return Number.isSafeInteger(n) ? { id: n, error: null } : { id: null, error: 'SBRAIN_TELEGRAM_FORUM_CHAT_ID is not a chat id' };
}

/**
 * SBRAIN_TELEGRAM_FORUM_CHAT_ID: the cockpit's forum supergroup (D-279), or null when unset. Strict, for `sbrain topics`:
 * a value that is not a chat id throws.
 */
export function forumChatIdFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  const r = readForumChatId(env);
  if (r.error !== null) throw new Error(r.error);
  return r.id;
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
  // `sbrain cockpit web`: the web cockpit alone, without serve's workers (issue #103). Role `sbrain_cockpit`: roles are
  // the pool's application_name (core/db.ts); the migrations grant nothing per role, so it reads and writes what serve's
  // web cockpit does (knowledge_feedback, claims through the gate's correctClaim).
  if (argv[0] === 'web' && argv.length === 1) {
    const { startCockpitWeb } = await import('./web/cli.js');
    const cfg = loadInstanceConfig();
    const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_cockpit', max: 5 });
    let web: Awaited<ReturnType<typeof startCockpitWeb>>;
    try {
      web = await startCockpitWeb({ sql, cfg, log });
    } catch (err) {
      log.error('web cockpit failed to start', { error: err instanceof Error ? err.message.slice(0, 200) : 'unknown' });
      await sql.end({ timeout: 2 });
      return 1;
    }
    log.info('web cockpit listening (no workers)', { url: web.url, push: web.push !== null, knowledge: cfg.knowledgeDir });
    await new Promise<void>((resolve) => {
      process.once('SIGTERM', () => resolve());
      process.once('SIGINT', () => resolve());
    });
    await web.stop();
    await sql.end({ timeout: 2 });
    return 0;
  }
  // `sbrain cockpit expose [--off | --check]`: the web cockpit on the tailnet (D-413). No database: tailscale and the
  // environment file only.
  if (argv[0] === 'expose') {
    const { runExpose, tailnetDepsFromEnv } = await import('./web/tailnet.js');
    return runExpose(argv.slice(1), tailnetDepsFromEnv(process.env, { out: (l) => process.stdout.write(`${l}\n`),
      err: (l) => process.stderr.write(`${l}\n`) }));
  }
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
  const { ownerId, ownerChatId, forumChatId, forumError } = ownerIdsFromEnv();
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
    forumError,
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
