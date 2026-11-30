// `sbrain llmproxy`: the metering proxy for Claude Code sessions (issue #7; D-104, D-113, spike S02). No AI SDK.
// Until `sbrain serve` hosts every module in one process (D-113), it also runs standalone:
//   SBRAIN_DATABASE_URL=postgres://… sbrain llmproxy [--port 8790]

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
  const sql = createPool({ url, role: 'sbrain_llm' });
  const haltSentinel = haltSentinelPath(); // the path `sbrain halt` and `/halt` write
  const store = pgMeterStore(sql, { haltSentinel });
  const server = createMeteringProxy({ store, log, haltSentinel });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  log.info('listening', { port });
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
