// Rollover of an owner thread's engine session (ARCHITECTURE §5.5; plan step 4b R1–R3; D-345). One thread is one
// resumed engine session (D-339); before a turn resumes it, code measures how full its context was at the thread's
// last turn and, past the owner's `rollover_ratio` (default 0.6) of the model's window, rolls it over:
//
//   threadContext     the last `settle` row of the thread's latest `ok` turn's session in the proxy's ledger:
//                     input + cache read + cache write tokens, against the model's window (llmproxy/prices.ts)
//   rollOver          the recap step on the turns since the previous part → a part note (orch/notes.ts
//                     renderPartNote) appended to threads.parts, and threads.engine_session_id cleared, in one
//                     transaction; then the turn starts a fresh session seeded with the frozen pack (unchanged, the
//                     same file), the part notes and the turns since the last part (serve/ownerturn.ts `fresh`)
//
// A lane switch (the thread's session lives on a lane the pick did not give, orch/ownerturn.ts resumableOn) also starts
// fresh with the same seed, and writes no part. The ratio is a quality trigger, not a budget: nothing is refused or
// cut, the conversation goes on with its earlier parts summarised and its later turns whole (ACTIONS §9.10). The
// engine's own compaction is the failure mode this avoids; when one happens anyway it is logged and counted
// (harness/claude.ts StreamState, the run's `context_manifest.compactions`).
//
// Idempotent: the part records the owner message whose turn rolled over (`message`); a re-run of that turn (a crash
// after the part was stored, crash point `orch.rollover.after_part`) finds it and writes no second one, and the recap
// step is a run keyed on that message (`thread_part`), so a crash before the store reuses its output.

