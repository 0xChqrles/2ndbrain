// Conversations the owner holds with an agent from the web cockpit (M3, issue #44; D-203): a Project Lead, or an
// agent without a repository, the main agent (plan A7, D-277, D-325). Same model as `sbrain chat` (§5.5): our tables are
// canonical, every turn is a `messages` row, and the mode card and the L0 directives head every turn (the live tail,
// D-338), then the memory recalled on the owner's message (orch/recall.ts, D-341); a reply that breaks the mode
// card's machine parts is redone once. Every thread has a frozen pack (orch/pack.ts;
// a Project Lead's holds the handoffs it consumed, D-340), built at its first turn and passed byte for byte on every
// turn, and one engine session, resumed turn to turn (threads.engine_session_id), for every agent (D-339); past the
// owner's `rollover_ratio` of the window the turn starts a fresh session from a part note instead (orch/rollover.ts,
// D-345). The turn runs in serve, as the `lead.turn` job.
//
//   openAppThread      a thread (surface `app`) plus its presence session (origin `web`, priority `owner`):
//                      while it is open the notifier holds everything else (implicit `deep`, §11.3)
//   postOwnerMessage   the owner's turn → `lead.turn {thread_id, message_id}`
//   leadTurnStage      one agent activation, a run (agent, `message`, the owner's message id) under a session of its
//                      own; the reply is appended; the owner is told
//   endAppThread       closes the presence session and the thread → `thread.close` (the recap card)
//   postTopicMessage   the owner's message in a Telegram topic (plan A10, D-279): the agent's open `telegram` thread (a
//                      new one after 45 min idle, §5.5) gets the turn, and `lead.turn` carries where to answer (the
//                      chat, the topic, the owner's message); no presence session, so the notifier holds nothing
//   telegramReplyStage the `telegram.reply` job, committed with the reply: pushes it where the owner wrote, retried on
//                      its own (many attempts, capped backoff) until Telegram takes it (D-280)
//   endTopicThread     `/done`: closes the agent's Telegram thread; with a turn queued or running, once it has replied
//   closeIdleTopicThreads  the sweep: a `telegram` thread idle 45 min closes → `thread.close` (the recap card)
//
// Idempotent: the turn is a run (runStep), so a re-run after the reply was produced reuses it, and the agent's
// effecting tools are keyed on that run's trigger (gate/mcp.ts, D-277); a re-run finds the reply stored and stops; a
// turn for an older message stops when a newer owner message is there (that message's job answers both). Messages are
// never refused while the agent answers (D-317): a newer message's turn waits for the running one (its job is deferred),
// and each reply is placed right after the message it answers, so replies never cross.
// Live view and Stop (D-434): while a turn runs, its text blocks and tool calls go to the port's live view
// (orch/turnlive.ts) for the cockpit; the owner's Stop aborts the turn's signal, which kills its session. A stopped turn
// is recorded on its run (runs.error `stopped`), answered "Stopped" and its job ends done: never retried, never re-run
// after a restart (§9.8), as a turn a halt killed.
// A Telegram thread's times all come from the injected clock (gate.now): the owner's message, the agent's reply, the
// thread's opening and the idle checks (the dev sim clock and the replay harness move it).

