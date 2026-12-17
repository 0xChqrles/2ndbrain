// The owner's live view of a running turn, and its Stop (D-434): what the agent says and which tools it calls while an
// owner turn (`lead.turn`, orch/ownerturn.ts) runs, for the cockpit to stream, and the stop button's abort. Process
// memory only, by thread: a buffer of the turn's events (replayed to a late subscriber), its listeners, the turn's
// AbortController and whether the owner stopped it. Nothing here is stored: the reply, a stopped turn's record (runs
// error `stopped`, orch/ownerturn.ts STOPPED_RUN) and the job are the database's, so a restart loses only the view of a
// turn that is itself not run again.
//
// One entry per thread at a time: owner turns of one thread run one after the other (leadTurnStage defers a newer
// message's job while an earlier one runs; steering a running turn is today's queueing, unchanged). The buffer lives as
// long as the turn and goes with it.

export type LiveEvent = { kind: 'text'; text: string } | { kind: 'tool'; label: string } | { kind: 'done'; stopped: boolean };

export interface TurnLive {
  /**
   * A turn of `threadId` starts: `signal` aborts when the owner stops it, `emit` reports its events, `end` closes the
   * view (every listener gets `done` and the entry is dropped). A turn left running for the thread is ended first.
   */
  start(threadId: string): { signal: AbortSignal; emit(e: LiveEvent): void; end(): void };
  /** Replays the running turn's buffer to `fn`, then follows it; returns the unsubscribe. Null: no turn running. */
  subscribe(threadId: string, fn: (e: LiveEvent) => void): (() => void) | null;
  /** The owner's Stop: aborts the running turn's signal. False when no turn of the thread runs in this process. */
  stop(threadId: string): boolean;
  /** Whether the running turn of the thread was stopped (false when none runs). */
  stopped(threadId: string): boolean;
}

interface Entry {
  buffer: LiveEvent[];
  listeners: Set<(e: LiveEvent) => void>;
  ctl: AbortController;
}

export function createTurnLive(): TurnLive {
  const turns = new Map<string, Entry>();
  // A listener that throws is the cockpit's bug (a closed response): it is dropped, the turn goes on.
  const send = (e: Entry, ev: LiveEvent): void => {
    for (const fn of [...e.listeners]) {
      try {
        fn(ev);
      } catch {
        e.listeners.delete(fn);
      }
    }
  };
  const close = (threadId: string, e: Entry): void => {
    if (turns.get(threadId) !== e) return;
    turns.delete(threadId);
    send(e, { kind: 'done', stopped: e.ctl.signal.aborted });
    e.listeners.clear();
  };
  return {
    start(threadId) {
      const old = turns.get(threadId);
      if (old) close(threadId, old);
      const e: Entry = { buffer: [], listeners: new Set(), ctl: new AbortController() };
      turns.set(threadId, e);
      return {
        signal: e.ctl.signal,
        emit(ev) {
          if (turns.get(threadId) !== e || ev.kind === 'done') return; // `done` is end()'s
          e.buffer.push(ev);
          send(e, ev);
        },
        end: () => close(threadId, e),
      };
    },
    subscribe(threadId, fn) {
      const e = turns.get(threadId);
      if (!e) return null;
      for (const ev of e.buffer) fn(ev);
      e.listeners.add(fn);
      return () => { e.listeners.delete(fn); };
    },
    stop(threadId) {
      const e = turns.get(threadId);
      if (!e) return false;
      e.ctl.abort();
      return true;
    },
    stopped: (threadId) => turns.get(threadId)?.ctl.signal.aborted ?? false,
  };
}
