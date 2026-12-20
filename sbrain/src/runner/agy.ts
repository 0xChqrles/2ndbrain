// `agy` step engine (D-354): a tool-less step (D-103) on the gemini-plan lane, the owner's Google AI plan through the
// official Antigravity CLI in headless mode, which Google's FAQ permits as a tool or subagent of another harness
// [R:antigravity.google/docs/faq, 2026-12-08]. sbrain only ever spawns the unmodified binary: it never reads, copies or
// reuses agy's sign-in (its tokens stay in agy's own home), never patches it, and sends it whole tasks, not raw model
// calls. Per attempt, one child:
//   agy --input-format stream-json --output-format stream-json --json-schema <cwd>/../schema.json
//       --model <model>-<level> --disable-slash-commands --settings <the tool-less settings>
//   • the prompt (./engine.ts renderPrompt, the same as every engine's) is one `user` event on stdin, then stdin is
//     closed: a Writer input is tens of KB, and Linux caps one argv string at 128 KiB, so `-p <prompt>` is not used;
//   • the step's system text is the workspace rule file `AGENTS.md` in the attempt's empty cwd, which agy injects into
//     its system prompt on every turn (always_on, [R:antigravity.google/docs/rules]); a text over AGY_RULE_MAX_BYTES (agy
//     truncates a rule file at 24,000 bytes) goes in front of the prompt between <system> markers instead;
//   • tool-less: `--settings` (this run only, never saved) denies every tool action (command, read_file, write_file,
//     read_url, execute_url, download_url, mcp); a denied call fails at once inside the run, and a headless run never
//     waits on an approval (agy soft-denies it, [R:antigravity.google/docs/cli/headless]). Never
//     --dangerously-skip-permissions. The idle watchdog (D-317) is the backstop: the stream reports every step;
//   • the model: the route's model with the thinking level as suffix (gemini-4-hydrogen + low → gemini-4-hydrogen-low;
//     minimal → low, agy's lowest);
//   • env: built from scratch (no parent credential reaches it, no GEMINI_API_KEY): PATH, HOME = the lane's agy home and
//     the XDG dirs inside it, AGY_CLI_DISABLE_AUTO_UPDATE=true (the pinned binary never replaces itself), the locale and
//     login names, XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS (an OS keyring, if agy uses one) and any AGY_* the
//     parent sets (the owner's knob, e.g. a token storage switch);
//   • the child leads its own process group, registered for halt (core/children.ts), so a halt kills it and anything
//     it started within a second; the group is reaped when it exits. The halt sentinel present before the spawn is
//     `halted`, a run ended under it `killed`.
// Result: the stream's final `result` event (the same envelope as `--output-format json`): SUCCESS → structured_output
// (else the JSON object in the response), unwrapped when agy put the model's JSON answer into a string field (agyUnwrap),
// checked by the step's zod schema with the engines' one retry (./engine.ts
// validated). ERROR (or a non-zero exit with no result): not signed in, or a quota / limit / exhausted / 429 answer →
// `shed` (the vendor refuses the lane: the picker moves to gemini-api, D-293, D-316); an unknown model → `engine`;
// anything else → `upstream`. Usage: provider google, the model id, tokens (input net of cache reads, output net of
// thinking, as the gemini engine reports them), no dollars; `onCall` (serve: the agy poller's) writes one ledger row per
// call and re-reads the plan's windows.
// Forget: agy saves every run as a conversation in its home (about 480 KB each, checked live 2026-12-08). The draft is
// already sbrain's (gate/drafts.ts), so once a run has returned, `agy conversations clean -y <conversation_id>` deletes
// it (D-356): agy's home never fills up with copies of the owner's messages. A failed delete is logged, never the step's error.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from '../core/children.js';
import type { AgyLaneConfig } from '../core/lanes.js';
import type { Logger } from '../core/log.js';
import { killTree } from '../core/proctree.js';
import {
  outputJsonSchema, renderPrompt, STEP_IDLE_MS, StepError, validated, ZERO_STEP_USAGE,
  type RawAttempt, type StepAuth, type StepEngine, type StepResult, type StepSpec, type StepUsage,
} from './engine.js';
import type { Thinking } from './models.js';
import { defaultRoutes, routeTarget, type RouteTarget } from './routes.js';