import { z } from 'zod';
import type { Db, Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import { DEFAULT_MODE, isMode, redoInstruction, validateReply } from '../core/modes.js';
import { isClaudeLane, LANES, type ClaudeLane, type Lane } from '../core/lanes.js';
import { l0Directives } from '../gate/claims.js';
import { closeSession, isHalted, openSession, type GateDeps } from '../gate/gateway.js';
import { exhaustedText, type LanePicker } from '../llmproxy/picker.js';
import { StepError } from '../runner/engine.js';
import { DeferJobError, enqueue, PermanentJobError, type TaskName } from './jobs.js';
import type { OwnerTurnPort, RecapStep } from './ports.js';
import { enqueueKnowledgeCommit } from './knowledge.js';
import { localDate, threadPack } from './pack.js';
import { turnRecall } from './recall.js';
import { haltedActivation, loadOwnerSettings, runStep } from './support.js';
import { appendMessage, enqueueThreadClose, openThread } from './threads.js';
import { partsSeed, readParts, rollOver, rolloverDue, rolloverRatio, threadContext } from './rollover.js';


export interface OwnerTurnDeps {
  sql: Sql;
  gate: GateDeps;
  ownerTurn?: OwnerTurnPort | undefined;
  /** The lane picker (D-293); absent: every turn runs on the default plan. */
  picker?: LanePicker | null | undefined;
  /** The knowledge repository the main agent's frozen pack is read from (orch/pack.ts); absent: the database part only. */
  knowledgeDir?: string | null | undefined;
  /** The recap step: a rollover's part note (orch/rollover.ts, D-345); absent: a rollover keeps the turns whole. */
  recap?: RecapStep | undefined;
  log?: import('../core/log.js').Logger | undefined;
}

/**
 * The domain of the owner's conversations with an agent that has no project (the main agent, D-325): a real one when
 * the instance ingests a real source (memory_search then reads all real memory, D-240), the first active one, else the
 * synthetic world (dev, tests).
 */
export async function ownerConversationDomain(sql: Db): Promise<string> {
  const [r] = await sql<{ domain: string }[]>`
    SELECT domain FROM sources WHERE status = 'active' AND domain <> 'synthetic' ORDER BY domain DESC LIMIT 1`;
  return r?.domain ?? 'synthetic';
}

/**
 * Opens a cockpit conversation with a project's Lead (`projectName`) or with an agent session that has no repository
 * (`agentId`, `main`).
 */
export async function openAppThread(sql: Sql, gate: GateDeps, input: { projectName?: string; agentId?: string; mode?: string })
  : Promise<{ ok: true; threadId: string } | { ok: false; reason: string }> {
  const mode = input.mode && isMode(input.mode) ? input.mode : DEFAULT_MODE;
  if (input.agentId !== undefined && !input.agentId.startsWith('pl:')) {
    const agentId = input.agentId;
    const [agent] = await sql<{ status: string; runtime: string }[]>`SELECT status, runtime FROM agents WHERE id = ${agentId}`;
    if (agent?.status !== 'active' || agent.runtime !== 'agent') return { ok: false, reason: 'no_agent' };
    if (await isHalted(sql, gate)) return { ok: false, reason: 'halted' };
    const domain = await ownerConversationDomain(sql);
    const presence = await openSession(sql, gate, { agentId, domain, originChannel: 'web', priority: 'owner' });
    const threadId = await openThread(sql, { agentId, surface: 'app', mode, domain, projectId: null });
    await sql`UPDATE threads SET session_id = ${presence.id} WHERE id = ${threadId}`;
    return { ok: true, threadId };
  }
  const projectName = input.projectName ?? input.agentId?.slice('pl:'.length) ?? '';
  const [p] = await sql<{ id: string; domain: string | null; repo: string | null }[]>`
    SELECT e.id, e.attrs->>'domain' AS domain, e.attrs->>'repo' AS repo
    FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
    WHERE a.alias_kind = 'project' AND a.value = ${projectName} AND e.kind = 'project' AND e.status = 'active'`;
  if (!p) return { ok: false, reason: 'no_project' };
  if (!p.repo) return { ok: false, reason: 'no_repo' };
  const agentId = `pl:${projectName}`;
  const [agent] = await sql<{ status: string }[]>`SELECT status FROM agents WHERE id = ${agentId}`;
  if (agent?.status !== 'active') return { ok: false, reason: 'no_lead' };
  if (await isHalted(sql, gate)) return { ok: false, reason: 'halted' };
  const domain = p.domain ?? 'synthetic';
  const presence = await openSession(sql, gate, { agentId, domain, originChannel: 'web', priority: 'owner' });
  const threadId = await openThread(sql, { agentId, surface: 'app', mode, domain, projectId: p.id });
  await sql`UPDATE threads SET session_id = ${presence.id} WHERE id = ${threadId}`;
  return { ok: true, threadId };
}

export interface AppThreadState {
  id: string;
  agent_id: string;
  surface: string;
  mode: string;
  domain: string;
  project_id: string | null;
  closed_at: Date | null;
  session_id: string | null;
  /** The conversation's resumable engine session (§5.5), or null. */
  engine_session_id: string | null;
  /** The lane that session lives on (plan L9): it is resumed only there; null before the pool (plan A's). */
  engine_lane: Lane | null;
  /** The presence session is still live (one closed or revoked ends the thread on the next read; no expiry, D-317). */
  live: boolean;
  /** The part notes of a thread that rolled over (orch/rollover.ts, D-345), oldest first, as stored. */
  parts: unknown;
}

export async function appThread(sql: Sql, threadId: string, _now?: Date): Promise<AppThreadState | null> {
  const [t] = await sql<AppThreadState[]>`
    SELECT t.id, t.agent_id, t.surface, t.mode, t.domain, t.project_id, t.closed_at, t.session_id, t.engine_session_id, t.engine_lane,
           t.parts, coalesce(s.closed_at IS NULL AND s.revoked_at IS NULL, false) AS live
    FROM threads t LEFT JOIN sessions s ON s.id = t.session_id WHERE t.id = ${threadId}`;
  return t ?? null;
}

/** The owner's message in an open cockpit thread, and the job that answers it. */
export async function postOwnerMessage(sql: Sql, threadId: string, input: { text: string; mode?: string | null; now: Date })
  : Promise<{ ok: true; messageId: string } | { ok: false; reason: string }> {
  const text = input.text.trim();
  if (text === '') return { ok: false, reason: 'empty' };
  const t = await appThread(sql, threadId, input.now);
  if (!t || t.surface !== 'app') return { ok: false, reason: 'not_found' };
  if (t.closed_at !== null) return { ok: false, reason: 'closed' };
  if (!t.live) {
    await endAppThread(sql, threadId);
    return { ok: false, reason: 'closed' };
  }
  const mode = input.mode && isMode(input.mode) ? input.mode : t.mode;
  // Never refused while the agent answers (D-317): the message and its job are written under the thread's row lock in
  // one transaction; its turn waits for the running one (leadTurnStage).
  return sql.begin(async (tx) => {
    const [row] = await tx<{ closed: boolean }[]>`SELECT closed_at IS NOT NULL AS closed FROM threads WHERE id = ${threadId} FOR UPDATE`;
    if (!row || row.closed) return { ok: false as const, reason: 'closed' };
    await tx`UPDATE threads SET mode = ${mode} WHERE id = ${threadId}`;
    const [m] = await tx<{ id: string }[]>`
      INSERT INTO messages (thread_id, seq, author, text, mode, at)
      VALUES (${threadId}, (SELECT coalesce(max(seq), 0) + 1 FROM messages WHERE thread_id = ${threadId}), 'owner', ${text},
              ${mode}, ${input.now}) RETURNING id`;
    if (!m) throw new Error('message insert failed');
    await enqueue(tx, 'lead.turn', { thread_id: threadId, message_id: m.id }, { jobKey: `thread:${threadId}:turn:${m.id}`, maxAttempts: 2 });
    return { ok: true as const, messageId: m.id };
  });
}

/** Ends a cockpit conversation: the presence session closes and `thread.close` makes the recap card. */
export async function endAppThread(sql: Sql, threadId: string): Promise<void> {
  const [t] = await sql<{ session_id: string | null }[]>`SELECT session_id FROM threads WHERE id = ${threadId} AND surface = 'app'`;
  if (!t) return;
  if (t.session_id) await closeSession(sql, t.session_id);
  await enqueueThreadClose(sql, threadId);
}

/** A Telegram conversation closes after this long without a message (§5.5). */
export const TOPIC_THREAD_IDLE_MS = 45 * 60_000;

/** Where a Telegram turn is answered: the chat, the forum topic (null: General or a private chat), the owner's message. */
export const TelegramTarget = z.strictObject({ chat_id: z.number().int(), topic_id: z.number().int().positive().nullable(),
  message_id: z.number().int().positive() });
export type TelegramTarget = z.infer<typeof TelegramTarget>;

/**
 * The owner's message to an agent in Telegram (its topic; the main agent outside any topic). One open `telegram` thread per
 * agent: reused while it is active, closed (recap) and replaced once idle for 45 min, or once `/done` asked to close it
 * after its running turn. A message while the agent is still answering is queued, never refused (D-317).
 */
export async function postTopicMessage(sql: Sql, gate: GateDeps, input: { agentId: string; text: string; now: Date;
  telegram: TelegramTarget }): Promise<{ ok: true; threadId: string; messageId: string } | { ok: false; reason: string }> {
  const text = input.text.trim();
  if (text === '') return { ok: false, reason: 'empty' };
  const agentId = input.agentId;
  const [agent] = await sql<{ status: string; runtime: string; mode: string | null; scope: string | null }[]>`
    SELECT status, runtime, def->>'default_mode' AS mode, def->>'scope' AS scope FROM agents WHERE id = ${agentId}`;
  if (agent?.status !== 'active' || agent.runtime !== 'agent') return { ok: false, reason: 'no_agent' };
  const projectName = agentId.startsWith('pl:') ? agentId.slice('pl:'.length) : null;
  let project: { id: string; domain: string } | null = null;
  if (projectName !== null) {
    const [p] = await sql<{ id: string; domain: string | null; repo: string | null }[]>`
      SELECT e.id, e.attrs->>'domain' AS domain, e.attrs->>'repo' AS repo
      FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
      WHERE a.alias_kind = 'project' AND a.value = ${projectName} AND e.kind = 'project' AND e.status = 'active'`;
    if (!p) return { ok: false, reason: 'no_project' };
    if (!p.repo) return { ok: false, reason: 'no_repo' };
    project = { id: p.id, domain: p.domain ?? 'synthetic' };
  }
  if (await isHalted(sql, gate)) return { ok: false, reason: 'halted' };
  const domain = project?.domain ?? await ownerConversationDomain(sql);
  const mode = agent.mode && isMode(agent.mode) ? agent.mode : DEFAULT_MODE;
  return sql.begin(async (tx) => {
    // One open thread per agent: two messages at once must not open two.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`telegram-thread:${agentId}`}))`;
    // A thread `/done` is closing (its close job waits for its turns) takes no new message: a new thread does.
    const [open] = await tx<{ id: string; last: Date }[]>`
      SELECT t.id, greatest(t.opened_at, coalesce((SELECT max(m.at) FROM messages m WHERE m.thread_id = t.id), t.opened_at)) AS last
      FROM threads t WHERE t.agent_id = ${agentId} AND t.surface = 'telegram' AND t.closed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.job_key = 'thread:' || t.id::text || ':close' AND j.status IN ('queued', 'running'))
      ORDER BY t.opened_at DESC LIMIT 1 FOR UPDATE OF t`;
    let threadId = open?.id ?? null;
    if (open && threadId !== null) {
      if (input.now.getTime() - open.last.getTime() >= TOPIC_THREAD_IDLE_MS) {
        await enqueueThreadClose(tx, threadId);
        threadId = null;
      }
    }
    if (threadId === null) {
      threadId = await openThread(tx, { agentId, surface: 'telegram', mode, domain, projectId: project?.id ?? null,
        scope: project === null ? agent.scope : null, openedAt: input.now });
    }
    const [m] = await tx<{ id: string }[]>`
      INSERT INTO messages (thread_id, seq, author, text, mode, at)
      VALUES (${threadId}, (SELECT coalesce(max(seq), 0) + 1 FROM messages WHERE thread_id = ${threadId}), 'owner', ${text},
              ${mode}, ${input.now}) RETURNING id`;
    if (!m) throw new Error('message insert failed');
    await enqueue(tx, 'lead.turn', { thread_id: threadId, message_id: m.id, telegram: input.telegram },
      { jobKey: `thread:${threadId}:turn:${m.id}`, maxAttempts: 2 });
    return { ok: true as const, threadId, messageId: m.id };
  });
}

/**
 * Closes the agent's open Telegram conversation (`/done` in its topic): `none` when none is open. With a turn queued or
 * running it is never refused (D-317): `after_turn`, the close job is queued now and waits for the turns
 * (threadCloseReady), so their replies land and the recap has them; a new message meanwhile opens a new thread. Under
 * the same lock as postTopicMessage.
 */
export async function endTopicThread(sql: Sql, agentId: string): Promise<'ended' | 'none' | 'after_turn'> {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`telegram-thread:${agentId}`}))`;
    const rows = await tx<{ id: string; busy: boolean }[]>`
      SELECT t.id, EXISTS (SELECT 1 FROM jobs j WHERE j.task = 'lead.turn' AND j.payload->>'thread_id' = t.id::text
                           AND j.status IN ('queued', 'running')) AS busy
      FROM threads t WHERE t.agent_id = ${agentId} AND t.surface = 'telegram' AND t.closed_at IS NULL FOR UPDATE OF t`;
    if (rows.length === 0) return 'none' as const;
    for (const r of rows) {
      if (r.busy) await enqueue(tx, 'thread.close', { thread_id: r.id }, { jobKey: `thread:${r.id}:close` });
      else await enqueueThreadClose(tx, r.id);
    }
    return rows.some((r) => r.busy) ? 'after_turn' as const : 'ended' as const;
  });
}

/**
 * The `thread.close` job's guard (D-317): a thread whose owner turns are still queued or running is closed after them,
 * so a `/done` sent while the agent answers keeps the reply. Throws DeferJobError until then.
 */
export async function threadCloseReady(sql: Db, threadId: string): Promise<void> {
  const [busy] = await sql`
    SELECT 1 FROM jobs j JOIN threads t ON t.id = ${threadId}
    WHERE j.task = 'lead.turn' AND j.payload->>'thread_id' = ${threadId} AND j.status IN ('queued', 'running')
      AND t.closed_at IS NULL LIMIT 1`;
  if (busy) throw new DeferJobError('the thread still has an owner turn to answer', 2_000);
}

/** The sweep: Telegram conversations idle for 45 min (and no turn running) close, which makes their recap. */
export async function closeIdleTopicThreads(sql: Sql, now: Date): Promise<number> {
  const idle = await sql<{ id: string }[]>`
    SELECT t.id FROM threads t
    WHERE t.surface = 'telegram' AND t.closed_at IS NULL
      AND greatest(t.opened_at, coalesce((SELECT max(m.at) FROM messages m WHERE m.thread_id = t.id), t.opened_at))
          <= ${new Date(now.getTime() - TOPIC_THREAD_IDLE_MS)}
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.task = 'lead.turn' AND j.payload->>'thread_id' = t.id::text
                      AND j.status IN ('queued', 'running'))`;
  for (const t of idle) await enqueueThreadClose(sql, t.id);
  return idle.length;
}

const TurnOutput = z.object({ text: z.string(), engine_session_id: z.uuid().nullable(),
  /** The lane engine_session_id lives on (absent in outputs stored before the pool). */
  engine_lane: z.enum(LANES).nullable().optional(),
  /** The files the turn's edits named (D-342): committed with the reply; absent in outputs stored before it. */
  touched: z.array(z.string()).optional(),
  /** How many times the engine compacted the context during the turn (D-345); absent: none. */
  compactions: z.number().int().min(1).optional() });

/**
 * Whether a thread's engine session may be resumed on this turn's lane (plan L9): only on the lane it lives on. A
 * session from before the pool (no lane) lived on plan A. Without a pick (no picker) the turn resumes as before.
 */
export function resumableOn(threadLane: Lane | null, lane: ClaudeLane | undefined): boolean {
  return lane === undefined || (threadLane ?? 'claude-a') === lane;
}

/** `runs.error` of an owner turn the owner stopped (D-434): its activation is never run again. */
export const STOPPED_RUN = 'stopped';

/** The reply sbrain writes for a stopped turn (D-434). */
export const STOPPED_REPLY = 'Stopped. What I had already done stays done; nothing restarts on its own. Send it again if you still want it.';

/** The failure of a turn the owner stopped: runStep records its name, STOPPED_RUN, as the run's error. */
class TurnStoppedError extends Error {
  override readonly name = STOPPED_RUN;
  constructor() {
    super('stopped by the owner');
  }
}

/** Whether the owner's turn on `messageId` was stopped by the owner and never succeeded since. */
async function stoppedActivation(sql: Db, agent: string, messageId: string): Promise<boolean> {
  const rows = await sql<{ status: string; error: string | null }[]>`
    SELECT status, error FROM runs WHERE agent_id = ${agent} AND trigger_kind = 'message' AND trigger_ref = ${messageId}`;
  return !rows.some((r) => r.status === 'ok') && rows.some((r) => r.status === 'failed' && r.error === STOPPED_RUN);
}

/** The owner's reply when Anthropic refuses every Claude lane for their turn (plan L7, D-316): nothing ran, and when it can. */
export function noLaneReply(until: Date | null, timeZone: string): string {
  return 'Anthropic refuses every configured Claude lane right now (both plans, and the Console key if there is one; '
    + `${exhaustedText(until, timeZone)}). Nothing ran; send it again then.`;
}

/**
 * The `lead.turn` job: the model run only. `telegram`: where to answer a Telegram turn; the reply is stored with its
 * `telegram.reply` job in one transaction, and that job pushes it (at least once, retried on its own; D-280).
 */
export async function leadTurnStage(deps: OwnerTurnDeps, threadId: string, messageId: string, telegram: TelegramTarget | null = null)
  : Promise<void> {
  const { sql } = deps;
  const port = deps.ownerTurn;
  if (!port) throw new PermanentJobError('no owner-turn runner in this process');
  const now = deps.gate.now?.() ?? new Date();
  const t = await appThread(sql, threadId, now);
  if (!t || (t.surface !== 'app' && t.surface !== 'telegram')) throw new PermanentJobError('thread not found');
  const msgs = await sql<{ id: string; at: Date; seq: number; author: 'owner' | 'agent'; text: string; mode: string | null }[]>`
    SELECT id, at, seq, author, text, mode FROM messages WHERE thread_id = ${threadId} ORDER BY seq`;
  const at = msgs.findIndex((m) => m.id === messageId);
  const msg = msgs[at];
  if (!msg || msg.author !== 'owner') throw new PermanentJobError('message not found');
  const after = msgs.slice(at + 1);
  if (after.length > 0) {
    // Answered already (or a newer owner message's job answers both). A Telegram reply stored without its push job (a
    // reply written before D-280) gets one.
    if (telegram !== null && after[0]?.author === 'agent' && !(await jobKeyUsed(sql, replyJobKey(threadId, messageId)))) {
      await enqueueReply(sql, threadId, messageId, telegram);
    }
    return;
  }
  if (t.closed_at !== null) return; // the owner ended the conversation first
  if (await isHalted(sql, deps.gate)) throw new PermanentJobError('halted');
  // A turn for an earlier message of this thread is running: this one waits for its reply (queued, D-317), then runs
  // with it in its history. The earlier turn never waits for this one (it stops at once: a newer message is there).
  const [earlier] = await sql`
    SELECT 1 FROM jobs j JOIN messages m ON m.id = (j.payload->>'message_id')::uuid
    WHERE j.task = 'lead.turn' AND j.payload->>'thread_id' = ${threadId} AND j.status = 'running' AND m.seq < ${msg.seq} LIMIT 1`;
  if (earlier) throw new DeferJobError('an earlier owner turn of this thread is still running', 2_000);

  const card = port.loadMode(msg.mode ?? t.mode);
  /** A reply written by sbrain itself (nothing ran), stored and pushed where the owner wrote. */
  const plainReply = async (text: string): Promise<void> => {
    await appendMessage(sql, threadId, { author: 'agent', text, mode: card.id, at: deps.gate.now?.() ?? new Date(), afterSeq: msg.seq },
      telegram === null ? undefined : async (tx) => { await enqueueReply(tx, threadId, messageId, telegram); });
    if (telegram === null) {
      await port.replied?.({ threadId, agentId: t.agent_id, text, telegram: null })
        .catch((err: unknown) => deps.log?.warn('reply push failed', { thread: threadId, error: err instanceof Error ? err.name : 'Error' }));
    }
  };
  // A turn a halt killed is not run again after the resume: its session had full tools, and its shell, git and web
  // effects would repeat (ACTIONS §9.8; D-284 (3)). The owner gets a reply saying so, where they wrote.
  if (await haltedActivation(sql, t.agent_id, 'message', messageId)) {
    await plainReply('Stopped by the halt before I finished; nothing restarts on its own. Send it again if you still want it.');
    return;
  }
  // Nor one the owner stopped (D-434), after a crash or a worker restart between the stop and its reply: its run says so.
  if (await stoppedActivation(sql, t.agent_id, messageId)) {
    await plainReply(STOPPED_REPLY);
    return;
  }
  // The turn's live view and Stop (orch/turnlive.ts): from here to the stored reply, which `done` then follows.
  const live = port.live?.start(threadId) ?? null;
  const stopped = (): boolean => live?.signal.aborted === true; // read at each use: the owner stops at any time
  try {
    // Rollover (D-345): past the owner's ratio of the window at the thread's last turn, the turns since the previous part
    // become a part note and this turn starts a fresh session seeded with the parts and the later turns. Only a session
    // that would be resumed, and only with turns to fold. A re-run of this turn finds its part (keyed on the message).
    let parts = readParts(t.parts);
    let threadSession = t.engine_session_id;
    let rolled: { n: number; tokens: number; window: number } | null = null;
    if (threadSession !== null && !parts.some((p) => p.message === messageId)) {
      const since = msgs.slice(0, at).filter((m) => m.seq > partsSeed(parts).uptoSeq);
      const ctx = since.length > 0 ? await threadContext(sql, threadId, t.agent_id, messageId) : null;
      if (ctx !== null && rolloverDue(ctx, await rolloverRatio(sql))) {
        const [p] = t.project_id === null ? [] : await sql<{ name: string }[]>`SELECT name FROM entities WHERE id = ${t.project_id}`;
        parts = await rollOver({ sql, gate: deps.gate, picker: deps.picker, log: deps.log, recap: deps.recap,
          now: () => deps.gate.now?.() ?? new Date() },
        { threadId, agentId: t.agent_id, project: p?.name ?? null, domain: t.domain, mode: msg.mode ?? t.mode, messageId,
          since: since.map((m) => ({ seq: m.seq, author: m.author, text: m.text })), ctx });
        threadSession = null;
        rolled = { n: parts.length, tokens: ctx.tokens, window: ctx.window };
        deps.log?.info('owner thread rolled over', { thread: threadId, part: parts.length, tokens: ctx.tokens, window: ctx.window });
      }
    }
    const directives = (await l0Directives(sql, { domain: t.domain, projectId: t.project_id })).map((d) => d.text);
    // The thread's frozen pack (D-338, D-339): built at its first turn, the stored bytes after (a re-run, a `/mode` switch).
    // Built here, before the run's row, so a failure is a job retry.
    const { timeZone } = await loadOwnerSettings(sql, deps);
    // A new local day starts a fresh engine transcript. The actual dialogue and part
    // notes are still seeded, but yesterday's automatic observations no longer ride along.
    const previous = msgs[at - 1];
    if (t.agent_id === 'main' && previous && localDate(previous.at, timeZone) !== localDate(now, timeZone)) threadSession = null;
    const pack = await threadPack({ sql, knowledgeDir: deps.knowledgeDir, now, timeZone },
      threadId);
    // Recall on the owner's message (D-341): memory the thread has not seen yet (not in its pack, not recalled on an
    // earlier turn), after the live tail. Code only, before the run's row like the pack.
    const recall = await turnRecall(sql, { threadId, agentId: t.agent_id, domain: t.domain, messageId, text: msg.text,
      pack: pack.items, clock: { now, zone: timeZone } });
    // The conversation so far (D-319): after the last part, whose note stands for the turns before it (D-345).
    const seed = partsSeed(parts);
    const history = msgs.slice(0, at).filter((m) => m.seq > seed.uptoSeq).map((m) => ({ author: m.author, text: m.text }));
    // Stopped before the session started (during the rollover or the pack): nothing ran, the owner is told.
    if (stopped()) {
      await plainReply(STOPPED_REPLY);
      return;
    }
    // One run per owner message (agent, `message`, its id): its output is reused by a re-run, and its trigger keys the
    // agent's effecting tools (D-277). The session is the run's: origin `web` (`telegram` for a topic turn), priority
    // `owner`, closed after the turn. Its lane (plan L7, L9; D-293): the lead ladder (a plan, then the API lane), the
    // thread's own lane kept while it is eligible; with every lane refused by Anthropic the owner is told and nothing runs.
    let out: z.infer<typeof TurnOutput>;
    try {
      out = TurnOutput.parse(await runStep(deps, { agent: t.agent_id, runtime: 'agent', triggerKind: 'message', triggerRef: messageId,
        treeId: messageId, domain: t.domain,
        originChannel: t.surface === 'telegram' ? 'telegram' : 'web', priority: 'owner',
        crashAt: null, manifest: { thread: threadId, message: messageId, mode: card.id, history: history.length,
          pack_hash: pack.hash, pack: pack.items, recalled: recall.ids, parts: parts.length,
          ...(rolled !== null ? { rollover: rolled } : {}) },
        pick: { route: 'lead', harness: 'claude', prefer: t.engine_lane, onExhausted: 'throw' } },
      async (auth) => {
        const lane = isClaudeLane(auth.lane) ? auth.lane : undefined;
        // The thread's engine session is resumed only on its own lane; on another, a fresh session is seeded with the
        // conversation so far (harness/session.ts), never a resume across lanes (L9).
        // A lane switch starts fresh with the same seed as a rollover, and writes no part (D-345).
        let engineSessionId = resumableOn(t.engine_lane, lane) ? threadSession : null;
        const base = { threadId, agentId: t.agent_id, projectId: t.project_id, domain: t.domain, sessionToken: auth.sessionToken,
          history, parts: seed.notes, message: msg.text, mode: card, directives, pack: { text: pack.text, hash: pack.hash }, recalled: recall.block, freshRecall: recall.freshBlock ?? recall.block,
          ...(lane ? { lane } : {}) };
        const touched = new Set<string>();
        let compactions = 0;
        // The owner's Stop kills the session (the signal) and fails the turn as `stopped`: runStep records it on the run
        // (runs.error), so neither this job's retry nor a later attempt runs it again (§9.8, D-434).
        const ask = async (redo: string | null): Promise<string> => {
          if (stopped()) throw new TurnStoppedError();
          let r: Awaited<ReturnType<OwnerTurnPort['turn']>>;
          try {
            r = await port.turn({ ...base, redo, engineSessionId, ...(live ? { signal: live.signal, onEvent: live.emit } : {}) });
          } catch (err) {
            if (stopped()) throw new TurnStoppedError();
            throw err;
          }
          if (r.engineSessionId !== undefined && r.engineSessionId !== null) engineSessionId = r.engineSessionId;
          if (r.usage) auth.onUsage?.(r.usage);
          for (const p of r.touched ?? []) touched.add(p);
          compactions += r.compactions ?? 0;
          return r.text;
        };
        let text = await ask(null);
        const problems = validateReply(card, text);
        if (problems.length > 0) {
          text = await ask(redoInstruction(card, problems));
          const still = validateReply(card, text);
          if (still.length > 0) deps.log?.warn('reply still breaks the mode card', { thread: threadId, mode: card.id, problems: still.length });
        }
        return { text, engine_session_id: engineSessionId, engine_lane: lane ?? t.engine_lane,
          ...(touched.size > 0 ? { touched: [...touched] } : {}), ...(compactions > 0 ? { compactions } : {}) };
      }, (o) => TurnOutput.parse(o) as unknown as JsonObject));
    } catch (err) {
      // Stopped by the owner (D-434): the job ends done with this reply, never retried (§9.8).
      if (err instanceof TurnStoppedError) {
        deps.log?.info('owner turn stopped by the owner', { thread: threadId });
        await plainReply(STOPPED_REPLY);
        return;
      }
      if (!(err instanceof StepError && err.code === 'exhausted')) throw err;
      deps.log?.info('owner turn: no lane has room', { thread: threadId, until: err.until?.toISOString() ?? null });
      await plainReply(noLaneReply(err.until, deps.gate.timeZone));
      return;
    }
    // The engine compacted the context anyway (D-345): logged, and counted in the run's manifest.
    if (out.compactions !== undefined) {
      deps.log?.warn('the engine compacted an owner thread\'s session', { thread: threadId, compactions: out.compactions });
      await sql`UPDATE runs SET context_manifest = context_manifest || ${sql.json({ compactions: out.compactions })}
                WHERE agent_id = ${t.agent_id} AND trigger_kind = 'message' AND trigger_ref = ${messageId} AND status = 'ok'`;
    }
    // A re-run after a crash here finds the reply and stops above. The thread is pinned to the lane its session lives on.
    if (out.engine_session_id !== null) {
      await sql`UPDATE threads SET engine_session_id = ${out.engine_session_id}, engine_lane = ${out.engine_lane ?? null}
                WHERE id = ${threadId}`;
    }
    const text = out.text;
    // Stamped on the injected clock, like the owner's message, so the idle checks compare one clock (not the DB's).
    // Right after the owner's message, before any message queued while the agent answered (D-317). The knowledge files
    // the turn edited are committed by a job enqueued with the reply (D-342).
    await appendMessage(sql, threadId, { author: 'agent', text, mode: card.id, at: deps.gate.now?.() ?? new Date(), afterSeq: msg.seq },
      async (tx) => {
        await enqueueKnowledgeCommit(tx, deps.knowledgeDir, out.touched, `turn:${messageId}`, `thread ${threadId} turn ${msg.seq}`);
        if (telegram !== null) await enqueueReply(tx, threadId, messageId, telegram);
      });
    if (telegram !== null) return; // the telegram.reply job pushes it
    try {
      await port.replied?.({ threadId, agentId: t.agent_id, text, telegram: null });
    } catch (err) {
      deps.log?.warn('reply push failed', { thread: threadId, error: err instanceof Error ? err.name : 'Error' });
    }
  } finally {
    live?.end();
  }
}

/**
 * Attempts of a `telegram.reply` job: with the worker's backoff (doubling, capped at 5 min) about 8 hours of a Telegram
 * outage [ASSUMPTION: 100].
 */
export const TELEGRAM_REPLY_ATTEMPTS = 100;
const REPLY_TASK: TaskName = 'telegram.reply';

function replyJobKey(threadId: string, messageId: string): string {
  return `thread:${threadId}:reply:${messageId}`;
}

async function enqueueReply(sql: Db, threadId: string, messageId: string, telegram: TelegramTarget): Promise<void> {
  await enqueue(sql, REPLY_TASK, { thread_id: threadId, message_id: messageId, telegram },
    { jobKey: replyJobKey(threadId, messageId), maxAttempts: TELEGRAM_REPLY_ATTEMPTS });
}

/** A job with this key exists in any state (job_key is unique only among pending jobs). */
async function jobKeyUsed(sql: Db, key: string): Promise<boolean> {
  return (await sql`SELECT 1 FROM jobs WHERE job_key = ${key} LIMIT 1`).length > 0;
}

/**
 * The `telegram.reply` job: the reply stored after the owner's message goes where they wrote. A failure throws, so the
 * job retries; a crash after the send and before the job completes sends it again (the cockpit's resend rule: at least
 * once, never lost silently). Exempt from the notifier at any age, after a retry or a halt (INTERFACE §11, D-280).
 */
export async function telegramReplyStage(deps: OwnerTurnDeps, threadId: string, messageId: string, telegram: TelegramTarget)
  : Promise<void> {
  const port = deps.ownerTurn;
  if (!port?.replied) throw new PermanentJobError('no Telegram cockpit in this process to answer in');
  const [r] = await deps.sql<{ agent_id: string; author: string | null; text: string | null }[]>`
    SELECT t.agent_id, a.author, a.text
    FROM messages m JOIN threads t ON t.id = m.thread_id
    LEFT JOIN messages a ON a.thread_id = m.thread_id AND a.seq = m.seq + 1
    WHERE m.id = ${messageId} AND m.thread_id = ${threadId} AND m.author = 'owner'`;
  if (!r) throw new PermanentJobError('message not found');
  if (r.author !== 'agent' || r.text === null) throw new PermanentJobError('no reply stored');
  try {
    await port.replied({ threadId, agentId: r.agent_id, text: r.text, telegram });
  } catch (err) {
    deps.log?.warn('telegram reply failed', { thread: threadId, error: err instanceof Error ? err.name : 'Error' });
    throw err;
  }
}
