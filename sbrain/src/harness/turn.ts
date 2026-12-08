// One owner chat turn with a Project Lead (`sbrain chat`, M2 S-chat; ARCHITECTURE.md §5.5–5.6): a headless Claude
// Code activation with full tools in the Lead's worktree, the same flags and env as any headless session (one `leadProcess`
// option object, §5.6), the conversation so far in the prompt, and the final assistant text read from the stream-json
// `result` line. A one-off session of the Claude driver (./claude-driver.ts, plan M1): the CLI names it, nobody
// resumes it. Halt kills its whole process tree.

import { claudeDriver } from './claude-driver.js';
import type { ClaudeCliEngine } from './claude.js';
import { runOneTurn, type DriverTurnResult } from './driver.js';
import type { LeadMode } from './prompt.js';

export interface LeadTurnInput {
  sessionToken: string;
  mcpUrl: string;
  /** The Lead's worktree, the session's cwd. */
  cwd: string;
  systemAppend: string;
  prompt: string;
  /** quick → Opus, thorough → Fable at high effort (§4.2, D-237). */
  mode: LeadMode;
  /** No progress for this long: the turn is reaped as hung (D-317); absent: no timer. */
  idleMs?: number | undefined;
  signal?: AbortSignal;
}

/** `usage`: the run's usage as Claude Code reported it (runs.tokens, D-293); absent when it reported none. */
export type LeadTurnResult = DriverTurnResult;

export async function runLeadTurn(engine: ClaudeCliEngine, i: LeadTurnInput): Promise<LeadTurnResult> {
  const { engineSessionId: _none, ...r } = await runOneTurn(claudeDriver(engine), { start: { kind: 'once' }, sessionToken: i.sessionToken,
    mcpUrl: i.mcpUrl, cwd: i.cwd, mode: i.mode, systemAppend: i.systemAppend }, i.prompt, { idleMs: i.idleMs, signal: i.signal });
  return r;
}
