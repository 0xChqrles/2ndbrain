// `claude-cli` step engine: one tool-less `claude -p` per attempt (D-103), on the owner's subscription through the
// metering proxy (D-101, D-122). Launch hygiene (D-99, spike S02):
//   - no tools (`--tools ""`), no settings, no MCP, no session files, our system prompt only;
//   - an empty temp directory as cwd and HOME, the prompt on stdin (no argv size limit, D-317), a fresh env built
//     from scratch: the base URL, the
//     session header, the lane's one credential passed through (D-113, D-288: CLAUDE_CODE_OAUTH_TOKEN on a plan,
//     ANTHROPIC_API_KEY on claude-api, never both), the non-essential-traffic switches, PATH;
//   - the child is registered with src/core/children.ts so halt can kill it, and killed when it shows no progress for
//     STEP_IDLE_MS (a hang, D-317).
//
// Observed result shape (2.1.332, `--output-format json --json-schema`): one JSON object on stdout with
// `type: "result"`, `subtype: "success"`, `is_error`, `api_error_status`, `structured_output` (the parsed object;
// the CLI gets it through an internal StructuredOutput tool turn, so `num_turns` is 2), `result` (the same as a
// JSON string), `usage` (Anthropic usage fields), `modelUsage` keyed by model id, `total_cost_usd`, `duration_ms`.

import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from '../core/children.js';
import { CLAUDE_AUTH_ENV, claudeAuthEnv, isClaudeLane, resolveClaudeAuth, type ClaudeCredentials } from '../core/lanes.js';
import {
  outputJsonSchema, PROXY_HALTED, PROXY_SHED_TYPES, renderPrompt, STEP_IDLE_MS, StepError, validated, ZERO_STEP_USAGE,
  type RawAttempt, type StepAuth, type StepEngine, type StepResult, type StepSpec, type StepUsage,
} from './engine.js';
import { routeTarget, defaultRoutes, type RouteTarget } from './routes.js';

export interface ClaudeCliOptions {
  /** The metering proxy's base URL (ANTHROPIC_BASE_URL), e.g. http://127.0.0.1:8790. */
  proxyUrl: string;
  /** The configured Claude lanes' credentials (core/lanes.ts), passed through to the child only. */
  credentials?: ClaudeCredentials;
  /** The binary, or a command with leading arguments (tests run a node script). Default `claude`. */
  command?: string | readonly string[];
  /** No output from the child for this long: the attempt is reaped as hung (D-317). Default STEP_IDLE_MS. */
  idleMs?: number;
  routes?: Readonly<Record<string, RouteTarget>>;
  /** PATH for the child. Default: the parent's PATH. */
  path?: string;
  /** Extra variables for the child (tests only). */
  extraEnv?: Readonly<Record<string, string>>;
}

/**
 * `effort`: the route's (D-247: every Opus step at medium, passed explicitly); not part of the cassette key. The prompt
 * is not an argument: it goes on the child's stdin (`claude -p` reads it there), so no argv limit caps it (D-317).
 */
export function claudeArgs(model: string, system: string, schema: Record<string, unknown>, effort?: string): string[] {
  return [
    '-p',
    '--tools', '',
    '--json-schema', JSON.stringify(schema),
    '--output-format', 'json',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--model', model,
    ...(effort ? ['--effort', effort] : []),
    '--system-prompt', system,
  ];
}

export function claudeEnv(opts: ClaudeCliOptions, auth: StepAuth, home: string): Record<string, string> {
  if (/[\r\n]/.test(auth.sessionToken)) throw new StepError('engine', 'invalid session token');
  const env: Record<string, string> = {
    PATH: opts.path ?? process.env['PATH'] ?? '/usr/bin:/bin',
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    ANTHROPIC_BASE_URL: opts.proxyUrl,
    ANTHROPIC_CUSTOM_HEADERS: `x-sbrain-session: ${auth.sessionToken}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', // load-bearing (D-99, S02): no direct Anthropic/Datadog traffic
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', // knowledge/ is the only memory (D-337)
    ...opts.extraEnv,
  };
  for (const k of CLAUDE_AUTH_ENV) delete env[k];
  // The step's lane (auth.lane, the pick's), else the first configured plan (D-289); a named lane that is not configured is an error.
  if (auth.lane !== undefined && !isClaudeLane(auth.lane)) throw new StepError('engine', `lane ${auth.lane} does not run the claude binary`);
  const lane = resolveClaudeAuth(opts.credentials ?? {}, auth.lane);
  if (auth.lane !== undefined && lane === null) throw new StepError('engine', `lane ${auth.lane} is not configured`);
  if (lane !== null) {
    try {
      Object.assign(env, claudeAuthEnv(lane.auth));
    } catch (e) {
      throw new StepError('engine', e instanceof Error ? e.message : String(e));
    }
  }
  return env;
}

export interface ChildOutcome {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

function runChild(cmd: readonly string[], args: string[], input: string, env: Record<string, string>, cwd: string, idleMs: number)
  : Promise<ChildOutcome> {
  return new Promise((resolve, reject) => {
    const [bin, ...lead] = cmd;
    if (bin === undefined) return reject(new StepError('engine', 'empty command'));
    const child = spawn(bin, [...lead, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    register(child);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let errBytes = 0;
    let timedOut = false;
    // The idle timer (D-317): any output restarts it; only a child silent for idleMs is killed as hung.
    let timer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, idleMs);
    };
    arm();
    child.stdin.on('error', () => {}); // a child that exits before reading its prompt
    child.stdin.end(input);
    child.stdout.on('data', (c: Buffer) => { arm(); out.push(c); });
    child.stderr.on('data', (c: Buffer) => {
      arm();
      if (errBytes < 16_384) err.push(c);
      errBytes += c.length;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new StepError('engine', `cannot start ${bin}: ${e.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), code, signal, timedOut });
    });
  });
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

