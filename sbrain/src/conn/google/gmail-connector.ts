// The Gmail connector (ROADMAP §16 step 5; ARCHITECTURE §7.1, §7.2; D-365). It only reads: it writes raw_inbound and
// its own source_cursors, and never logs content. Sends are the gate's (gate/gmail.ts).
//
//   import       the whole mailbox (default; or the read scope's Gmail search `query`, e.g. "after:2024/01/01"):
//                users.messages.list page after page, each message not stored yet fetched in full (8 at a time) and
//                stored. Spam and trash are never listed; drafts and chats are skipped. Runs at the first start and after
//                the history cursor expired; `_import_done` marks the end (a restart mid-import lists again and fetches
//                only what is missing). Orch routes what came before the source's activation to the absorb pass (D-348).
//   incremental  users.history.list from the `history` cursor every `pollMs` (default 60 s): the messages added since,
//                stored, and the cursor moved to Gmail's newest history id in the same transaction. The cursor is set
//                from users.getProfile before the first import lists anything, so nothing between the two is missed.
//                A cursor Gmail no longer knows (404, about a week old) starts a new import from a fresh one.
//   auth         a dead sign-in stops the connector with the `_auth` cursor `expired` (alert 2); serve starts it again
//                with backoff, and it runs again once `sbrain google login <label>` wrote a new sign-in.