/** agy's effort suffix for each route thinking level (agy has no `minimal`). */
export const AGY_LEVEL: Readonly<Record<Thinking, string>> = { minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' };

/** The model slug agy runs: `<model>-<level>` (`agy models`). */
export function agyModel(model: string, thinking: Thinking | undefined): string {
  return `${model}-${AGY_LEVEL[thinking ?? 'low']}`;
}

/** A rule file above this size goes in the prompt instead (agy truncates one at 24,000 bytes). */
export const AGY_RULE_MAX_BYTES = 20_000;

/** This run's settings (`--settings`, never saved): every tool action denied, so the step stays tool-less (D-103). */
export const AGY_TOOLLESS_SETTINGS = {
  permissions: {
    deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'],
  },
} as const;

export function agyArgs(model: string, schemaPath: string): string[] {
  return [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--json-schema', schemaPath,
    '--model', model,
    '--disable-slash-commands',
    '--settings', JSON.stringify(AGY_TOOLLESS_SETTINGS),
  ];
}

/** Parent variables an agy child keeps (with every AGY_*); everything else is dropped. */
const AGY_PASS_ENV = ['USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];

/** Every agy child's env (the engine's, the poller's, `sbrain agy`): from scratch, HOME and XDG in the lane's home. */
export function agyEnv(home: string, parentEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parentEnv)) {
    if (v !== undefined && (AGY_PASS_ENV.includes(k) || k.startsWith('AGY_'))) env[k] = v;
  }
  return {
    ...env,
    PATH: parentEnv['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true', // `1` is not read as true (checked on 1.5.26)
  };
}

/** The user turn on stdin: the system text in front when it is too large for the rule file. */
export function agyPrompt(system: string, prompt: string): { rule: string | null; prompt: string } {
  if (Buffer.byteLength(system, 'utf8') <= AGY_RULE_MAX_BYTES) return { rule: system, prompt };
  return { rule: null, prompt: `<system>\n${system}\n</system>\n\n${prompt}` };
}

/** The token counts agy reports for a run. */
export interface AgyUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
}

/** One agy call, for the meter (serve: the agy poller's ledger row and window re-read). */
export interface AgyCall {
  sessionToken: string;
  model: string;
  usage: AgyUsage;
  /** The run ended with SUCCESS. */
  ok: boolean;
  durationMs: number;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

export function agyUsageOf(result: Record<string, unknown>): AgyUsage {
  const u = (result['usage'] ?? {}) as Record<string, unknown>;
  return { inputTokens: num(u['input_tokens']), outputTokens: num(u['output_tokens']), thinkingTokens: num(u['thinking_tokens']),
    cacheReadTokens: num(u['cache_read_tokens']), totalTokens: num(u['total_tokens']) };
}

export interface AgyOutcome {
  /** The stream's `result` payload, null when none came. */
  result: Record<string, unknown> | null;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
}

/** agy's own text for a home that is not signed in, or whose sign-in lapsed (`agy usage`, `agy -p`). */
export const AGY_SIGNED_OUT_RE = /sign in|authenticat|log in|logged in|credentials are expired/i;

/**
 * True when a step failed because the gemini-plan lane is not signed in (agy's own words in the StepError): the owner's
 * fix is `sudo sbrain agy login` on the server, which the Knowledge conversation says (D-444).
 */
export function agyNotSignedIn(err: unknown): boolean {
  return err instanceof StepError && (err.code === 'shed' || err.code === 'engine' || err.code === 'upstream')
    && AGY_SIGNED_OUT_RE.test(err.message);
}

/** agy's own text for a refused lane: not signed in, or the plan's quota (D-293 `shed`). */
const AGY_SHED = /authenticat|sign in|log in|logged in|credentials are expired|quota|limit|exhausted|RESOURCE_EXHAUSTED|\b429\b|not eligible/i;
const AGY_BAD_MODEL = /invalid model selection|not recognized as a known model/i;
/**
 * Google's own transient refusal (503 UNAVAILABLE, "high demand", overloaded, 500 INTERNAL): the plan lane has no room
 * now, so it is `shed` too and the Writer's step moves to the next rung, the key (D-431). Before, it was `upstream` and
 * the draft failed with the key never tried. The text still comes from Gemini only (same vendor, D-333).
 */
const AGY_TRANSIENT = /\b50[03]\b|\bUNAVAILABLE\b|\bINTERNAL\b|high demand|overloaded/i;

/** Classifies an agy failure text. Exported for tests. */
export function agyFailure(text: string): StepError {
  const t = text.replace(/\s+/g, ' ').trim().slice(0, 300);
  if (AGY_BAD_MODEL.test(t)) return new StepError('engine', `agy: ${t}`);
  if (AGY_SHED.test(t)) return new StepError('shed', `agy: lane refused (${t.slice(0, 160)})`);
  if (AGY_TRANSIENT.test(t)) return new StepError('shed', `agy: lane unavailable (${t.slice(0, 160)})`);
  return new StepError('upstream', `agy: ${t || 'failed'}`);
}

/** One run's outcome as an attempt, or the StepError it is. Exported for tests. */
export function parseAgyOutcome(o: AgyOutcome, model: string, halted: boolean): RawAttempt {
  if (o.timedOut) throw new StepError('timeout', 'agy: timed out');
  if (o.signal !== null) throw new StepError('killed', halted ? 'agy: the run ended under a halt' : `agy: killed by ${o.signal}`);
  const r = o.result;
  const tail = o.stderr.trim().split('\n').slice(-3).join(' | ');
  if (r === null) {
    if (halted) throw new StepError('killed', 'agy: the run ended under a halt');
    if (o.code !== 0 && (AGY_SHED.test(tail) || AGY_TRANSIENT.test(tail))) throw agyFailure(tail);
    throw new StepError('engine', `agy: exit ${o.code ?? 'null'}, no result${tail ? ` (${tail.slice(0, 300)})` : ''}`);
  }
  const u = agyUsageOf(r);
  const usage: StepUsage = {
    ...ZERO_STEP_USAGE, provider: 'google', model, attempts: 1,
    inputTokens: Math.max(0, u.inputTokens - u.cacheReadTokens), cacheReadTokens: u.cacheReadTokens,
    outputTokens: Math.max(0, u.outputTokens - u.thinkingTokens), thinkingTokens: u.thinkingTokens, durationMs: o.durationMs,
  };
  if (r['status'] !== 'SUCCESS') {
    const err = typeof r['error'] === 'string' ? r['error'] : `status ${String(r['status'] ?? 'unknown')}`;
    throw agyFailure(`${err}${tail ? ` | ${tail}` : ''}`);
  }
  const so = r['structured_output'];
  if (so !== undefined && so !== null && typeof so === 'object') return { ok: true, value: agyUnwrap(so), usage };
  if (typeof r['response'] === 'string') {
    const v = agyResponseJson(r['response']);
    if (v !== null) return { ok: true, value: agyUnwrap(v), usage };
  }
  return { ok: false, note: 'the answer was not a JSON object', usage };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A JSON object in a string, alone or in one ```json fence; null when it is not one. */
function jsonObjectIn(text: string): Record<string, unknown> | null {
  const t = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/i.exec(t);
  const body = (fenced?.[1] ?? t).trim();
  if (!body.startsWith('{') || !body.endsWith('}')) return null;
  try {
    const v = JSON.parse(body) as unknown;
    return isPlainObject(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * agy's structured output, unwrapped once. agy fills the schema from the agent's final message in a pass of its own;
 * when the model already answered with the JSON object (often in a ```json fence), that pass can put the whole object,
 * as text, into a string field: `{"v":1,"text":"{\"text\": \"thanks\"}"}` (seen live on 2026-12-08, Writer, two of
 * eight voice items, five of six repeats of one). A string field that is itself a JSON object carrying that same key is
 * that object: its keys are merged over the outer ones. Anything else is returned as is. Exported for tests.
 */
export function agyUnwrap(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  let out: Record<string, unknown> = value;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') continue;
    const inner = jsonObjectIn(v);
    if (inner !== null && k in inner) out = { ...out, ...inner };
  }
  return out;
}

