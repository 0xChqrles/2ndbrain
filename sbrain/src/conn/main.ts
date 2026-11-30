// `sbrain conn <source>`: one connector per source (sbrain-conn@<source>.service, from P1). INSERT into raw_inbound and
// its own source_cursors only, with that source's read credentials only (ARCHITECTURE.md §3.2, §7.2).
// Implemented:
//   `slack` (read-only, D-114, D-126). Credentials: db-url, slack-user-token (xoxp-), slack-app-token (xapp-).
//   `telegram_user` (read-only MTProto, D-127). Credentials: db-url and the session file `sbrain telegram login`
//     writes (SBRAIN_TELEGRAM_SESSION_FILE).
// Attachments (D-128) go to SBRAIN_DATA_DIR/files/<sha256>.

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
    const [row] = await sql<{ connector: string; scope: unknown }[]>`SELECT connector, scope FROM sources WHERE id = ${source}`;
    if (!row) {
      log.error('unknown source', { source });
      return 78; // EX_CONFIG
    }
    const stop = new AbortController();
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => stop.abort());
    if (row.connector === 'slack') {
      const { fetchSlackWebApi } = await import('./slack/web.js');
      const { fetchSlackFile } = await import('./slack/files.js');
      const { nodeWebSocketTransport } = await import('./slack/socket.js');
      const { runSlackConnector } = await import('./slack/connector.js');
      const { maxBytesFromScope } = await import('./attachments.js');
      const userToken = await readCredential('slack-user-token', cfg);
      const web = fetchSlackWebApi({ userToken, appToken: await readCredential('slack-app-token', cfg) });
      const files = { download: fetchSlackFile({ userToken }), dataDir: cfg.dataDir, maxBytes: maxBytesFromScope(row.scope) };
      await runSlackConnector({ sql, sourceId: source, web, transport: nodeWebSocketTransport, log, signal: stop.signal, files });
      return 0;
    }
    if (row.connector === 'telegram_user') {
      const { readSessionFile } = await import('./telegram/session.js');
      const { createTelegramClient, gramjsTelegramApi } = await import('./telegram/mtproto.js');
      const { runTelegramConnector } = await import('./telegram/connector.js');
      const s = await readSessionFile(cfg.telegramSessionFile);
      const client = createTelegramClient('read', { apiId: s.api_id, apiHash: s.api_hash, session: s.session });
      await client.connect();
      await runTelegramConnector({ sql, sourceId: source, api: gramjsTelegramApi(client), log, signal: stop.signal, dataDir: cfg.dataDir });
      return 0;
    }
    log.error('no connector implementation', { source, connector: row.connector });
    return 78;
  } finally {
    await sql.end();
  }
};
