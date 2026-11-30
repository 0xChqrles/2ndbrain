// `sbrain llmproxy`: the metering proxy for Claude Code sessions (issue #7; D-104, D-113, spike S02) and for the
// Writer's Gemini calls (D-118). No AI SDK.
// Until `sbrain serve` hosts every module in one process (D-113), it also runs standalone:
//   SBRAIN_DATABASE_URL=postgres://… sbrain llmproxy [--port 8790]   (bind address: SBRAIN_LLMPROXY_HOST, default 127.0.0.1)
// The Gemini key comes from the credential `gemini-api-key` (systemd credentials; SBRAIN_CRED_GEMINI_API_KEY in
// dev), or GEMINI_API_KEY in dev. Without one, the Google route is off (404).

import { loadInstanceConfig, readCredential } from '../core/config.js';
import { createPool } from '../core/db.js';
import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';
import { haltSentinelPath } from '../halt/sentinel.js';
import { createMeteringProxy } from './proxy.js';
import { pgMeterStore } from './store.js';

const log = createLogger('llmproxy');

/** The Gemini API key, or null when none is configured. */
export async function geminiKey(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const cfg = loadInstanceConfig(env);
  try {
    return await readCredential('gemini-api-key', cfg, env);
  } catch {
    const dev = env['GEMINI_API_KEY'];
    return cfg.env === 'dev' && dev ? dev : null;
  }
}

export const main: EntryMain = async (argv) => {
  const url = process.env['SBRAIN_DATABASE_URL'];
  if (!url) {
    log.error('SBRAIN_DATABASE_URL is not set');
    return 2;
  }
  const portArg = argv.indexOf('--port');
  const port = Number(portArg >= 0 ? argv[portArg + 1] : (process.env['SBRAIN_LLMPROXY_PORT'] ?? 8790));
  const host = process.env['SBRAIN_LLMPROXY_HOST'] ?? '127.0.0.1';
  const sql = createPool({ url, role: 'sbrain_llm' });
  const haltSentinel = haltSentinelPath(); // the path `sbrain halt` and `/halt` write
  const store = pgMeterStore(sql, { haltSentinel });
  const apiKey = await geminiKey();
  const server = createMeteringProxy({ store, log, haltSentinel, ...(apiKey ? { google: { apiKey } } : {}) });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  log.info('listening', { port, google: apiKey !== null });
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      server.close(() => resolve());
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
  await sql.end();
  return 0;
};
