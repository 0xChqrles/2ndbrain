// One owner chat turn with a Project Lead (`sbrain chat`, M2 S-chat; ARCHITECTURE.md §5.5–5.6): a fresh headless
// Claude Code activation (MVP: no SDK resume, §5.5) with the owner tool set (`leadTools('owner')`), the same
// hardening, env and container as a consult (one `leadProcess` option object, §5.6), the conversation so far in the
// prompt, and the final assistant text read from the stream-json `result` line. Every `system/init` is checked against
// the owner tool set; a mismatch kills the child (D-99). Holds no sbrain credential: only the session token and URLs.

import { spawn, type ChildProcess } from 'node:child_process';
import { register } from '../core/children.js';
import { leadProcess, StreamState, type ClaudeCliEngine } from './claude.js';
import type { LeadMode } from './prompt.js';

export interface LeadTurnInput {
  sessionToken: string;
  mcpUrl: string;
  repoDir: string;
  systemAppend: string;
  prompt: string;
  /** quick → Sonnet, thorough → Opus at high effort (§4.2). */
  mode: LeadMode;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type LeadTurnResult =
  | { ok: true; text: string; toolCalls: string[]; durationMs: number }
  | { ok: false; reason: 'contract_violation' | 'timeout' | 'no_reply' | 'failed'; detail: string; durationMs: number };

export async function runLeadTurn(engine: ClaudeCliEngine, i: LeadTurnInput): Promise<LeadTurnResult> {
  const started = Date.now();
  const lp = leadProcess(engine, { kind: 'owner', mcpUrl: i.mcpUrl, mode: i.mode, systemAppend: i.systemAppend,
    sessionToken: i.sessionToken, repoDir: i.repoDir });
  const proc: ChildProcess = spawn(lp.command, lp.argv, { env: lp.env, ...(lp.cwd ? { cwd: lp.cwd } : {}), stdio: ['pipe', 'pipe', 'pipe'] });
  const stop = (): void => {
    if (lp.containerName && lp.dockerBin) spawn(lp.dockerBin, ['kill', lp.containerName], { stdio: 'ignore' }).on('error', () => {});
    proc.kill('SIGKILL');
  };
  register({ kill: stop, once: (e, l) => proc.once(e, l) });
  const state = new StreamState();
  let violation: string | null = null;
  let timedOut = false;
  let stderr = '';
  proc.stdout?.setEncoding('utf8');
  proc.stdout?.on('data', (c: string) => {
    state.feed(c);
    if (violation === null && (violation = state.contractViolation('owner')) !== null) stop();
  });
  proc.stderr?.setEncoding('utf8');
  proc.stderr?.on('data', (c: string) => { stderr = (stderr + c).slice(-2000); });
  proc.stdin?.end(i.prompt);
  const timer = setTimeout(() => { timedOut = true; stop(); }, i.timeoutMs);
  const onAbort = (): void => stop();
  i.signal?.addEventListener('abort', onAbort, { once: true });
  const code = await new Promise<number | null>((resolve) => {
    proc.once('error', () => resolve(null));
    proc.once('close', (c) => resolve(c));
  });
  clearTimeout(timer);
  i.signal?.removeEventListener('abort', onAbort);
  const durationMs = Date.now() - started;
  const redact = (t: string): string => [engine.oauthToken, i.sessionToken].reduce((x, s) => (s.length >= 8 ? x.split(s).join('[redacted]') : x), t);
  if (violation) return { ok: false, reason: 'contract_violation', detail: violation, durationMs };
  if (timedOut) return { ok: false, reason: 'timeout', detail: 'timeout', durationMs };
  const text = state.resultText?.trim() ?? '';
  if (code === 0 && text !== '' && state.result?.isError !== true) return { ok: true, text, toolCalls: state.toolCalls, durationMs };
  return { ok: false, reason: code === 0 ? 'no_reply' : 'failed', detail: redact(stderr.slice(-300)) || `exit ${code}`, durationMs };
}