/**
 * The JSON object in a `result.response` when no structured_output came: the whole text, else its last line (agy
 * appends the structured object to the agent's message on a line of its own), else a ```json fence. Exported for tests.
 */
export function agyResponseJson(response: string): Record<string, unknown> | null {
  const whole = jsonObjectIn(response);
  if (whole !== null) return whole;
  const lines = response.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const last = lines.length > 0 ? jsonObjectIn(lines[lines.length - 1] ?? '') : null;
  if (last !== null) return last;
  const fence = /```(?:json)?\s*\n([\s\S]*?)\n?```/i.exec(response);
  return fence?.[1] !== undefined ? jsonObjectIn(fence[1]) : null;
}

/**
 * Runs one agy child: `input` on stdin, the stream-json events on stdout until the `result` event; killed when silent for
 * `idleMs` (D-317). The child leads its own group, registered for halt; the group is reaped when it exits.
 */
export function runAgy(bin: string, args: readonly string[], input: string, env: Record<string, string>, cwd: string, idleMs: number,
  onChild?: (kill: () => void) => void): Promise<AgyOutcome> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(bin, [...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const pid = child.pid;
    const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
    if (pid !== undefined) {
      register({
        get exitCode() { return child.exitCode; },
        get signalCode() { return child.signalCode; },
        get tree() { return { pid, group: true, exited: exited() }; },
        kill: () => { killTree(pid, { group: true, exited: exited() }); return true; },
        once: (e, l) => child.once(e, l),
      });
      onChild?.(() => killTree(pid, { group: true, exited: exited() }));
    }
    let result: Record<string, unknown> | null = null;
    let buf = '';
    const err: Buffer[] = [];
    let errBytes = 0;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        if (pid !== undefined) killTree(pid, { group: true, exited: exited() });
      }, idleMs);
    };
    arm();
    const line = (l: string): void => {
      const t = l.trim();
      if (t === '') return;
      try {
        const ev = JSON.parse(t) as Record<string, unknown>;
        if (ev['event'] === 'result' && typeof ev['result'] === 'object' && ev['result'] !== null) result = ev['result'] as Record<string, unknown>;
        else if (ev['status'] !== undefined && ev['event'] === undefined) result = ev; // a bare envelope (--output-format json)
      } catch {
        // not an event: ignored (diagnostics go to stderr)
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      arm();
      buf += c;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        line(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.on('data', (c: Buffer) => {
      arm();
      if (errBytes < 16_384) err.push(c);
      errBytes += c.length;
    });
    child.stdin.on('error', () => {}); // a child that exits before reading its prompt
    child.stdin.end(input);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new StepError('engine', `cannot start ${bin}: ${e.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      line(buf);
      if (pid !== undefined) killTree(pid, { group: true, exited: true }); // what is left in its group
      resolve({ result, stderr: Buffer.concat(err).toString('utf8'), code, signal, timedOut, durationMs: Date.now() - started });
    });
  });
}

export interface AgyStepOptions {
  lane: AgyLaneConfig;
  /** No event from the run for this long: it is reaped as hung (D-317). Default STEP_IDLE_MS (10 min). */
  idleMs?: number;
  /** The halt sentinel: no child is started while it exists. */
  haltSentinel?: string;
  routes?: Readonly<Record<string, RouteTarget>>;
  /** Every call that returned a result (serve: the agy poller's ledger row and window re-read). Never throws into the step. */
  onCall?: (c: AgyCall) => Promise<void> | void;
  /** The env the child's passthrough reads; default process.env (tests). */
  parentEnv?: NodeJS.ProcessEnv;
  log?: Logger;
}

/** A conversation id as agy prints it (a UUID); anything else is never passed to `clean`. */
export const AGY_CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Deletes one run's saved conversation from agy's home (D-356). Never throws: a failure is logged. */
async function forgetConversation(o: AgyStepOptions, id: string, cwd: string): Promise<void> {
  try {
    const r = await runAgy(o.lane.bin, ['conversations', 'clean', '-y', id], '', agyEnv(o.lane.home, o.parentEnv), cwd, o.idleMs ?? STEP_IDLE_MS);
    if (r.code !== 0 || /error/i.test(r.stderr)) o.log?.warn('agy_conversation_not_deleted', { code: r.code, stderr: r.stderr.trim().slice(0, 200) });
  } catch (e) {
    o.log?.warn('agy_conversation_not_deleted', { error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
  }
}

export function createAgyStepEngine(o: AgyStepOptions): StepEngine {
  const idleMs = o.idleMs ?? STEP_IDLE_MS;
  const halted = (): boolean => o.haltSentinel !== undefined && existsSync(o.haltSentinel);
  return {
    name: 'agy',
    async run<O>(spec: StepSpec<O>, auth: StepAuth): Promise<StepResult<O>> {
      if (auth.lane !== undefined && auth.lane !== 'gemini-plan') throw new StepError('engine', `lane ${auth.lane} does not run agy`);
      const target = auth.target ?? routeTarget(spec.route, o.routes ?? defaultRoutes());
      if (target.provider !== 'google') throw new StepError('engine', `agy: route ${spec.route} is not a Google route here`);
      if (!/^[a-z0-9][a-z0-9.-]*$/.test(target.model)) throw new StepError('engine', 'invalid model id');
      const model = agyModel(target.model, target.thinking);
      const schema = JSON.stringify(outputJsonSchema(spec.output));
      return validated(spec, async (note) => {
        const { rule, prompt } = agyPrompt(spec.system, renderPrompt(spec.input, note));
        if (halted()) throw new StepError('halted', 'agy: halted');
        const dir = mkdtempSync(join(tmpdir(), 'sbrain-agy-step-'));
        try {
          const cwd = join(dir, 'cwd');
          mkdirSync(cwd);
          if (rule !== null) writeFileSync(join(cwd, 'AGENTS.md'), rule);
          const schemaPath = join(dir, 'schema.json');
          writeFileSync(schemaPath, schema);
          const input = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
          const outcome = await runAgy(o.lane.bin, agyArgs(model, schemaPath), input, agyEnv(o.lane.home, o.parentEnv), cwd, idleMs);
          if (outcome.result !== null && o.onCall) {
            try {
              await o.onCall({ sessionToken: auth.sessionToken, model, usage: agyUsageOf(outcome.result), ok: outcome.result['status'] === 'SUCCESS',
                durationMs: outcome.durationMs });
            } catch (e) {
              o.log?.warn('agy_call_not_metered', { error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
            }
          }
          const conversation = outcome.result?.['conversation_id'];
          if (typeof conversation === 'string' && AGY_CONVERSATION_ID.test(conversation) && !halted()) {
            await forgetConversation(o, conversation, cwd);
          }
          return parseAgyOutcome(outcome, model, halted());
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    },
  };
}
