// `codex` step engine (ROADMAP §16 step 4, plan W3, D-312): a tool-less step (D-103) on a codex rung of a step ladder
// (§12.3: `qreader`, `cos`, `recap`, `bulk`: the Claude plan in use, the other plan, then codex). Every such rung is
// `enabled: false` in system/models.yaml until a lane-quality eval on recorded cases passes for that route (§13.3), so
// until then the picker never names codex for a step and a step whose plans are full waits for their reset (L6:
// waiting beats paying). Per attempt, through the codex driver (harness/codex/driver.ts), one short-lived stdio
// `codex app-server` under the picked account's CODEX_HOME (its ChatGPT login, never an API key; the allowlisted env,
// D-243), registered for halt like every codex child (C5):
//   • `thread/start` ephemeral (`once`: nothing kept, nothing resumed), sandbox `read-only`, approvals never, no sbrain
//     MCP server, the step's system prompt as `developerInstructions`, cwd an empty temp directory;
//   • one `turn/start` with the step's prompt (./engine.ts renderPrompt, the same as Claude's and Gemini's) and its
//     JSON Schema as `outputSchema`, at the rung's model and effort; the final agent message is the JSON answer, checked
//     by the step's zod schema with the engines' one retry (./engine.ts validated). The driver never re-sends a turn.
//   • Errors: Codex's own usage or rate limit (`usageLimitExceeded`, `rateLimitExceeded`) and an account with no free
//     session slot in this process are `shed` (the lane refused: runStep moves to the next rung, and at the bottom of the
//     ladder the job waits, D-293); a timeout is `timeout`; the halt sentinel present before the spawn is `halted`, a
//     turn that ended under it `killed`; anything else Codex reports is `upstream` (status null), a failure to start
//     the app-server `engine`.
//   • Metering: the driver's hooks (serve: the codex poller's, D-303): one `ledger` row per turn on the step's session
//     (lane `codex`, tokens, no dollars) and `account/rateLimits/updated` merged into plan_windows. The step reports its
//     usage to the run (provider `openai`).
// Built only by serve (with a codex account) and by `sbrain eval --model <route>=openai/<model>` (a measurement): the
// replay harness, the crash harness and the tests' step engines have no openai engine, so they never spawn codex.

import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexLaneConfig } from '../core/lanes.js';
import type { Logger } from '../core/log.js';
import { CODEX_MAX_SESSIONS, CODEX_MODELS, codexDriver, takeCodexSlot, type CodexEngine } from '../harness/codex/driver.js';
import type { DriverTurnResult } from '../harness/driver.js';
import {
  outputJsonSchema, renderPrompt, StepError, validated, ZERO_STEP_USAGE,
  type RawAttempt, type StepAuth, type StepEngine, type StepResult, type StepSpec, type StepTarget, type StepUsage,
} from './engine.js';
import { defaultRoutes, type RouteTarget } from './routes.js';

/** Codex error classes that mean the account has no room now (the lane refused, D-293 `shed`). */
export const CODEX_SHED_ERRORS: readonly string[] = ['usageLimitExceeded', 'rateLimitExceeded'];

export interface CodexStepOptions {
  /** The configured codex accounts (core/lanes.ts); a step runs on the pick's (StepAuth.account), else the first. */
  accounts: readonly CodexLaneConfig[];
  /** The Codex CLI (core/lanes.ts CodexRuntime.bin). Default `codex`. */
  codexBin?: string;
  /** Concurrent codex sessions per account in this process, shared with missions (core/lanes.ts, D-303). */
  maxSessions?: number;
  /** Per attempt (the whole turn). Default 120 s, as the claude step engine. */
  timeoutMs?: number;
  /** The prompt and the system prompt each go in one frame; same cap as the claude engine's argv. Default 120 000 bytes. */
  maxPromptBytes?: number;
  /** The halt sentinel: no app-server is started while it exists (as the codex poller, C5). */
  haltSentinel?: string;
  /** Routes for a step with no pick (an eval's `--model` override): the route's target must be an OpenAI model. */
  routes?: Readonly<Record<string, RouteTarget>>;
  log?: Logger;
  /** The metering hooks (serve: the codex poller's): one ledger row per turn, rate-limit updates (D-303). */
  onRateLimits?: CodexEngine['onRateLimits'];
  onTurnUsage?: CodexEngine['onTurnUsage'];
  /** The env the allowlist reads from; default process.env (tests). */
  parentEnv?: NodeJS.ProcessEnv;
  /** Test hooks: the driver's shorter waits. */
  timeouts?: CodexEngine['timeouts'];
}

/** The model a codex step runs: the pick's ladder step, else (no pick: an eval) the route's own target. */
function codexTarget(spec: StepSpec<unknown>, auth: StepAuth, routes: Readonly<Record<string, RouteTarget>>): StepTarget {
  const target = auth.target ?? routes[spec.route];
  if (target === undefined) throw new StepError('engine', `unknown route: ${spec.route}`);
  if (target.provider !== 'openai') throw new StepError('engine', `codex: route ${spec.route} does not name an OpenAI model here`);
  if (!CODEX_MODELS.includes(target.model)) throw new StepError('engine', `codex: ${target.model} is not a model sbrain runs on codex`);
  if (target.effort === undefined) throw new StepError('engine', `codex: route ${spec.route} gives no effort for ${target.model}`);
  return target;
}

