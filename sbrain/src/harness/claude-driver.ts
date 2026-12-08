// The Claude driver (plan step 4 M1, D-297): Claude Code sessions behind the CodingAgentDriver seam (./driver.ts), with
// the launch unchanged (./claude.ts leadProcess and runHeadless; test/driver.test.ts pins argv, stdin and env).
//   • A turn is one headless `claude -p` process on the session's lane (the engine's `lane`, the pick's, D-293): the
//     prompt on stdin, the final assistant text from the stream-json `result` line, killed with its whole tree by a
//     halt, the timeout, the caller's signal or interrupt() (core/proctree.ts; D-274).
//   • Continuity is Claude Code's transcript (§5.5): `fresh` names the session with a new UUID (`--session-id` until a
//     turn reached Claude Code, `--resume` after; D-298), `resume` passes `--resume <id>` from the first turn, `once`
//     passes neither (the CLI names a session nobody resumes) and takes a single turn.
//   • Usage is the CLI's per-response count, summed per turn and over the session (the proxy ledger meters, D-104).
//   • `systemAppendFile` (a thread's frozen pack, D-338): the system addition is written there when the session opens
//     and passed with `--append-system-prompt-file`, never on argv.
//   • `outputSchema` (the Claude reviewer of a Codex mission, D-309) adds `--json-schema`: the turn's text is then the
//     structured object. Claude has no native reviewer (no review()): a review is a turn with the prompt.

import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { claudeSecrets } from '../core/lanes.js';
import { leadProcess, runHeadless, turnsUsage, type ClaudeCliEngine, type TurnUsage } from './claude.js';
import { touchedPaths, type CodingAgentDriver, type DriverOpen, type DriverSession, type DriverTurnOptions, type DriverTurnResult,
  type SessionUsage } from './driver.js';

export function claudeDriver(engine: ClaudeCliEngine): CodingAgentDriver {
  return {
    engine: 'claude',
    open: async (o) => new ClaudeSession(engine, o),
  };
}

class ClaudeSession implements DriverSession {
  readonly engine = 'claude' as const;
  readonly #engine: ClaudeCliEngine;
  readonly #o: Omit<DriverOpen, 'systemAppend'> & { systemAppend: string };
  readonly #id: string | null;
  /**
   * Whether the transcript exists (a resume, or a turn whose stream showed Claude Code ran the session): the next turn
   * passes `--resume`. A turn that never got that far (a spawn error, a process dead at startup or killed before its
   * init line) leaves it as it was, so a fresh session keeps `--session-id` (D-298).
   */
  #begun: boolean;
  #turnsTaken = 0;
  #turns: TurnUsage[] = [];
  #running: AbortController | null = null;

  constructor(engine: ClaudeCliEngine, o: DriverOpen) {
    this.#engine = engine;
    this.#o = { ...o, systemAppend: typeof o.systemAppend === 'function' ? o.systemAppend() : o.systemAppend };
    if (o.systemAppendFile !== undefined) writeAtomic(o.systemAppendFile, this.#o.systemAppend);
    this.#id = o.start.kind === 'resume' ? o.start.id : o.start.kind === 'fresh' ? randomUUID() : null;
    this.#begun = o.start.kind === 'resume';
    this.#launch(); // a lane that is not configured, or a malformed id, fails the open, before any turn
  }

  get engineSessionId(): string | null {
    return this.#id;
  }

  #launch(): ReturnType<typeof leadProcess> {
    const o = this.#o;
    return leadProcess(this.#engine, { mcpUrl: o.mcpUrl, mode: o.mode, ...(o.model ? { model: o.model } : {}), systemAppend: o.systemAppend,
      ...(o.systemAppendFile !== undefined ? { systemAppendFile: o.systemAppendFile } : {}), sessionToken: o.sessionToken, cwd: o.cwd, ...(this.#id === null ? {} : { session: { id: this.#id, resume: this.#begun } }),
      ...(o.outputSchema ? { jsonSchema: o.outputSchema } : {}) });
  }

  async turn(prompt: string, t: DriverTurnOptions): Promise<DriverTurnResult> {
    if (this.#running) throw new Error('a turn is already running in this session');
    if (this.#id === null && this.#turnsTaken > 0) throw new Error('a one-off session takes one turn');
    const started = Date.now();
    const lp = this.#launch();
    const ctl = new AbortController();
    this.#running = ctl;
    this.#turnsTaken += 1;
    const signal = t.signal ? AbortSignal.any([t.signal, ctl.signal]) : ctl.signal;
    let o: Awaited<ReturnType<typeof runHeadless>>;
    try {
      o = await runHeadless(lp, { prompt, idleMs: t.idleMs, signal,
        secrets: [...claudeSecrets(this.#engine.credentials), this.#o.sessionToken], onEvent: t.onEvent });
    } finally {
      this.#running = null;
    }
    if (this.#id !== null && (o.state.inits.length > 0 || o.state.turns.length > 0 || o.state.result !== null)) this.#begun = true;
    const durationMs = Date.now() - started;
    this.#turns.push(...o.state.turns);
    const u = turnsUsage(o.state.turns);
    const usage = { ...(u === null ? {} : { usage: u }),
      ...(o.state.touched.length > 0 ? { touched: touchedPaths(this.#o.cwd, o.state.touched) } : {}),
      ...(o.state.compactions > 0 ? { compactions: o.state.compactions } : {}) };
    if (o.timedOut) return { ok: false, reason: 'timeout', detail: 'timeout', durationMs, toolCalls: o.state.toolCalls, ...usage };
    const text = o.state.resultText?.trim() ?? '';
    if (o.exitCode === 0 && text !== '' && o.state.result?.isError !== true) return { ok: true, text, toolCalls: o.state.toolCalls, durationMs, ...usage };
    return { ok: false, reason: o.exitCode === 0 ? 'no_reply' : 'failed', detail: o.stderrTail.slice(-300) || `exit ${o.exitCode}`, durationMs,
      toolCalls: o.state.toolCalls, ...usage };
  }

  interrupt(): void {
    this.#running?.abort();
  }

  usage(): SessionUsage | null {
    return turnsUsage(this.#turns);
  }

  async close(): Promise<void> {
    this.interrupt();
  }
}

/** Writes the file whole or not at all (a temp file renamed over it), so a turn never reads half a pack. */
function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}
