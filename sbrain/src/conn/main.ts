// `sbrain conn <source>`: one connector per source (sbrain-conn@<source>.service, from P1). INSERT into raw_inbound and
// its own source_cursors only, with that source's read credentials only (ARCHITECTURE.md §3.2, §7.2).
// Implemented:
//   `slack` (D-114, D-126). Credentials: db-url, slack-user-token (xoxp-), slack-app-token (xapp-). The connector only
//     reads; sends are the gate's executors (gate/slack.ts, D-267), with the same user token.
//   `telegram_user` (MTProto on mtcute, D-127, D-269). Credentials: db-url and the session file `sbrain telegram
//     login` writes (SBRAIN_TELEGRAM_SESSION_FILE); the client is the process's shared one (telegram/account.ts).
//   `gmail` and `google_calendar` (D-364 to D-366). Credentials: db-url, the OAuth client `google-oauth-client` (or
//     `google-oauth-client-<label>`) and the sign-in `sbrain google login <label>` wrote in SBRAIN_GOOGLE_TOKEN_DIR; the
//     source's account is that label.
//   `claude_export`, `chatgpt_export` (D-362): no connector runs; `sbrain import claude|chatgpt` stores the rows once
//     (conn/aiexport/import.ts).
//   `bear` (D-360) has no connector process: the pusher on the owner's Mac (conn/bear/push.ts) pipes the notes over ssh
//     into `sbrain bear ingest <source>` (conn/bear/ingest.ts), which writes the same tables.
//   `whatsapp` (whatsmeow, read-only: D-368, D-369). Credentials: db-url and the device store `sbrain whatsapp login`
//     linked (SBRAIN_WHATSAPP_STORE); the connector runs the Go sidecar (SBRAIN_WHATSAPP_BIN) as its child.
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
  statusPollMs?: number;
  /** How often the connector stamps its `_alive` cursor (alert 2). Default CONNECTOR_HEARTBEAT_MS. */
  heartbeatMs?: number }): Promise<number> {
  const stop = new AbortController();
  const onOuter = (): void => stop.abort();
  o.signal.addEventListener('abort', onOuter, { once: true });
  await stampFirstRun(o.sql, o.source);
  const watch = watchSourceStatus(o.sql, o.source, stop, o.log, o.statusPollMs ?? 15_000);
  const alive = heartbeat(o.sql, o.source, o.heartbeatMs ?? CONNECTOR_HEARTBEAT_MS);
  try {
    return await runConnectorInner({ ...o, signal: stop.signal });
  } finally {
    clearInterval(watch);
    clearInterval(alive);
    o.signal.removeEventListener('abort', onOuter);
  }
}

/**
 * The first time a connector ran for this source (`_first_run`, written once, database time). Information only: the
 * first sweep reads the whole history, and what came before the source's `activated_at` is absorbed, not triaged
 * (D-348; migration 0043 backfilled `activated_at` from this cursor).
 */
export const FIRST_RUN_CURSOR = '_first_run';

async function stampFirstRun(sql: Sql, source: string): Promise<void> {
  await sql`INSERT INTO source_cursors (source_id, cursor_key, value, updated_at)
            SELECT id, ${FIRST_RUN_CURSOR}, now()::text, now() FROM sources WHERE id = ${source}
            ON CONFLICT (source_id, cursor_key) DO NOTHING`;
}

/** A running connector stamps its `_alive` cursor this often; serve's monitor raises alert 2 after twice that (D-228). */
export const CONNECTOR_HEARTBEAT_MS = 60_000;

/**
 * The liveness stamp (M4, alert 2): an `_alive` row in the source's own cursors, written at start and every `ms` while
 * the connector runs. A connector that stopped (an error, a lost session) stops stamping; the monitor sees it.
 */
function heartbeat(sql: Sql, source: string, ms: number): NodeJS.Timeout {
  const stamp = (): void => {
    sql`INSERT INTO source_cursors (source_id, cursor_key, value, updated_at) VALUES (${source}, '_alive', 'running', now())
        ON CONFLICT (source_id, cursor_key) DO UPDATE SET updated_at = now()`.then(() => undefined, () => undefined);
  };
  stamp();
  const t = setInterval(stamp, ms);
  t.unref();
  return t;
}

/**
 * Revocation (ACTIONS §9.5, D-195): `sbrain revoke source` sets the row `revoked`; the running connector sees it at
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
    const { leaseTelegramAccount } = await import('./telegram/account.js');
    const { runTelegramConnector } = await import('./telegram/connector.js');
    const lease = await leaseTelegramAccount(cfg.telegramSessionFile);
    // runTelegramConnector disconnects the api when it ends, which releases the lease.
    await runTelegramConnector({ sql, sourceId: source, api: lease.api, log: o.log, signal, dataDir: cfg.dataDir });
    return 0;
  }
  if (row.connector === 'whatsapp') {
    const { runWhatsAppConnector, whatsappBin } = await import('./whatsapp/connector.js');
    const { haltSentinelPath } = await import('../halt/sentinel.js');
    await runWhatsAppConnector({ sql, sourceId: source, log: o.log, signal, bin: whatsappBin(), storeFile: cfg.whatsappStoreFile,
      haltSentinel: haltSentinelPath() });
    return 0;
  }
  if (row.connector === 'gmail' || row.connector === 'google_calendar') {
    const { loadGoogleAccount, stampAuth } = await import('./google/account.js');
    const { GoogleAuthExpiredError } = await import('./google/oauth.js');
    const [src] = await sql<{ account_ref: string }[]>`SELECT account_ref FROM sources WHERE id = ${source}`;
    let account;
    try {
      account = await loadGoogleAccount(cfg.googleTokenDir, src?.account_ref ?? '', (n) => readCredential(n, cfg));
    } catch (err) {
      if (err instanceof GoogleAuthExpiredError) await stampAuth(sql, source, 'expired');
      throw err;
    }
    if (row.connector === 'gmail') {
      const { runGmailConnector } = await import('./google/gmail-connector.js');
      await runGmailConnector({ sql, sourceId: source, account, log: o.log, signal });
    } else {
      const { runCalendarConnector } = await import('./google/calendar-connector.js');
      await runCalendarConnector({ sql, sourceId: source, account, log: o.log, signal });
    }
    return 0;
  }
  if (row.connector === 'bear') {
    // Pushed from the Mac (D-360): nothing runs here; the pusher calls `sbrain bear ingest <source>` over ssh.
    o.log.error('a bear source is pushed from the Mac: sbrain bear ingest, not sbrain conn', { source });
    return 78;
  }
  if (row.connector === 'owntracks') {
    // Posted by the phone (D-385): serve's listener stores it (SBRAIN_OWNTRACKS_LISTEN), nothing runs here.
    o.log.error('an owntracks source is posted by the phone to sbrain serve (SBRAIN_OWNTRACKS_LISTEN), not sbrain conn', { source });
    return 78;
  }
  o.log.error('no connector implementation', { source, connector: row.connector });
  return 78;
}
