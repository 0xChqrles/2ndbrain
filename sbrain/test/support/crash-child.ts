// `sbrain serve` as the crash harness's child process (test/crash.test.ts): startServe, the same composition as
// `sbrain serve`, with the CI engines (the crash flow's step engine, the fixture Lead) and the harness's mock Telegram
// Bot API over HTTP. Crash points arm from SBRAIN_CRASH_AT as in any sbrain process (src/core/crash.ts).
//
//   CRASH_CHILD_DB_URL     the test's fresh database
//   CRASH_CHILD_DATA_DIR   data dir (the repo mirror is built under <dir>/mirrors; the cockpit cursor lives here)
//   CRASH_CHILD_TG_URL     the mock Telegram Bot API base URL
//   CRASH_CHILD_LOCK_WAIT_MS  optional: how long to wait for the single-instance lock
//   CRASH_CHILD_HOLD_WRITER   optional (`1`, the follow-up flow): the Writer waits until the follow-up message is stored
//
// Prints `ready` on stdout once serving; SIGTERM stops it cleanly (exit 0).

import { join } from 'node:path';
import { telegramBotApi } from '../../src/cockpit/telegram.js';
import { createPool } from '../../src/core/db.js';
import { createLogger } from '../../src/core/log.js';
import { startServe } from '../../src/serve.js';
import { crashStepEngine, LEAD_REPLY, OWNER } from './crash-flow.js';
import { MOCK_TOKEN } from './telegram-bot-mock.js';

const env = process.env;
const need = (k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};
const dataDir = need('CRASH_CHILD_DATA_DIR');
const log = createLogger('serve');
const sql = createPool({ url: need('CRASH_CHILD_DB_URL'), role: 'sbrain_serve', max: 10 });
const served = await startServe({
  sql, env: 'dev', log, haltSentinel: join(dataDir, 'halt', 'HALT'), dataDir, mirrorsDir: join(dataDir, 'mirrors'),
  stepEngine: crashStepEngine(env['CRASH_CHILD_HOLD_WRITER'] === '1' ? { holdWriter: async () => {
    for (;;) {
      const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM events`;
      if ((r?.n ?? 0) >= 2) return;
      await new Promise((res) => setTimeout(res, 25));
    }
  } } : {}), leadEngine: { kind: 'fixture', reply: LEAD_REPLY },
  proxy: { host: '127.0.0.1', port: 0, googleApiKey: null }, mcp: { host: '127.0.0.1', port: 0 },
  telegram: { api: telegramBotApi({ token: MOCK_TOKEN, baseUrl: need('CRASH_CHILD_TG_URL') }), ownerId: OWNER, ownerChatId: OWNER },
  orch: { pollMs: 25, outboxMs: 100, sweepMs: 3_600_000 },
  ...(env['CRASH_CHILD_LOCK_WAIT_MS'] ? { lockWaitMs: Number(env['CRASH_CHILD_LOCK_WAIT_MS']) } : {}),
});
process.stdout.write('ready\n');
await new Promise<void>((resolve) => process.once('SIGTERM', () => resolve()));
await served.stop();
await sql.end({ timeout: 5 });
process.exit(0);
