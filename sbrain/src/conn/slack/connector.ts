// The Slack connector loop (D-114, D-126; issue #45): Socket Mode for live events, a history sweep on every (re)connect
// and on a timer. It only reads (sends are the gate's executors, gate/slack.ts); it writes raw_inbound and
// source_cursors only, and never logs content.

import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { ingestEvent, loadSlackSource, sweepHistory, type SlackFiles, type SlackSource } from './ingest.js';
import { handleFrame, type SocketConn, type SocketTransport } from './socket.js';
import { SlackApiError, type SlackWebApi } from './web.js';

export interface SlackConnectorDeps {
  sql: Sql;
  sourceId: string;
  web: SlackWebApi;
  transport: SocketTransport;
  log: Logger;
  signal: AbortSignal;
  now?: () => Date;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  sweepEveryMs?: number; // default 15 min
  backfillMs?: number;
  /** The wide sweep's thread window before each cursor (default THREAD_LOOKBACK_MS, D-430). */
  threadLookbackMs?: number;
  /** Attachment download (D-128); omitted, files are not recorded. */
  files?: SlackFiles;
}

/** Runs until `signal` aborts. Throws only if the source or the token is not usable (never starts then). */
export async function runSlackConnector(deps: SlackConnectorDeps): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? abortableSleep;
  const auth = await deps.web.authTest();
  const src = await loadSlackSource(deps.sql, deps.sourceId, auth);
  withNameLookups(src, deps.web);
  deps.log.info('slack connector starting', { source: src.id });

  // One sweep at a time; a request during a sweep runs one more right after it, wide if any request was (D-430).
  let sweeping: Promise<void> | null = null;
  let again = false;
  let againWide = false;
  const sweep = (wide: boolean): void => {
    if (sweeping) {
      again = true;
      againWide ||= wide;
      return;
    }
    sweeping = (async () => {
      let w = wide;
      do {
        again = false;
        try {
          const r = await sweepHistory(deps.sql, src, deps.web, { now: now(), ...(deps.backfillMs ? { backfillMs: deps.backfillMs } : {}),
            ...(deps.files ? { files: deps.files } : {}), ...(w ? { wide: true } : {}),
            ...(deps.threadLookbackMs !== undefined ? { threadLookbackMs: deps.threadLookbackMs } : {}) });
          deps.log.info('slack sweep', { wide: w, conversations: r.conversations, stored: r.stored, duplicates: r.duplicates,
            incomplete: r.incomplete.length });
        } catch (err) {
          deps.log.warn('slack sweep failed', { error: errName(err) });
        }
        w = againWide;
        againWide = false;
      } while (again && !deps.signal.aborted);
      sweeping = null;
    })();
  };

  const timer = setInterval(() => sweep(false), deps.sweepEveryMs ?? 15 * 60_000);
  try {
    let backoff = 1_000;
    while (!deps.signal.aborted) {
      try {
        await oneConnection(deps, src, sweep);
        backoff = 1_000; // a clean disconnect (refresh) reconnects at once
      } catch (err) {
        deps.log.warn('slack socket error', { error: errName(err), retry_ms: backoff });
        await sleep(backoff, deps.signal);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  } finally {
    clearInterval(timer);
    await (sweeping ?? Promise.resolve());
  }
}

/** Opens one Socket Mode connection and resolves when it closes, is told to disconnect, or the signal aborts. */
async function oneConnection(deps: SlackConnectorDeps, src: SlackSource, sweep: (wide: boolean) => void): Promise<void> {
  const url = await deps.web.openSocketUrl();
  let conn: SocketConn | null = null;
  let finish: () => void = () => {};
  const closed = new Promise<void>((r) => {
    finish = r;
  });
  // Frames are handled in arrival order; each is acked only after its row is committed.
  let chain: Promise<unknown> = Promise.resolve();
  conn = await deps.transport.connect(url, {
    onMessage: (text) => {
      chain = chain.then(() => handleFrame(text, {
        ack: (id) => conn?.send(JSON.stringify({ envelope_id: id })),
        onEvent: async (payload) => {
          await ingestEvent(deps.sql, src, payload, deps.files);
        },
        onHello: () => sweep(true), // gap recovery after every (re)connect: the wide sweep (D-430)
        onDisconnect: () => {
          conn?.close();
          finish();
        },
      })).catch((err: unknown) => {
        // A frame that can't be handled (e.g. the ack can't be sent) is left unacked: Slack redelivers it.
        deps.log.warn('slack frame failed', { error: errName(err) });
      });
    },
    onClose: () => finish(),
  });
  const onAbort = (): void => {
    conn?.close();
    finish();
  };
  deps.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await closed;
    await chain;
  } finally {
    deps.signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Sets the source's name lookups: authors' display names for the raw rows (D-284 (12)), one users.info per user per
 * process, a failure is no name; and the conversation names map the sweeps fill and live events read (D-430). Also
 * used by `sbrain source slack titles`.
 */
export function withNameLookups(src: SlackSource, web: SlackWebApi): SlackSource {
  src.conversationNames ??= new Map();
  const lookup = web.userName?.bind(web);
  if (!lookup) return src;
  const names = new Map<string, string | null>();
  const emails = new Map<string, string>();
  src.userEmails = emails;
  src.userNames = async (ids) => {
    const out: Record<string, string> = {};
    for (const id of ids) {
      if (!names.has(id)) names.set(id, await lookup(id, (email) => emails.set(id, email)).catch(() => null));
      const n = names.get(id);
      if (n) out[id] = n;
    }
    return out;
  };
  return src;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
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

/** An error's class (and Slack's error code), never its message: driver messages can quote row values. */
function errName(err: unknown): string {
  if (err instanceof SlackApiError) return `${err.method}:${err.error}`;
  return err instanceof Error ? err.name : 'error';
}
