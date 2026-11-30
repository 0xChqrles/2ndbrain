// `sbrain conn <source>`: one connector per source (sbrain-conn@<source>.service, from P1). INSERT into raw_inbound and
// its own source_cursors only, with that source's read credentials only (ARCHITECTURE.md §3.2, §7.2).
// Implemented: `slack` (read-only, D-114, D-126). Credentials: db-url, slack-user-token (xoxp-), slack-app-token (xapp-).

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('conn');

export const main: EntryMain = async (argv) => {
  const source = argv[0];
  if (!source || !/^[a-z][a-z0-9-]*$/.test(source)) {
    log.error('usage: sbrain conn <source>');
    return 64; // EX_USAGE
  }
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_conn', max: 2 });
  try {
    const [row] = await sql<{ connector: string }[]>`SELECT connector FROM sources WHERE id = ${source}`;
    if (!row) {
      log.error('unknown source', { source });
      return 78; // EX_CONFIG
    }
    if (row.connector !== 'slack') {
      log.error('no connector implementation', { source, connector: row.connector });
      return 78;
    }
    const { fetchSlackWebApi } = await import('./slack/web.js');
    const { nodeWebSocketTransport } = await import('./slack/socket.js');
    const { runSlackConnector } = await import('./slack/connector.js');
    const web = fetchSlackWebApi({
      userToken: await readCredential('slack-user-token', cfg),
      appToken: await readCredential('slack-app-token', cfg),
    });
    const stop = new AbortController();
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => stop.abort());
    await runSlackConnector({ sql, sourceId: source, web, transport: nodeWebSocketTransport, log, signal: stop.signal });
    return 0;
  } finally {
    await sql.end();
  }
};
