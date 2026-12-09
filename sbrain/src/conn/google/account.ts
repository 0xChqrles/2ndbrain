// One Google account's clients from its sign-in (D-364): what the connectors (conn/main.ts) and the executors
// (gate/executors.ts) build, the same way. Also the source checks both Google connectors share.

import type { Db, Sql } from '../../core/db.js';
import { calendarApi, gmailApi, googleHttp, type GoogleAccount } from './api.js';
import { GoogleAuthExpiredError, loadGoogleAuth, type FetchLike } from './oauth.js';

export async function loadGoogleAccount(tokenDir: string, label: string, readCred: (name: string) => Promise<string>,
  fetcher?: FetchLike): Promise<GoogleAccount> {
  const auth = await loadGoogleAuth(tokenDir, label, readCred, fetcher);
  const http = googleHttp(auth, fetcher ? { fetcher } : {});
  return { label, email: auth.email, gmail: gmailApi(http), calendar: calendarApi(http) };
}

export interface GoogleSource {
  id: string;
  /** sources.account_ref: the sign-in's label (`sbrain google login <label>`). */
  label: string;
  /** The mailbox's address, from the sign-in. */
  email: string;
  /** sources.scope: the connector's read settings. */
  readScope: Record<string, unknown>;
}

/** The source must exist, be of this connector, be active, and name this sign-in (§7.2). */
export async function loadGoogleSource(sql: Db, sourceId: string, connector: 'gmail' | 'google_calendar', account: { label: string; email: string })
  : Promise<GoogleSource> {
  const [row] = await sql<{ connector: string; account_ref: string; status: string; scope: Record<string, unknown> | null }[]>`
    SELECT connector, account_ref, status, scope FROM sources WHERE id = ${sourceId}`;
  if (!row) throw new Error(`source ${sourceId}: not found`);
  if (row.connector !== connector) throw new Error(`source ${sourceId}: not a ${connector} source`);
  if (row.status !== 'active') throw new Error(`source ${sourceId}: ${row.status}`);
  if (row.account_ref !== account.label) throw new Error(`source ${sourceId}: its account is ${row.account_ref}, not ${account.label}`);
  return { id: sourceId, label: account.label, email: account.email, readScope: row.scope ?? {} };
}

/**
 * The `_auth` cursor (alert 2, ops/alerts.ts): `expired` when Google refused the sign-in (R14), `ok` once a call
 * succeeded again. The connector's own cursor, like `_alive`.
 */
export async function stampAuth(sql: Sql, sourceId: string, state: 'ok' | 'expired'): Promise<void> {
  await sql`
    INSERT INTO source_cursors (source_id, cursor_key, value, updated_at) VALUES (${sourceId}, '_auth', ${state}, now())
    ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    WHERE source_cursors.value IS DISTINCT FROM EXCLUDED.value`;
}

/** Runs `f`; a dead sign-in is stamped on the source before it is thrown (the connector then stops). */
export async function withAuthStamp<T>(sql: Sql, sourceId: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (err) {
    if (err instanceof GoogleAuthExpiredError) await stampAuth(sql, sourceId, 'expired').catch(() => undefined);
    throw err;
  }
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** An error's class and API status, never its message's content. */
export function googleErrName(err: unknown): string {
  if (!(err instanceof Error)) return 'error';
  const status = (err as { status?: unknown }).status;
  const reason = (err as { reason?: unknown }).reason;
  return typeof status === 'number' ? `${err.name}:${status}:${String(reason ?? '')}` : err.name;
}

/** Runs `f` on each item, `n` at a time, in order of start. */
export async function eachLimit<T>(items: readonly T[], n: number, f: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const worker = async (): Promise<void> => {
    while (i < items.length) {
      const x = items[i++] as T;
      await f(x);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}
