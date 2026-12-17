// One turn of an agent session that resumes its engine session (ARCHITECTURE §5.5; plan A7, D-277): the main agent (and any
// agent without a repository) in an owner conversation, through a CodingAgentDriver (./driver.ts, plan M1). Claude Code
// keeps the transcript under its config directory, keyed by the session id and the working directory; the thread
// stores the id (threads.engine_session_id), and each activation resumes it with only the owner's new message. Without
// an id, or when the resume fails before doing anything (the transcript is gone: another host, a cleaned config dir),
// a fresh session under a new id is seeded with the conversation so far (D-278). A resume that failed after a tool call
// is not re-run (its direct effects would repeat), nor one that timed out, was aborted, or ran into a halt: the halt
// watcher kills the turn's whole process tree (claude.ts runHeadless), and no fallback process starts while halted.

import { runOneTurn, type CodingAgentDriver, type DriverEvent, type DriverTurnResult } from './driver.js';
import type { LeadMode } from './prompt.js';

export interface AgentTurnInput {
  sessionToken: string;
  mcpUrl: string;
  /** The agent's working directory (core/agents.ts agentWorkdir); the same on every turn, or resume finds nothing. */
  cwd: string;
  systemAppend: string;
  /** Where the driver writes `systemAppend` (`<data>/packs/<thread id>.md`, D-338); absent: on argv. */
  systemAppendFile?: string;
  mode: LeadMode;
  /** No progress for this long: the turn is reaped as hung (D-317); absent: no timer. */
  idleMs?: number | undefined;
  /** The engine session to resume, or null for the conversation's first turn. */
  engineSessionId: string | null;
  /** `resume`: the new message alone (the session holds the rest); `fresh`: the conversation so far, then the message. */
  prompts: { resume: string; fresh: string };
  signal?: AbortSignal;
  /** The turn's events as they happen (the owner's live view, D-434). */
  onEvent?: (e: DriverEvent) => void;
  /** Whether sbrain is halted now (the halt watcher's view: the sentinel, no DB); checked before a fallback run. */
  halted?: () => boolean;
}

export type AgentTurnResult = DriverTurnResult & { engineSessionId: string | null; resumed: boolean };

export async function runAgentTurn(driver: CodingAgentDriver, i: AgentTurnInput): Promise<AgentTurnResult> {
  const open = { sessionToken: i.sessionToken, mcpUrl: i.mcpUrl, cwd: i.cwd, systemAppend: i.systemAppend, mode: i.mode,
    ...(i.systemAppendFile !== undefined ? { systemAppendFile: i.systemAppendFile } : {}) };
  const turn = { idleMs: i.idleMs, signal: i.signal, ...(i.onEvent ? { onEvent: i.onEvent } : {}) };
  if (i.engineSessionId !== null) {
    const r = await runOneTurn(driver, { ...open, start: { kind: 'resume', id: i.engineSessionId } }, i.prompts.resume, turn);
    // Only a resume that did nothing is a lost transcript; a timeout, an abort, a halt or a run that acted gets no second run.
    const lost = !r.ok && r.reason !== 'timeout' && r.toolCalls.length === 0 && i.signal?.aborted !== true && i.halted?.() !== true;
    if (!lost) return { ...r, engineSessionId: i.engineSessionId, resumed: true };
  }
  const r = await runOneTurn(driver, { ...open, start: { kind: 'fresh' } }, i.prompts.fresh, turn);
  return { ...r, engineSessionId: r.ok ? r.engineSessionId : i.engineSessionId, resumed: false };
}
