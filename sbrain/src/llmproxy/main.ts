// `sbrain llmproxy`: the metering proxy for Claude Code sessions (issue #7; D-104, D-113, spike S02) and for the
// Writer's Gemini calls (D-118). No AI SDK.
// Until `sbrain serve` hosts every module in one process (D-113), it also runs standalone:
//   SBRAIN_DATABASE_URL=postgres://… sbrain llmproxy [--port 8790]   (bind address: SBRAIN_LLMPROXY_HOST, default 127.0.0.1)
// The Gemini key is the gemini-api lane's (core/lanes.ts: credential `gemini-api-key`; SBRAIN_CRED_GEMINI_API_KEY or
// GEMINI_API_KEY in dev). Without one, the Google route is off (404).

import { loadInstanceConfig } from '../core/config.js';
import { defaultPlanLane, laneFingerprints, loadLanes } from '../core/lanes.js';
import { createPool } from '../core/db.js';
import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';
import { haltSentinelPath } from '../halt/sentinel.js';
import { createMeteringProxy } from './proxy.js';
import { pgMeterStore } from './store.js';

const log = createLogger('llmproxy');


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
  // A Claude call is filed under its credential's lane, else its session's, else the default plan (plan A when none
  // loads; D-290).
  const lanes = await loadLanes(loadInstanceConfig(process.env), process.env);
  const claudeLane = defaultPlanLane(lanes);
  const store = pgMeterStore(sql, { haltSentinel });
  const apiKey = lanes.gemini?.key ?? null;
  const server = createMeteringProxy({ store, log, haltSentinel, ...(apiKey ? { google: { apiKey } } : {}),
    lanes: { fingerprints: laneFingerprints(lanes), ...(claudeLane ? { default: claudeLane } : {}) } });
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
