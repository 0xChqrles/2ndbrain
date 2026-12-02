// `sbrain conn <source>`: one connector per source (sbrain-conn@<source>.service, from P1). INSERT into raw_inbound and
// its own source_cursors only, with that source's read credentials only (ARCHITECTURE.md §3.2, §7.2).
// Implemented:
//   `slack` (read-only, D-114, D-126). Credentials: db-url, slack-user-token (xoxp-), slack-app-token (xapp-).
//   `telegram_user` (read-only MTProto, D-127). Credentials: db-url and the session file `sbrain telegram login`
//     writes (SBRAIN_TELEGRAM_SESSION_FILE).
// Attachments (D-128) go to SBRAIN_DATA_DIR/files/<sha256>.
// `sbrain serve --connectors` runs `runConnector` for every active source inside its own process.

import type { InstanceConfig } from '../core/config.js';
import type { Sql } from '../core/db.js';
import { createLogger, type Logger } from '../core/log.js';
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
    const stop = new AbortController();
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => stop.abort());
    return await runConnector({ sql, cfg, source, signal: stop.signal, log });
  } finally {
    await sql.end();
  }
};

/** Runs one source's connector until `signal` aborts. Resolves to an exit code (78: unknown source or connector). */
export async function runConnector(o: { sql: Sql; cfg: InstanceConfig; source: string; signal: AbortSignal; log: Logger;
  /** How often the source's status is re-read (a revoked or paused source stops the connector). Default 15 s. */
  statusPollMs?: number }): Promise<number> {
  const stop = new AbortController();
  const onOuter = (): void => stop.abort();
  o.signal.addEventListener('abort', onOuter, { once: true });
  const watch = watchSourceStatus(o.sql, o.source, stop, o.log, o.statusPollMs ?? 15_000);
  try {
    return await runConnectorInner({ ...o, signal: stop.signal });
  } finally {
    clearInterval(watch);
    o.signal.removeEventListener('abort', onOuter);
  }
}

/**
 * Revocation (SECURITY §9.5, D-195): `sbrain revoke source` sets the row `revoked`; the running connector sees it at
 * its next poll and stops. Rows stored in between are dropped by normalize (orch/stages.ts), so nothing is ingested
 * after the revoke either way.
 */
function watchSourceStatus(sql: Sql, source: string, stop: AbortController, log: Logger, ms: number): NodeJS.Timeout {
  const t = setInterval(() => {
    sql<{ status: string }[]>`SELECT status FROM sources WHERE id = ${source}`.then(([r]) => {
      if (r?.status !== 'active' && !stop.signal.aborted) {
        log.warn('source no longer active: stopping the connector', { source, status: r?.status ?? 'missing' });
        stop.abort();
      }
    }, () => { /* a DB blip: the next poll retries */ });
  }, ms);
  t.unref();
  return t;
}

async function runConnectorInner(o: { sql: Sql; cfg: InstanceConfig; source: string; signal: AbortSignal; log: Logger }): Promise<number> {
  const { sql, cfg, source, signal } = o;
  const { readCredential } = await import('../core/config.js');
  const [row] = await sql<{ connector: string; scope: unknown }[]>`SELECT connector, scope FROM sources WHERE id = ${source}`;
  if (!row) {
    o.log.error('unknown source', { source });
    return 78; // EX_CONFIG
  }
  if (row.connector === 'slack') {
    const { fetchSlackWebApi } = await import('./slack/web.js');
    const { fetchSlackFile } = await import('./slack/files.js');
    const { nodeWebSocketTransport } = await import('./slack/socket.js');
    const { runSlackConnector } = await import('./slack/connector.js');
    const { maxBytesFromScope } = await import('./attachments.js');
    const userToken = await readCredential('slack-user-token', cfg);
    const web = fetchSlackWebApi({ userToken, appToken: await readCredential('slack-app-token', cfg) });
    const files = { download: fetchSlackFile({ userToken }), dataDir: cfg.dataDir, maxBytes: maxBytesFromScope(row.scope) };
    await runSlackConnector({ sql, sourceId: source, web, transport: nodeWebSocketTransport, log: o.log, signal, files });
    return 0;
  }
  if (row.connector === 'telegram_user') {
    const { readSessionFile } = await import('./telegram/session.js');
    const { createTelegramClient, gramjsTelegramApi } = await import('./telegram/mtproto.js');
    const { runTelegramConnector } = await import('./telegram/connector.js');
    const s = await readSessionFile(cfg.telegramSessionFile);
    const client = createTelegramClient('read', { apiId: s.api_id, apiHash: s.api_hash, session: s.session });
    await client.connect();
    await runTelegramConnector({ sql, sourceId: source, api: gramjsTelegramApi(client), log: o.log, signal, dataDir: cfg.dataDir });
    return 0;
  }
  o.log.error('no connector implementation', { source, connector: row.connector });
  return 78;
}
