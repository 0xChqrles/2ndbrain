// One owner chat turn with a Project Lead (`sbrain chat`, M2 S-chat; ARCHITECTURE.md §5.5–5.6): a headless Claude
// Code activation with full tools in the Lead's worktree, the same flags and env as a consult (one `leadProcess`
// option object, §5.6), the conversation so far in the prompt (or `--resume` of the session when the caller keeps
// one), and the final assistant text read from the stream-json `result` line. Halt kills its whole process tree.

import { claudeSecrets } from '../core/lanes.js';
import { leadProcess, runHeadless, sessionUsage, type ClaudeCliEngine, type SessionUsage } from './claude.js';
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
  timeoutMs: number;
  /** Continuity (§5.5): start the Claude Code session under this id, or resume it. */
  session?: { id: string; resume?: boolean };
  signal?: AbortSignal;
}

/** `usage`: the run's usage as Claude Code reported it (runs.tokens, D-293); absent when it reported none. */
export type LeadTurnResult =
  | { ok: true; text: string; toolCalls: string[]; durationMs: number; usage?: SessionUsage }
  /** `toolCalls`: what the run did before it failed (a resume that failed after acting is not re-run, harness/session.ts). */
  | { ok: false; reason: 'timeout' | 'no_reply' | 'failed'; detail: string; durationMs: number; toolCalls: string[]; usage?: SessionUsage };

export async function runLeadTurn(engine: ClaudeCliEngine, i: LeadTurnInput): Promise<LeadTurnResult> {
  const started = Date.now();
  const lp = leadProcess(engine, { mcpUrl: i.mcpUrl, mode: i.mode, systemAppend: i.systemAppend, sessionToken: i.sessionToken,
    cwd: i.cwd, ...(i.session ? { session: i.session } : {}) });
  const o = await runHeadless(lp, { prompt: i.prompt, timeoutMs: i.timeoutMs, signal: i.signal, secrets: [...claudeSecrets(engine.credentials), i.sessionToken] });
  const durationMs = Date.now() - started;
  const u = sessionUsage(o.state);
  const usage = u === null ? {} : { usage: u };
  if (o.timedOut) return { ok: false, reason: 'timeout', detail: 'timeout', durationMs, toolCalls: o.state.toolCalls, ...usage };
  const text = o.state.resultText?.trim() ?? '';
  if (o.exitCode === 0 && text !== '' && o.state.result?.isError !== true) return { ok: true, text, toolCalls: o.state.toolCalls, durationMs, ...usage };
  return { ok: false, reason: o.exitCode === 0 ? 'no_reply' : 'failed', detail: o.stderrTail.slice(-300) || `exit ${o.exitCode}`, durationMs,
    toolCalls: o.state.toolCalls, ...usage };
}