function usageOf(result: Record<string, unknown>, fallbackModel: string): StepUsage {
  const u = (result['usage'] ?? {}) as Record<string, unknown>;
  const det = (u['output_tokens_details'] ?? {}) as Record<string, unknown>;
  const models = Object.keys((result['modelUsage'] ?? {}) as Record<string, unknown>);
  return {
    ...ZERO_STEP_USAGE,
    provider: 'anthropic',
    model: models[0] ?? fallbackModel,
    attempts: 1,
    inputTokens: num(u['input_tokens']),
    outputTokens: num(u['output_tokens']),
    cacheReadTokens: num(u['cache_read_input_tokens']),
    cacheWriteTokens: num(u['cache_creation_input_tokens']),
    thinkingTokens: num(det['thinking_tokens']),
    durationMs: num(result['duration_ms']),
  };
}

/** Parses the CLI's stdout into one attempt, or throws the engine error it reports. Exported for tests. */
export function parseClaudeResult(o: ChildOutcome, model: string): RawAttempt {
  if (o.timedOut) throw new StepError('timeout', 'claude: timed out');
  if (o.signal !== null) throw new StepError('killed', `claude: killed by ${o.signal}`);
  let result: Record<string, unknown>;
  try {
    result = JSON.parse(o.stdout.trim()) as Record<string, unknown>;
  } catch {
    const tail = o.stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 300);
    throw new StepError('engine', `claude: exit ${o.code ?? 'null'}, no JSON result${tail ? ` (${tail})` : ''}`);
  }
  if (typeof result !== 'object' || result === null || result['type'] !== 'result') {
    throw new StepError('engine', 'claude: unexpected output shape');
  }
  const usage = usageOf(result, model);
  if (result['is_error'] === true || result['subtype'] !== 'success') {
    const status = typeof result['api_error_status'] === 'number' ? result['api_error_status'] : null;
    const text = typeof result['result'] === 'string' ? result['result'] : '';
    if (text.includes(PROXY_HALTED)) throw new StepError('halted', 'claude: halted', status);
    // The lane is refused (D-293): the proxy's refused-window answer (402, by its error type), or the provider's own
    // usage limit (429, or Claude Code's "usage limit" result). The caller may run the step on the next lane.
    if (PROXY_SHED_TYPES.some((t) => text.includes(t)) || status === 429 || (status === null && /usage limit/i.test(text))) {
      throw new StepError('shed', `claude: lane refused${status !== null ? ` (HTTP ${status})` : ''}`, status);
    }
    // A run that ended without a schema-valid object is a model failure, worth the retry; anything else is not.
    if (status === null && typeof result['subtype'] === 'string' && /structured|schema/i.test(result['subtype'])) {
      return { ok: false, note: `no schema-valid output (${result['subtype']})`, usage };
    }
    throw new StepError('upstream', `claude: ${String(result['subtype'] ?? 'error')}${status !== null ? ` (HTTP ${status})` : ''}`, status);
  }
  if (result['structured_output'] !== undefined && result['structured_output'] !== null) {
    return { ok: true, value: result['structured_output'], usage };
  }
  if (typeof result['result'] === 'string') {
    try {
      return { ok: true, value: JSON.parse(result['result']) as unknown, usage };
    } catch {
      // fall through
    }
  }
  return { ok: false, note: 'the answer was not a JSON object', usage };
}

export function createClaudeCliEngine(opts: ClaudeCliOptions): StepEngine {
  const command = typeof opts.command === 'string' ? [opts.command] : (opts.command ?? ['claude']);
  const idleMs = opts.idleMs ?? STEP_IDLE_MS;
  return {
    name: 'claude-cli',
    async run<O>(spec: StepSpec<O>, auth: StepAuth): Promise<StepResult<O>> {
      // The pick's ladder step (auth.target) over the route's primary (D-293): e.g. the Writer's Opus step.
      const target = auth.target ?? routeTarget(spec.route, opts.routes ?? defaultRoutes());
      if (target.provider !== 'anthropic') throw new StepError('engine', `route ${spec.route} is not an Anthropic route`);
      const schema = outputJsonSchema(spec.output);
      return validated(spec, async (note) => {
        const prompt = renderPrompt(spec.input, note);
        const dir = mkdtempSync(join(tmpdir(), 'sbrain-step-'));
        try {
          const cwd = join(dir, 'cwd');
          const home = join(dir, 'home');
          mkdirSync(cwd);
          mkdirSync(home);
          const outcome = await runChild(command, claudeArgs(target.model, spec.system, schema, target.effort), prompt,
            claudeEnv(opts, auth, home), cwd, idleMs);
          return parseClaudeResult(outcome, target.model);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    },
  };
}
