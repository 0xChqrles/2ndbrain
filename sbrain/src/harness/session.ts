// One turn of an agent session that resumes its engine session (ARCHITECTURE §5.5; plan A7, D-277): the CoS (and any
// agent without a repository) in an owner conversation. Claude Code keeps the transcript under its config directory,
// keyed by the session id and the working directory; the thread stores the id (threads.engine_session_id), and each
// activation runs `claude -p --resume <id>` with only the owner's new message. Without an id, or when the resume fails
// before doing anything (the transcript is gone: another host, a cleaned config dir), a fresh session under a new id is
// seeded with the conversation so far (D-278). A resume that failed after a tool call is not re-run (its direct effects
// would repeat), nor one that timed out, was aborted, or ran into a halt: the halt watcher kills the turn's whole
// process tree (claude.ts runHeadless), and no fallback process starts while halted.

import { randomUUID } from 'node:crypto';
import type { ClaudeCliEngine } from './claude.js';
import type { LeadMode } from './prompt.js';
import { runLeadTurn, type LeadTurnResult } from './turn.js';

export interface AgentTurnInput {
  sessionToken: string;
  mcpUrl: string;
  /** The agent's working directory (core/agents.ts agentWorkdir); the same on every turn, or resume finds nothing. */
  cwd: string;
  systemAppend: string;
  mode: LeadMode;
  timeoutMs: number;
  /** The engine session to resume, or null for the conversation's first turn. */
  engineSessionId: string | null;
  /** `resume`: the new message alone (the session holds the rest); `fresh`: the conversation so far, then the message. */
  prompts: { resume: string; fresh: string };
  signal?: AbortSignal;
  /** Whether sbrain is halted now (the halt watcher's view: the sentinel, no DB); checked before a fallback run. */
  halted?: () => boolean;
}

export type AgentTurnResult = LeadTurnResult & { engineSessionId: string | null; resumed: boolean };

export async function runAgentTurn(engine: ClaudeCliEngine, i: AgentTurnInput): Promise<AgentTurnResult> {
  const base = { sessionToken: i.sessionToken, mcpUrl: i.mcpUrl, cwd: i.cwd, systemAppend: i.systemAppend, mode: i.mode,
    timeoutMs: i.timeoutMs, ...(i.signal ? { signal: i.signal } : {}) };
  if (i.engineSessionId !== null) {
    const r = await runLeadTurn(engine, { ...base, prompt: i.prompts.resume, session: { id: i.engineSessionId, resume: true } });
    // Only a resume that did nothing is a lost transcript; a timeout, an abort, a halt or a run that acted gets no second run.
    const lost = !r.ok && r.reason !== 'timeout' && r.toolCalls.length === 0 && i.signal?.aborted !== true && i.halted?.() !== true;
    if (!lost) return { ...r, engineSessionId: i.engineSessionId, resumed: true };
  }
  const id = randomUUID();
  const r = await runLeadTurn(engine, { ...base, prompt: i.prompts.fresh, session: { id, resume: false } });
  return { ...r, engineSessionId: r.ok ? id : i.engineSessionId, resumed: false };
}
