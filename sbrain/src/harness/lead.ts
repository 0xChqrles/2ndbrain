// The Lead runtime (issue #10; docs/m0-runtime.md "Lead harness"; D-242, D-273). runLead runs one Project Lead
// activation that answers one consult through the gate's MCP endpoint: Claude Code on the host with full tools, in
// the Lead's writable worktree, under the callee's session token from the gate (consultRequest).

import type { ClaudeLane } from '../core/lanes.js';
import { claudeDriver } from './claude-driver.js';
import { runClaudeCli, type ClaudeCliEngine, type InitInfo, type ResultInfo, type TurnUsage } from './claude.js';
import type { CodingAgentDriver } from './driver.js';
import { fixtureDriver, runFixture, type FixtureEngine } from './fixture.js';
import type { LeadMode } from './prompt.js';

export type { ClaudeCliEngine } from './claude.js';
export type { FixtureEngine } from './fixture.js';
export type { LeadMode } from './prompt.js';

export type LeadEngine = ClaudeCliEngine | FixtureEngine;

/** The agent-session driver of serve's configured engine (plan M1), on `lane` when the pick named one (D-293). */
export function driverFor(engine: LeadEngine, lane?: ClaudeLane): CodingAgentDriver {
  if (engine.kind === 'fixture') return fixtureDriver(engine);
  return claudeDriver(lane ? { ...engine, lane } : engine);
}

export interface RunLeadInput {
  /** The Lead's agent id, e.g. `pl:runtime`. */
  agentId: string;
  /** The Lead's charter (sessionCharter, core/agents.ts), first in its system prompt. */
  charter: string;
  /** The callee session token from consultRequest (`callee.token`). */
  sessionToken: string;
  /** The gate MCP endpoint, e.g. `http://127.0.0.1:8791/mcp`. */
  mcpUrl: string;
  /** The Lead's writable worktree (ensureWorktree), or the agent's working directory; the session's cwd. */
  cwd: string;
  /** Set for an agent without a repository (Lead Pro, Lead Perso, the CoS): the prompt names `cwd` as its directory. */
  workdir?: string;
  /** The consult's sender (default the CoS). */
  from?: string;
  /** The worktree's branch (`lead/<project>`), named in the prompt. */
  branch?: string;
  /** The Lead's own branch when `cwd` is a side worktree (leaseLeadWorktree, D-274). */
  leadBranch?: string;
  question: string;
  engine: LeadEngine;
  /** No progress for this long: the run is reaped as hung (D-317); absent: no timer. */
  idleMs?: number | undefined;
  /** quick → Opus, thorough → Fable at high effort (§4.2, D-237). Default quick. */
  mode?: LeadMode;
  want?: string;
  why?: string;
  /** The worktree's HEAD when the run started (code citations are bound to it). */
  repoCommit?: string;
  /** L0: the owner's confirmed directives, placed in the system prompt (§5.3). */
  directives?: readonly string[];
  signal?: AbortSignal;
}

export type LeadStatus = 'replied' | 'no_reply' | 'timeout' | 'failed';

export interface LeadResult {
  status: LeadStatus;
  /** The `consult.reply` agent_messages id the gate returned, when the Lead answered. */
  replyMessageId: string | null;
  durationMs: number;
  /** Tool names in call order (built-ins and `mcp__sbrain__*`). */
  toolCalls: string[];
  /** consult_reply errors the Lead got back (it may have retried and succeeded). */
  replyErrors: string[];
  /** claude-cli only: every system/init, per-API-response usage, and the final result line. */
  inits?: InitInfo[];
  turns?: TurnUsage[];
  result?: ResultInfo | null;
  exitCode?: number | null;
  /** A short reason for non-`replied` statuses; secrets are redacted. */
  error?: string;
}

export async function runLead(input: RunLeadInput): Promise<LeadResult> {
  const started = Date.now();
  const mode = input.mode ?? 'quick';
  const prompt = {
    agentId: input.agentId, charter: input.charter, question: input.question, mode,
    ...(input.want ? { want: input.want } : {}), ...(input.why ? { why: input.why } : {}),
    ...(input.repoCommit ? { repoCommit: input.repoCommit } : {}), ...(input.branch ? { branch: input.branch } : {}),
    ...(input.leadBranch ? { leadBranch: input.leadBranch } : {}),
    ...(input.workdir ? { workdir: input.workdir } : {}), ...(input.from ? { from: input.from } : {}),
    ...(input.directives && input.directives.length > 0 ? { directives: input.directives } : {}),
  };
  const common = { ...prompt, sessionToken: input.sessionToken, mcpUrl: input.mcpUrl, cwd: input.cwd,
    idleMs: input.idleMs, ...(input.signal ? { signal: input.signal } : {}) };

  if (input.engine.kind === 'fixture') {
    try {
      const f = await runFixture(input.engine, common);
      return { status: f.replyMessageId ? 'replied' : 'no_reply', replyMessageId: f.replyMessageId,
        durationMs: Date.now() - started, toolCalls: f.toolCalls, replyErrors: f.replyErrors,
        ...(f.replyMessageId ? {} : { error: f.replyErrors.join('; ').slice(0, 300) }) };
    } catch (err) {
      const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return { status: timeout ? 'timeout' : 'failed', replyMessageId: null, durationMs: Date.now() - started,
        toolCalls: [], replyErrors: [], error: err instanceof Error ? err.message.slice(0, 300) : 'fixture failed' };
    }
  }

  const o = await runClaudeCli(input.engine, common);
  const s = o.state;
  const status: LeadStatus = s.replyMessageId ? 'replied'
    : o.timedOut ? 'timeout'
      : o.exitCode === 0 ? 'no_reply' : 'failed';
  return {
    status, replyMessageId: s.replyMessageId, durationMs: Date.now() - started, toolCalls: s.toolCalls,
    replyErrors: s.replyErrors, inits: s.inits, turns: s.turns, result: s.result, exitCode: o.exitCode,
    ...(status === 'replied' ? {} : { error: (o.timedOut ? 'timeout' : o.stderrTail.slice(-300)) || 'no reply' }),
  };
}