/** One turn's outcome as an attempt, or the StepError it is. Exported for tests. */
export function parseCodexTurn(r: DriverTurnResult, model: string, halted: boolean): RawAttempt {
  const u = r.usage;
  const usage: StepUsage = { ...ZERO_STEP_USAGE, provider: 'openai', model: u?.model ?? model, attempts: 1, inputTokens: u?.inputTokens ?? 0,
    outputTokens: u?.outputTokens ?? 0, cacheReadTokens: u?.cacheReadTokens ?? 0, cacheWriteTokens: u?.cacheWriteTokens ?? 0,
    durationMs: r.durationMs };
  if (r.ok) {
    try {
      return { ok: true, value: JSON.parse(r.text) as unknown, usage };
    } catch {
      return { ok: false, note: 'the answer was not a JSON object', usage };
    }
  }
  if (halted) throw new StepError('killed', 'codex: the turn ended under a halt');
  if (r.reason === 'timeout') throw new StepError('timeout', 'codex: timed out');
  if (r.reason === 'no_reply') return { ok: false, note: 'no final message', usage };
  if (r.errorInfo !== undefined && CODEX_SHED_ERRORS.includes(r.errorInfo)) {
    throw new StepError('shed', `codex: lane refused (${r.errorInfo})`);
  }
  throw new StepError('upstream', `codex: ${r.errorInfo ?? 'turn failed'}: ${r.detail.slice(0, 200)}`);
}

export function createCodexStepEngine(o: CodexStepOptions): StepEngine {
  const timeoutMs = o.timeoutMs ?? 120_000;
  const maxPrompt = o.maxPromptBytes ?? 120_000;
  const max = o.maxSessions ?? CODEX_MAX_SESSIONS;
  const halted = (): boolean => o.haltSentinel !== undefined && existsSync(o.haltSentinel);
  return {
    name: 'codex',
    async run<O>(spec: StepSpec<O>, auth: StepAuth): Promise<StepResult<O>> {
      if (auth.lane !== undefined && auth.lane !== 'codex') throw new StepError('engine', `lane ${auth.lane} does not run codex`);
      const target = codexTarget(spec as StepSpec<unknown>, auth, o.routes ?? defaultRoutes());
      const account = auth.account === undefined ? o.accounts[0] : o.accounts.find((a) => a.account === auth.account);
      if (account === undefined) throw new StepError('engine', `codex account ${auth.account ?? '(any)'} is not configured`);
      const schema = outputJsonSchema(spec.output);
      return validated(spec, async (note) => {
        const prompt = renderPrompt(spec.input, note);
        if (Buffer.byteLength(prompt) > maxPrompt || Buffer.byteLength(spec.system) > maxPrompt) {
          throw new StepError('input_too_large', `${spec.agent}: prompt over ${maxPrompt} bytes`);
        }
        if (halted()) throw new StepError('halted', 'codex: halted');
        // The account's session cap is shared with missions (D-303): no free slot is the lane having no room now.
        const slot = takeCodexSlot(account.account, max);
        if (slot === null) throw new StepError('shed', `codex: account ${account.account} has no free session slot`);
        const dir = mkdtempSync(join(tmpdir(), 'sbrain-codex-step-'));
        try {
          const cwd = join(dir, 'cwd');
          mkdirSync(cwd);
          const driver = codexDriver({ kind: 'codex', account: account.account, home: account.home, codexBin: o.codexBin ?? 'codex',
            model: target.model, effort: target.effort ?? 'medium', sandbox: 'read-only', mcp: false, slot, maxSessions: max,
            ...(o.log ? { log: o.log } : {}), ...(o.onRateLimits ? { onRateLimits: o.onRateLimits } : {}),
            ...(o.onTurnUsage ? { onTurnUsage: o.onTurnUsage } : {}), ...(o.parentEnv ? { parentEnv: o.parentEnv } : {}),
            ...(o.timeouts ? { timeouts: o.timeouts } : {}) });
          let session;
          try {
            session = await driver.open({ start: { kind: 'once' }, sessionToken: auth.sessionToken, mcpUrl: '', cwd, mode: 'quick',
              systemAppend: spec.system, outputSchema: schema });
          } catch (e) {
            slot.release(); // a failed open closes its session, which releases the slot; a release is idempotent
            if (halted()) throw new StepError('killed', 'codex: the app-server ended under a halt');
            throw new StepError('engine', `codex: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
          }
          let r: DriverTurnResult;
          try {
            r = await session.turn(prompt, { timeoutMs });
          } finally {
            await session.close();
          }
          return parseCodexTurn(r, target.model, halted());
        } finally {
          slot.release();
          rmSync(dir, { recursive: true, force: true });
        }
      });
    },
  };
}
