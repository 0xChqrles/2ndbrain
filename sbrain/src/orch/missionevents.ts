// A mission's event log (plan M3, D-308; ARCHITECTURE §10.3, §13.1; migration 0023): the driver events of a mission's
// session (harness/driver.ts DriverEvent, through the AgentRunPort's `onEvent`) and its usage, one mission_events row
// each, keyed (run, seq) in the order the engine reported them. Metadata only: the engine's item type, tool names,
// statuses, models and token counts, each a bounded column; never a prompt, an argument, a command or an output.
//
// Best-effort and buffered: events arrive synchronously from the driver's stream, so `push` only buffers; a batch is
// written when BATCH events are waiting or FLUSH_MS after the first one, one INSERT per batch, one batch in flight at a
// time; `close` writes what is left. A failed write is logged (`mission_events_write_failed`, counts only) and its rows
// are dropped: no retry, never an error to the mission (the run, the report and the ledger are the record; this is
// the trace's detail). While a write is slow, at most MAX_PENDING events wait; later ones are dropped and counted, so a
// stalled database never grows the daemon's memory. No crash point: a crash loses at most the unflushed tail of a
// session that is itself never run again (D-281). The timer is unref'd, so it never holds the process at a halt or
// a shutdown.

import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import type { AgentRunEvent } from './ports.js';

/** Events per INSERT. */
export const MISSION_EVENTS_BATCH = 50;
/** How long the first buffered event waits for a batch to fill. */
export const MISSION_EVENTS_FLUSH_MS = 1_000;
/** Events waiting (buffered or in the write in flight) beyond which new ones are dropped. */
export const MISSION_EVENTS_MAX_PENDING = 2_000;

export interface MissionEventRow {
  run_id: string;
  seq: number;
  mission_id: string;
  kind: AgentRunEvent['kind'];
  item_type: string | null;
  tool: string | null;
  status: string | null;
  is_error: boolean | null;
  model: string | null;
  from_model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  at: Date;
}

/** A bounded identifier-like value, or null (an empty or over-long one is cut: the column checks its length). */
function bounded(v: string | undefined, max: number): string | null {
  if (v === undefined) return null;
  const t = v.trim();
  return t === '' ? null : t.slice(0, max);
}

const count = (n: number): number => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** One event as its row's columns (without the keys). Exported for the tests. */
export function eventColumns(e: AgentRunEvent): Omit<MissionEventRow, 'run_id' | 'seq' | 'mission_id' | 'at'> {
  const none = { item_type: null, tool: null, status: null, is_error: null, model: null, from_model: null, input_tokens: null,
    output_tokens: null, cache_read_tokens: null, cache_write_tokens: null };
  switch (e.kind) {
    case 'started': return { ...none, kind: e.kind, model: bounded(e.model, 100) };
    case 'tool_call': return { ...none, kind: e.kind, tool: bounded(e.name, 200), item_type: bounded(e.item, 64) };
    case 'rerouted': return { ...none, kind: e.kind, from_model: bounded(e.from, 100), model: bounded(e.to, 100), status: bounded(e.reason, 64) };
    case 'finished': return { ...none, kind: e.kind, is_error: e.isError, status: bounded(e.status, 64) };
    case 'compacted': return { ...none, kind: e.kind, status: bounded(e.trigger, 64),
      input_tokens: e.preTokens === undefined ? null : count(e.preTokens) };
    case 'usage': return { ...none, kind: e.kind, model: bounded(e.usage.model ?? undefined, 100),
      input_tokens: count(e.usage.inputTokens), output_tokens: count(e.usage.outputTokens),
      cache_read_tokens: count(e.usage.cacheReadTokens), cache_write_tokens: count(e.usage.cacheWriteTokens) };
  }
}

export interface MissionEventWriter {
  /** Buffers one event (synchronous, never throws). */
  push(e: AgentRunEvent): void;
  /** Writes what is buffered and waits for the write in flight; never throws. Further pushes are ignored. */
  close(): Promise<void>;
  /** Rows written and dropped so far. */
  readonly stats: { written: number; dropped: number };
}

export function missionEventWriter(o: { sql: Sql; missionId: string; runId: string; now: () => Date; log?: Logger | undefined;
  batch?: number; flushMs?: number; maxPending?: number }): MissionEventWriter {
  const batch = o.batch ?? MISSION_EVENTS_BATCH;
  const flushMs = o.flushMs ?? MISSION_EVENTS_FLUSH_MS;
  const maxPending = o.maxPending ?? MISSION_EVENTS_MAX_PENDING;
  const stats = { written: 0, dropped: 0 };
  let buffer: MissionEventRow[] = [];
  let inFlight = 0;
  let writing: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | null = null;
  let seq = 0;
  let closed = false;

  async function write(rows: MissionEventRow[]): Promise<void> {
    try {
      await o.sql`INSERT INTO mission_events ${o.sql(rows as unknown as Record<string, unknown>[])} ON CONFLICT DO NOTHING`;
      stats.written += rows.length;
    } catch (err) {
      stats.dropped += rows.length;
      o.log?.warn('mission_events_write_failed', { mission: o.missionId, run: o.runId, rows: rows.length,
        error: err instanceof Error ? err.name : 'Error', code: String((err as { code?: unknown }).code ?? '') });
    } finally {
      inFlight -= rows.length;
    }
  }

  /** Hands the buffer to the write chain (one INSERT in flight at a time, in seq order). */
  function flush(): Promise<void> {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (buffer.length > 0) {
      const rows = buffer;
      buffer = [];
      inFlight += rows.length;
      writing = writing.then(() => write(rows));
    }
    return writing;
  }

  return {
    stats,
    push(e) {
      if (closed) return;
      seq++;
      if (buffer.length + inFlight >= maxPending) {
        stats.dropped++;
        return;
      }
      buffer.push({ run_id: o.runId, seq, mission_id: o.missionId, ...eventColumns(e), at: o.now() });
      if (buffer.length >= batch) void flush();
      else if (timer === null) {
        timer = setTimeout(() => void flush(), flushMs);
        timer.unref();
      }
    },
    async close() {
      closed = true;
      await flush();
      if (stats.dropped > 0) {
        o.log?.warn('mission_events_dropped', { mission: o.missionId, run: o.runId, dropped: stats.dropped, written: stats.written });
      }
    },
  };
}