import type { Db, Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { abortableSleep, eachLimit, googleErrName, loadGoogleSource, stampAuth, withAuthStamp, type GoogleSource } from './account.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { GoogleApiError, type GmailApi } from './api.js';
import { GmailMessage, RawGmail, SKIPPED_LABELS } from './gmail.js';

export interface GmailConnectorDeps {
  sql: Sql;
  sourceId: string;
  account: { label: string; email: string; gmail: GmailApi };
  log: Logger;
  signal: AbortSignal;
  pollMs?: number;
  /** Messages fetched at once during an import. */
  concurrency?: number;
}

const HISTORY = 'history';
const IMPORT_DONE = '_import_done';

async function cursor(sql: Sql, source: string, key: string): Promise<string | null> {
  const [r] = await sql<{ value: string }[]>`SELECT value FROM source_cursors WHERE source_id = ${source} AND cursor_key = ${key}`;
  return r?.value ?? null;
}

async function setCursor(sql: Sql, source: string, key: string, value: string): Promise<void> {
  await sql`
    INSERT INTO source_cursors (source_id, cursor_key, value, updated_at) VALUES (${source}, ${key}, ${value}, now())
    ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

/** Stores one message unless skipped; false when it was skipped or already there. */
export async function storeGmailMessage(sql: Db, src: GoogleSource, message: unknown): Promise<boolean> {
  const m = GmailMessage.safeParse(message);
  if (!m.success) return false;
  if ((m.data.labelIds ?? []).some((l) => SKIPPED_LABELS.has(l))) return false;
  const raw = RawGmail.parse({ v: 1, label: src.label, owner: src.email, message: m.data });
  const rows = await sql`
    INSERT INTO raw_inbound (source_id, account, external_id, payload)
    VALUES (${src.id}, ${src.label}, ${raw.message.id}, ${sql.json(raw as never)})
    ON CONFLICT (source_id, account, external_id) DO NOTHING RETURNING id`;
  return rows.length > 0;
}

/** The ids of this page not stored yet. */
async function missing(sql: Sql, src: GoogleSource, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const have = await sql<{ external_id: string }[]>`
    SELECT external_id FROM raw_inbound WHERE source_id = ${src.id} AND account = ${src.label} AND external_id = ANY(${[...ids]}::text[])`;
  const seen = new Set(have.map((h) => h.external_id));
  return ids.filter((id) => !seen.has(id));
}

export interface ImportResult {
  listed: number;
  stored: number;
}

// When Gmail asks us to slow down, keep the page and retry only the refused read.
// Workers share the same cooldown. An abort interrupts the wait.
export function mailboxReader(signal?: AbortSignal, wait = (ms: number) => sleep(ms, undefined, { signal })) {
  let cooldown: Promise<void> | undefined;
  return async function read<T>(request: () => Promise<T>): Promise<T> {
    for (;;) {
      if (cooldown) await cooldown;
      signal?.throwIfAborted();
      try { return await request(); }
      catch (err) {
        if (!(err instanceof GoogleApiError) || !(err.status === 429 || (err.status === 403
          && ['rateLimitExceeded', 'userRateLimitExceeded'].includes(err.reason)))) throw err;
        cooldown ??= wait(60_000).finally(() => { cooldown = undefined; });
      }
    }
  };
}

/** The import (see the header): every listed message not stored yet, fetched and stored. */
export async function importMailbox(sql: Sql, src: GoogleSource, gmail: GmailApi, o: { signal?: AbortSignal; concurrency?: number } = {})
  : Promise<ImportResult> {
  const read = mailboxReader(o.signal);
  const q = typeof src.readScope['query'] === 'string' ? src.readScope['query'] : undefined;
  const r: ImportResult = { listed: 0, stored: 0 };
  for (let page: string | null = null, first = true; first || page !== null; first = false) {
    if (o.signal?.aborted) return r;
    const p: { ids: string[]; next: string | null } = await read(() => gmail.listMessageIds(page, q));
    page = p.next;
    r.listed += p.ids.length;
    await eachLimit(await missing(sql, src, p.ids), o.concurrency ?? 8, async (id) => {
      if (o.signal?.aborted) return;
      const m = await read(() => gmail.getMessage(id));
      if (m !== null && await storeGmailMessage(sql, src, m)) r.stored++;
    });
  }
  return r;
}

/** One incremental pass; 'expired' when Gmail no longer knows the cursor. */
export async function syncHistory(sql: Sql, src: GoogleSource, gmail: GmailApi): Promise<{ stored: number } | 'expired'> {
  const start = await cursor(sql, src.id, HISTORY);
  if (start === null) return 'expired';
  const added: string[] = [];
  let newest = start;
  for (let page: string | null = null, first = true; first || page !== null; first = false) {
    const p = await gmail.listHistory(start, page);
    if (p === 'expired') return 'expired';
    page = p.next;
    newest = p.historyId;
    for (const a of p.added) if (!a.labelIds.some((l) => SKIPPED_LABELS.has(l))) added.push(a.id);
  }
  const ids = await missing(sql, src, [...new Set(added)]);
  const messages: unknown[] = [];
  for (const id of ids) {
    const m = await gmail.getMessage(id);
    if (m !== null) messages.push(m);
  }
  return sql.begin(async (tx) => {
    let stored = 0;
    for (const m of messages) if (await storeGmailMessage(tx, src, m)) stored++;
    if (BigInt(newest) > BigInt(start)) {
      await tx`UPDATE source_cursors SET value = ${newest}, updated_at = now() WHERE source_id = ${src.id} AND cursor_key = ${HISTORY}`;
    }
    return { stored };
  });
}

/** Runs until `signal` aborts. Throws when the source or the sign-in is not usable. */
export async function runGmailConnector(deps: GmailConnectorDeps): Promise<void> {
  const { sql, signal, log } = deps;
  const { gmail } = deps.account;
  const src = await loadGoogleSource(sql, deps.sourceId, 'gmail', deps.account);
  const auth = <T>(f: () => Promise<T>): Promise<T> => withAuthStamp(sql, src.id, f);
  const profile = await auth(() => gmail.profile());
  await stampAuth(sql, src.id, 'ok');
  if (profile.emailAddress.toLowerCase() !== src.email.toLowerCase()) throw new Error(`source ${src.id}: the sign-in's mailbox changed`);
  log.info('gmail connector starting', { source: src.id });

  let importing: Promise<void> | null = null;
  const startImport = (historyId: string | null): void => {
    importing ??= (async () => {
      try {
        if (historyId !== null) await setCursor(sql, src.id, HISTORY, historyId);
        await sql`DELETE FROM source_cursors WHERE source_id = ${src.id} AND cursor_key = ${IMPORT_DONE}`;
        const r = await auth(() => importMailbox(sql, src, gmail, { signal, ...(deps.concurrency ? { concurrency: deps.concurrency } : {}) }));
        if (!signal.aborted) await setCursor(sql, src.id, IMPORT_DONE, new Date().toISOString());
        log.info('gmail import', { listed: r.listed, stored: r.stored, complete: !signal.aborted });
      } catch (err) {
        log.warn('gmail import failed', { error: googleErrName(err) }); // the next start lists again
      } finally {
        importing = null;
      }
    })();
  };
  if (await cursor(sql, src.id, HISTORY) === null) startImport(profile.historyId);
  else if (await cursor(sql, src.id, IMPORT_DONE) === null) startImport(null);

  try {
    while (!signal.aborted) {
      try {
        const r = await auth(() => syncHistory(sql, src, gmail));
        if (r === 'expired') {
          const p = await auth(() => gmail.profile());
          await importing;
          startImport(p.historyId);
        } else if (r.stored > 0) {
          log.info('gmail sync', { stored: r.stored });
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'GoogleAuthExpiredError') throw err;
        log.warn('gmail sync failed', { error: googleErrName(err) });
      }
      await abortableSleep(deps.pollMs ?? 60_000, signal);
    }
  } finally {
    await (importing ?? Promise.resolve());
  }
}

export async function markOfflineImport(sql: Sql, source: string, listed: number) {
  await sql`INSERT INTO source_cursors(source_id,cursor_key,value,updated_at)
        VALUES (${source},'rebuild:mail',${String(listed)},now())
        ON CONFLICT (source_id,cursor_key) DO UPDATE SET value=excluded.value,updated_at=now()`;
}
