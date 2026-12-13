// The Telegram account connector loop (D-127, D-269; issue #54): live updates as they arrive, and two sweeps
// (getDifference for the common box, per-chat history for everything) at start, on every reconnect or reported gap,
// and every 15 min. It writes raw_inbound, attachments and source_cursors only and never logs content. Sends are the
// gate's (gate/telegram.ts, D-271), not the connector's.

import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import type { TelegramApi } from './api.js';
import { loadTelegramSource, storeItems, sweepDifference, sweepHistory } from './ingest.js';

export interface TelegramConnectorDeps {
  sql: Sql;
  sourceId: string;
  api: TelegramApi;
  log: Logger;
  signal: AbortSignal;
  /** Where attachments are stored (D-128); null: not downloaded. */
  dataDir: string | null;
  now?: () => Date;
  sweepEveryMs?: number; // default 15 min
  minSweepGapMs?: number; // default 60 s
  backfillMs?: number;
}

/**
 * Runs until `signal` aborts, then disconnects. Throws only if the source or the session is not usable (never starts
 * then).
 */
export async function runTelegramConnector(deps: TelegramConnectorDeps): Promise<void> {
  try {
    await run(deps);
  } finally {
    await deps.api.disconnect();
  }
}

async function run(deps: TelegramConnectorDeps): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const ownerId = await deps.api.me();
  const src = await loadTelegramSource(deps.sql, deps.sourceId, ownerId, deps.dataDir);
  deps.log.info('telegram connector starting', { source: src.id });

  // One sweep at a time; a request during a sweep runs one more right after it. Requests closer than
  // `minSweepGapMs` to the last sweep's start are folded into one delayed sweep (a backstop against update storms).
  let sweeping: Promise<void> | null = null;
  let again = false;
  let lastStart = -Infinity;
  let delayed: NodeJS.Timeout | null = null;
  const minGap = deps.minSweepGapMs ?? 60_000;
  const sweep = (): void => {
    if (sweeping) {
      again = true;
      return;
    }
    const wait = lastStart + minGap - Date.now();
    if (wait > 0) {
      delayed ??= setTimeout(() => {
        delayed = null;
        sweep();
      }, wait);
      return;
    }
    sweeping = (async () => {
      again = false;
      lastStart = Date.now();
      try {
        const d = await sweepDifference(deps.sql, src, deps.api);
        const h = await sweepHistory(deps.sql, src, deps.api, { now: now(), signal: deps.signal, ...(deps.backfillMs ? { backfillMs: deps.backfillMs } : {}) });
        deps.log.info('telegram sweep', { difference_pages: d.pages, chats: h.chats, stored: d.stored + h.stored,
          duplicates: d.duplicates + h.duplicates, incomplete: h.incomplete.length });
      } catch (err) {
        deps.log.warn('telegram sweep failed', { error: errName(err) });
      }
      sweeping = null;
      if (again && !deps.signal.aborted) sweep(); // the gap rule applies to the follow-up too
    })();
  };

  // Live items are stored in arrival order.
  let chain: Promise<unknown> = Promise.resolve();
  deps.api.onLive({
    items: (items) => {
      chain = chain.then(() => storeItems(deps.sql, src, items, 'live')).catch((err: unknown) => {
        deps.log.warn('telegram live store failed', { error: errName(err) }); // the next sweep picks it up
        sweep();
      });
    },
    gap: sweep,
    connected: sweep,
  });

  sweep();
  const timer = setInterval(sweep, deps.sweepEveryMs ?? 15 * 60_000);
  try {
    await new Promise<void>((resolve) => {
      if (deps.signal.aborted) return resolve();
      deps.signal.addEventListener('abort', () => resolve(), { once: true });
    });
  } finally {
    clearInterval(timer);
    if (delayed) clearTimeout(delayed);
    await (sweeping ?? Promise.resolve());
    await chain;
  }
}

/** An error's class (and Telegram's error code, mtcute's RpcError `text`), never its message: it can quote content. */
export function errName(err: unknown): string {
  if (!(err instanceof Error)) return 'error';
  const code = (err as { text?: unknown }).text;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? `${err.name}:${code}` : err.name;
}