import { z } from 'zod';
import { crashPoint } from '../core/crash.js';
import type { Db, Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import { readRecapOutput } from '../core/protocol.js';
import { contextOf } from '../llmproxy/store.js';
import { StepError } from '../runner/engine.js';
import { renderPartNote } from './notes.js';
import type { RecapStep } from './ports.js';
import { runStep, type StepDeps } from './support.js';

/** The default `rollover_ratio` (plan R1): a fresh session once the context passed 60% of the window. */
export const DEFAULT_ROLLOVER_RATIO = 0.6;

export const ThreadPart = z.object({
  /** 1 for the thread's first part. */
  n: z.number().int().min(1),
  /** The last turn (messages.seq) the part covers; the seed's turns start after it. */
  upto_seq: z.number().int().min(0),
  /** The owner message whose turn rolled over: the part's idempotency key. */
  message: z.uuid(),
  /** The part note (markdown); '' when the recap step failed (the seed then carries the turns whole). */
  note: z.string(),
  reason: z.literal('context'),
  /** The context measured (tokens) and the window it was measured against. */
  tokens: z.number().int().min(0),
  window: z.number().int().min(1),
  at: z.string(),
});
export type ThreadPart = z.infer<typeof ThreadPart>;

/** threads.parts as stored (an unreadable element is a bug: it throws). */
export function readParts(v: unknown): ThreadPart[] {
  return z.array(ThreadPart).parse(v ?? []);
}

/**
 * What a fresh session's seed takes from the parts: the notes, oldest first, and the last turn they cover. A part with
 * no note (the recap step failed or was absent) covers nothing: its turns stay in the seed, and the next part's recap
 * reads them.
 */
export function partsSeed(parts: readonly ThreadPart[]): { notes: string[]; uptoSeq: number } {
  const noted = parts.filter((p) => p.note.trim() !== '');
  return { notes: noted.map((p) => p.note), uptoSeq: noted.at(-1)?.upto_seq ?? 0 };
}

/** The owner's `rollover_ratio`, or the default when unset or not a fraction in (0, 1]. */
export async function rolloverRatio(sql: Db): Promise<number> {
  const [r] = await sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'rollover_ratio'`;
  const v = r?.value;
  return typeof v === 'number' && v > 0 && v <= 1 ? v : DEFAULT_ROLLOVER_RATIO;
}

/**
 * How full the thread's engine session was at its latest answered turn (plan R1): the proxy's last `settle` row of
 * that run's session, preferring the run's model. `messageId`'s own runs (an abandoned attempt of this turn) are not
 * read. Null: no turn answered yet, or nothing metered (a fixture turn).
 */
export async function threadContext(sql: Db, threadId: string, agentId: string, messageId: string)
  : Promise<{ tokens: number; window: number } | null> {
  const [run] = await sql<{ session_id: string; model: string | null }[]>`
    SELECT r.session_id, r.model FROM runs r JOIN messages m ON m.id = r.trigger_ref
    WHERE r.agent_id = ${agentId} AND r.trigger_kind = 'message' AND r.status = 'ok' AND m.thread_id = ${threadId}
      AND r.trigger_ref <> ${messageId} AND r.session_id IS NOT NULL
    ORDER BY r.started_at DESC, r.id DESC LIMIT 1`;
  if (!run) return null;
  const c = await contextOf(sql, run.session_id, run.model);
  return c === null ? null : { tokens: c.tokens, window: c.window };
}

/** Whether a measured context is past the ratio of its window (pure). */
export function rolloverDue(ctx: { tokens: number; window: number } | null, ratio: number): boolean {
  return ctx !== null && ctx.tokens >= ratio * ctx.window;
}

export interface RolloverInput {
  threadId: string;
  agentId: string;
  project: string | null;
  domain: string;
  mode: string;
  /** The owner message whose turn rolls over. */
  messageId: string;
  /** The turns the parts' notes do not cover yet (partsSeed), oldest first (at least one). */
  since: readonly { seq: number; author: 'owner' | 'agent'; text: string }[];
  ctx: { tokens: number; window: number };
}

/**
 * Rolls the thread over before `messageId`'s turn: the part note from the recap step over `since`, appended to
 * threads.parts with the engine session cleared, in one transaction. Without a recap step, or when it fails, the part
 * has an empty note and the seed carries those turns whole. Returns the thread's parts after it.
 */
export async function rollOver(deps: StepDeps & { recap?: RecapStep | undefined; now: () => Date }, i: RolloverInput)
  : Promise<ThreadPart[]> {
  const { sql } = deps;
  const first = i.since[0];
  const last = i.since.at(-1);
  if (!first || !last) throw new Error('rollover: no turn to fold');
  let note = '';
  const recap = deps.recap;
  if (recap) {
    try {
      const out = readRecapOutput(await runStep(deps, { agent: 'recap', runtime: 'step', triggerKind: 'thread_part',
        triggerRef: i.messageId, treeId: i.threadId, domain: i.domain,
        manifest: { thread: i.threadId, part_of: i.messageId, turns: i.since.length }, pick: { route: 'recap' } },
      (auth) => recap.capture({ thread: { agent: i.agentId, project: i.project, mode: i.mode },
        turns: i.since.map((m) => ({ seq: m.seq, author: m.author, text: m.text })) }, auth),
      (o) => readRecapOutput(o) as unknown as JsonObject));
      const parts = readParts((await sql<{ parts: unknown }[]>`SELECT parts FROM threads WHERE id = ${i.threadId}`)[0]?.parts);
      note = renderPartNote({ n: parts.length + 1, fromSeq: first.seq, uptoSeq: last.seq, output: out });
    } catch (err) {
      if (!(err instanceof StepError)) throw err;
      deps.log?.warn('rollover: the recap step failed; the seed carries the turns whole', { thread: i.threadId, code: err.code });
    }
  }
  const parts = await storePart(sql, i, { note, uptoSeq: last.seq, at: deps.now() });
  // Restart here: the re-run of this turn finds its part (keyed on the message) and starts the fresh session.
  crashPoint('orch.rollover.after_part');
  return parts;
}

async function storePart(sql: Sql, i: RolloverInput, p: { note: string; uptoSeq: number; at: Date }): Promise<ThreadPart[]> {
  return sql.begin(async (tx) => {
    const [t] = await tx<{ parts: unknown }[]>`SELECT parts FROM threads WHERE id = ${i.threadId} FOR UPDATE`;
    if (!t) throw new Error('rollover: thread not found');
    const parts = readParts(t.parts);
    if (parts.some((x) => x.message === i.messageId)) return parts;
    const part: ThreadPart = { n: parts.length + 1, upto_seq: p.uptoSeq, message: i.messageId, note: p.note, reason: 'context',
      tokens: i.ctx.tokens, window: i.ctx.window, at: p.at.toISOString() };
    const next = [...parts, part];
    await tx`UPDATE threads SET parts = ${tx.json(next as unknown as JsonObject[])}, engine_session_id = NULL WHERE id = ${i.threadId}`;
    return next;
  });
}
