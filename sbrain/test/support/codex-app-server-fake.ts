// A fake `codex app-server` for tests (plan step 4 C2, D-299): it speaks the real framing (one JSON object per line on
// stdio, no `jsonrpc` member, `emittedAtMs` on every notification, -32600 for a method it does not know or a request
// before `initialize`) and plays a scripted session: threads, turns with tool calls, server requests, token usage,
// rate limits and models. Payloads are typed against the vendored protocol (src/harness/codex/protocol/), so a Codex
// bump that changes a shape breaks the typecheck here too.
// Two ways to run it:
//   • in process: serveFakeAppServer(input, output, script) over two streams (test/codex.rpc.test.ts);
//   • as a child, the way the driver spawns codex: `node --import tsx codex-app-server-fake.ts`, with the script as
//     JSON in FAKE_CODEX_SCRIPT and, when FAKE_CODEX_LOG names a file, every frame it receives appended to it (JSONL);
//     writeFakeCodexBin makes a stand-in `codex` that runs it under the codex driver's allowlisted env (D-301).
// `framing` picks how frames are written: `line` (one write each), `split` (every frame cut into 3-byte writes, so a
// multi-byte character can straddle two) or `batch` (the frames of one tick in a single write), so the client's line
// splitting is tested on real pipes too.

import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  ClientRequestMap, GetAccountRateLimitsResponse, InitializeResponse, ModelListResponse, RequestId, ReviewStartResponse, ServerNotificationMap,
  ServerRequestMap, ThreadReadResponse, ThreadStartResponse, ThreadTurnsListResponse, TurnStartResponse,
} from '../../src/harness/codex/protocol/index.js';
import type { RateLimitSnapshot } from '../../src/harness/codex/protocol/v2/RateLimitSnapshot.js';
import type { Thread } from '../../src/harness/codex/protocol/v2/Thread.js';
import type { ThreadItem } from '../../src/harness/codex/protocol/v2/ThreadItem.js';
import type { TokenUsageBreakdown } from '../../src/harness/codex/protocol/v2/TokenUsageBreakdown.js';
import type { Turn } from '../../src/harness/codex/protocol/v2/Turn.js';
import type { CodexErrorInfo } from '../../src/harness/codex/protocol/v2/CodexErrorInfo.js';
import type { TurnError } from '../../src/harness/codex/protocol/v2/TurnError.js';

export interface FakeScript {
  framing?: 'line' | 'split' | 'batch';
  /** The agent's final message on every turn (default `done`). */
  reply?: string;
  /** MCP tool calls each turn makes before it replies (`server/tool` or a bare tool name). */
  tools?: string[];
  /** Server requests each turn sends, one after the other, before it replies; their answers are appended to the reply. */
  serverRequests?: Array<{ method: string; params: unknown }>;
  /** Tokens each turn reports in `thread/tokenUsage/updated` (`last`; `total` is the thread's running sum, as Codex's). */
  usage?: { input: number; cachedInput?: number; output: number };
  /** The turn's usage is reported right after `turn/started` (then repeated, unchanged, at its end): a budget can trip mid-turn. */
  usageEarly?: boolean;
  /** Requests the fake acts on but never answers (a lost answer: the turn starts, its `turn/start` reply never comes). */
  dropReply?: string[];
  /** When set, `thread/resume` of any other id fails as for a thread that is gone. */
  knownThreads?: string[];
  /** Each turn starts this Node program in a session of its own (`setsid`, as a tool's daemon would) and writes its pid. */
  toolChild?: { code: string; pidFile: string };
  /** The turn never completes on its own: only `turn/interrupt` ends it (status `interrupted`). */
  hang?: boolean;
  /** As `hang`, from this turn of the process on (1-based): earlier turns complete. */
  hangFromTurn?: number;
  /** `turn/start` is taken this many ms after it arrives: the turn is only then listed, answered and played. */
  slowTurnStart?: number;
  /** Threads that exist before the process starts (a resumed session's history): completed turns with these final
   * replies, oldest first, and the thread's cumulative tokens. */
  history?: Record<string, { replies?: string[]; total?: { input: number; output: number } }>;
  /** `error` notifications each turn sends (a retried one has `willRetry`). */
  errors?: Array<{ message: string; willRetry: boolean }>;
  /** Each turn ends `failed` with this as the turn's `error`, with no reply (a final `error` notification, if any, is in `errors`). */
  failWith?: string;
  /** The `codexErrorInfo` of `failWith`'s turn error (e.g. `usageLimitExceeded`, D-312). */
  failInfo?: CodexErrorInfo;
  /** The reply of a turn whose prompt carries the step engines' retry note ("Your previous answer was rejected", D-312). */
  retryReply?: string;
  /** Each turn completes with no agent message. */
  noReply?: boolean;
  /** As a child: write the process's pid to this file at start. */
  pidFile?: string;
  /** As a child: a wedged server, it stays up when its stdin ends (only a kill ends it). */
  wedged?: boolean;
  /** A `model/rerouted` notification on each turn. */
  reroute?: { from: string; to: string };
  /** Requests the fake never answers (a server stuck on a call). */
  ignore?: string[];
  /** Exit with `code`, without answering, when this method arrives. */
  exitOn?: { method: string; code: number };
  /** The `account/rateLimits/read` result; an `account/rateLimits/updated` is sent with each turn when set. */
  rateLimits?: GetAccountRateLimitsResponse;
  /** The `account/rateLimits/updated` sent with each turn instead of `rateLimits.rateLimits` (a sparse rolling update). */
  rateLimitsUpdate?: RateLimitSnapshot;
  /** No account signed in: `account/rateLimits/read` gets the real server's -32600 (probed on 0.173.0, D-303). */
  signedOut?: boolean;
  /** The `model/list` ids (default `gpt-6.2-sol`, `gpt-6.2-astra`). */
  models?: string[];
  /** Frames written right after `initialized`: notifications sbrain does not read, unknown fields, garbage lines. */
  greet?: string[];
  /**
   * `review/start` (D-309): the review turn's `exitedReviewMode` text (default `no issues found`). A review turn plays
   * like a turn (tools, usage, failWith, hang), opens with `enteredReviewMode` and ends with `exitedReviewMode` instead
   * of an agent message.
   */
  review?: string;
}

type Frame = Record<string, unknown>;
export const FAKE_CODEX_HOME = '/fake/codex-home';
const nowS = (): number => Math.floor(Date.now() / 1000);

/** A Thread with every field the protocol requires, as `thread/start` returns it. */
export function fakeThread(id: string, cwd: string, model: string, turns: Turn[] = []): Thread {
  return {
    id, sessionId: id, forkedFromId: null, parentThreadId: null, preview: '', ephemeral: false, section: null, sectionEnteredAt: null,
    projectId: null, historyMode: 'paginated', modelProvider: 'openai', model, reasoningEffort: 'medium', createdAt: nowS(),
    updatedAt: nowS(), recencyAt: null, status: { type: 'idle' }, path: null, cwd, cliVersion: '0.173.0', originator: 'codex_fake',
    source: 'appServer', threadSource: null, agentNickname: null, agentRole: null, gitInfo: null, name: null, turns,
  };
}

function fakeTurn(id: string, status: Turn['status'], items: ThreadItem[] = [], error: string | null = null, info: CodexErrorInfo | null = null): Turn {
  return { id, rootTurnId: id, items, itemsView: 'full', status,
    error: error === null ? null : { message: error, codexErrorInfo: info, additionalDetails: null, misalignment: null }, startedAt: nowS(),
    completedAt: status === 'inProgress' ? null : nowS(), durationMs: status === 'inProgress' ? null : 1 };
}

const toolItem = (id: string, name: string, status: 'inProgress' | 'completed'): ThreadItem => {
  const [server, tool] = name.includes('/') ? name.split('/', 2) as [string, string] : ['sbrain', name];
  return { type: 'mcpToolCall', id, server, environmentId: null, tool, status, arguments: {}, appContext: null, mcpAppUi: null,
    pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: status === 'completed' ? 1 : null };
};

const messageItem = (id: string, text: string): ThreadItem =>
  ({ type: 'agentMessage', id, text, moderation: null, phase: 'final_answer', memoryCitation: null, delivery: null, questions: null });

/**
 * Serves one connection: reads frames from `input` (the client's writes), writes to `output`. `exit` is called for
 * `exitOn` (a child exits with the code; in process the test closes the streams).
 */
export function serveFakeAppServer(input: Readable, output: Writable, script: FakeScript = {},
  o: { exit?: (code: number) => void; log?: (frame: Frame) => void } = {}): void {
  const framing = script.framing ?? 'line';
  let batch: string[] = [];
  const write = (frame: Frame): void => {
    const line = `${JSON.stringify(frame)}\n`;
    if (framing === 'line') output.write(line);
    else if (framing === 'split') {
      const bytes = Buffer.from(line); // byte cuts: a multi-byte character can straddle two writes
      for (let i = 0; i < bytes.length; i += 3) output.write(bytes.subarray(i, i + 3));
    }
    else {
      if (batch.length === 0) setImmediate(() => { output.write(batch.join('')); batch = []; });
      batch.push(line);
    }
  };
  const respond = <K extends keyof ClientRequestMap>(id: RequestId, m: K, result: ClientRequestMap[K]['result']): void => {
    if (script.dropReply?.includes(m) !== true) write({ id, result });
  };
  const fail = (id: RequestId, code: number, message: string): void => write({ id, error: { code, message } });
  const notify = <K extends keyof ServerNotificationMap>(method: K, params: ServerNotificationMap[K]): void =>
    write({ method, params, emittedAtMs: Date.now() });

  let initialized = false;
  let nextServerId = 0;
  let seq = 0;
  const answers = new Map<string, (f: Frame) => void>();
  const ask = (method: keyof ServerRequestMap | string, params: unknown): Promise<Frame> => new Promise((resolve) => {
    const id = `srv-${nextServerId++}`;
    answers.set(id, resolve);
    write({ id, method, params });
  });
  const threads = new Map<string, { cwd: string; model: string; turns: Turn[]; total: TokenUsageBreakdown }>();
  const zero = (): TokenUsageBreakdown => ({ totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0,
    reasoningOutputTokens: 0 });
  for (const [threadId, h] of Object.entries(script.history ?? {})) {
    const turns = (h.replies ?? []).map((text, i) => fakeTurn(`turn-old-${i + 1}`, 'completed', [messageItem(`item-old-${i + 1}`, text)]));
    const u = h.total ?? { input: 0, output: 0 };
    threads.set(threadId, { cwd: '/', model: 'gpt-6.2-sol', turns,
      total: { ...zero(), totalTokens: u.input + u.output, inputTokens: u.input, outputTokens: u.output } });
  }
  const running = new Map<string, () => void>(); // turn id → interrupt
  let turnsPlayed = 0;

  async function playTurn(threadId: string, turn: Turn, review: string | null = null, retry = false): Promise<void> {
    const t = threads.get(threadId)!;
    const nth = ++turnsPlayed;
    notify('turn/started', { threadId, turn });
    const items: ThreadItem[] = [];
    if (review !== null) {
      const entered: ThreadItem = { type: 'enteredReviewMode', id: `item-${++seq}`, review };
      items.push(entered);
      notify('item/completed', { item: entered, threadId, turnId: turn.id, completedAtMs: Date.now() });
    }
    if (script.toolChild !== undefined) {
      const c = spawn(process.execPath, ['-e', script.toolChild.code], { stdio: 'ignore', detached: true });
      c.unref();
      writeFileSync(script.toolChild.pidFile, String(c.pid));
    }
    const u = script.usage ?? { input: 100, output: 10 };
    const last = { totalTokens: u.input + u.output, inputTokens: u.input, cachedInputTokens: u.cachedInput ?? 0,
      cacheWriteInputTokens: 0, outputTokens: u.output, reasoningOutputTokens: 0 };
    const reportUsage = (add: boolean): void => {
      if (add) {
        t.total = { totalTokens: t.total.totalTokens + last.totalTokens, inputTokens: t.total.inputTokens + last.inputTokens,
          cachedInputTokens: t.total.cachedInputTokens + last.cachedInputTokens, cacheWriteInputTokens: 0,
          outputTokens: t.total.outputTokens + last.outputTokens, reasoningOutputTokens: 0 };
      }
      notify('thread/tokenUsage/updated', { threadId, turnId: turn.id, tokenUsage: { total: { ...t.total }, last, modelContextWindow: 400_000 } });
    };
    if (script.usageEarly === true) reportUsage(true);
    if (script.reroute !== undefined) {
      notify('model/rerouted', { threadId, turnId: turn.id, fromModel: script.reroute.from, toModel: script.reroute.to, reason: 'highRiskCyberActivity' });
    }
    const update = script.rateLimitsUpdate ?? script.rateLimits?.rateLimits;
    if (update !== undefined) notify('account/rateLimits/updated', { rateLimits: update });
    for (const name of script.tools ?? []) {
      const id = `item-${++seq}`;
      notify('item/started', { item: toolItem(id, name, 'inProgress'), threadId, turnId: turn.id, startedAtMs: Date.now() });
      const done = toolItem(id, name, 'completed');
      items.push(done);
      notify('item/completed', { item: done, threadId, turnId: turn.id, completedAtMs: Date.now() });
    }
    const answered: unknown[] = [];
    for (const r of script.serverRequests ?? []) {
      const a = await ask(r.method, r.params);
      answered.push('error' in a ? { error: a['error'] } : { result: a['result'] });
    }
    const turnError = (message: string): TurnError => ({ message, codexErrorInfo: null, additionalDetails: null, misalignment: null });
    for (const e of script.errors ?? []) notify('error', { error: turnError(e.message), willRetry: e.willRetry, threadId, turnId: turn.id });
    let interrupted = false;
    if (script.hang === true || (script.hangFromTurn !== undefined && nth >= script.hangFromTurn)) await new Promise<void>((resolve) => running.set(turn.id, () => { interrupted = true; resolve(); }));
    if (!interrupted && script.failWith === undefined && script.noReply !== true && review !== null) {
      const exited: ThreadItem = { type: 'exitedReviewMode', id: `item-${++seq}`, review: script.review ?? 'no issues found' };
      items.push(exited);
      notify('item/completed', { item: exited, threadId, turnId: turn.id, completedAtMs: Date.now() });
    } else if (!interrupted && script.failWith === undefined && script.noReply !== true) {
      const reply = retry && script.retryReply !== undefined ? script.retryReply : (script.reply ?? 'done');
      const text = answered.length === 0 ? reply : `${reply} ${JSON.stringify(answered)}`;
      const id = `item-${++seq}`;
      notify('item/started', { item: messageItem(id, ''), threadId, turnId: turn.id, startedAtMs: Date.now() });
      const msg = messageItem(id, text);
      items.push(msg);
      notify('item/completed', { item: msg, threadId, turnId: turn.id, completedAtMs: Date.now() });
    }
    running.delete(turn.id);
    reportUsage(script.usageEarly !== true);
    const failed = script.failWith !== undefined && !interrupted;
    const finished = fakeTurn(turn.id, interrupted ? 'interrupted' : failed ? 'failed' : 'completed', items, failed ? script.failWith! : null,
      failed ? script.failInfo ?? null : null);
    const i = t.turns.findIndex((x) => x.id === turn.id);
    t.turns[i] = finished;
    notify('turn/completed', { threadId, turn: finished });
  }

  function onRequest(id: RequestId, method: string, params: Frame): void {
    if (script.exitOn?.method === method) return o.exit?.(script.exitOn.code);
    if (script.ignore?.includes(method) === true) return;
    if (method === 'initialize') {
      initialized = true;
      return respond(id, 'initialize', { userAgent: 'codex_fake/0.173.0', codexHome: FAKE_CODEX_HOME, platformFamily: 'unix',
        platformOs: process.platform === 'darwin' ? 'macos' : 'linux' } satisfies InitializeResponse);
    }
    if (!initialized) return fail(id, -32600, 'Not initialized');
    switch (method) {
      case 'thread/start':
      case 'thread/resume': {
        const threadId = method === 'thread/resume' ? String(params['threadId']) : `thread-${++seq}`;
        if (method === 'thread/resume' && script.knownThreads !== undefined && !script.knownThreads.includes(threadId)) {
          return fail(id, -32600, `no rollout found for thread id ${threadId}`);
        }
        const model = typeof params['model'] === 'string' ? params['model'] : 'gpt-6.2-sol';
        const cwd = typeof params['cwd'] === 'string' ? params['cwd'] : '/';
        const t = threads.get(threadId) ?? { cwd, model, turns: [], total: zero() };
        threads.set(threadId, t);
        const r: ThreadStartResponse = { thread: fakeThread(threadId, t.cwd, t.model), model: t.model, modelProvider: 'openai', serviceTier: null,
          disabledPluginIds: [], cwd: t.cwd, instructionSources: [], approvalPolicy: 'never', approvalsReviewer: 'user',
          sandbox: { type: 'dangerFullAccess' }, reasoningEffort: 'medium' };
        if (method === 'thread/resume') {
          respond(id, 'thread/resume', { ...r, thread: fakeThread(threadId, t.cwd, t.model, t.turns), collaborationMode: null,
            turnsBackwardsCursor: null, itemsBackwardsCursor: null });
        } else {
          respond(id, 'thread/start', r);
          notify('thread/started', { thread: r.thread });
        }
        return;
      }
      case 'turn/start': {
        const threadId = String(params['threadId']);
        const t = threads.get(threadId);
        if (t === undefined) return fail(id, -32600, `thread not found: ${threadId}`);
        const take = (): void => {
          const turn = fakeTurn(`turn-${++seq}`, 'inProgress');
          t.turns.push(turn);
          respond(id, 'turn/start', { turn } satisfies TurnStartResponse);
          const input = JSON.stringify(params['input'] ?? []);
          void playTurn(threadId, turn, null, input.includes('Your previous answer was rejected'));
        };
        if (script.slowTurnStart === undefined) take();
        else setTimeout(take, script.slowTurnStart);
        return;
      }
      case 'review/start': {
        const threadId = String(params['threadId']);
        const t = threads.get(threadId);
        if (t === undefined) return fail(id, -32600, `thread not found: ${threadId}`);
        const target = params['target'] as { type?: string; branch?: string } | undefined;
        if (target?.type !== 'baseBranch' || typeof target.branch !== 'string') return fail(id, -32600, 'Invalid request: target');
        const turn = fakeTurn(`turn-${++seq}`, 'inProgress');
        t.turns.push(turn);
        respond(id, 'review/start', { turn, reviewThreadId: threadId } satisfies ReviewStartResponse);
        void playTurn(threadId, turn, `changes against ${target.branch}`);
        return;
      }
      case 'turn/interrupt': {
        running.get(String(params['turnId']))?.();
        return respond(id, 'turn/interrupt', {});
      }
      case 'thread/read': {
        const threadId = String(params['threadId']);
        const t = threads.get(threadId);
        if (t === undefined) return fail(id, -32600, `thread not found: ${threadId}`);
        return respond(id, 'thread/read', { thread: fakeThread(threadId, t.cwd, t.model, params['includeTurns'] === true ? t.turns : []) } satisfies ThreadReadResponse);
      }
      case 'thread/turns/list': {
        const t = threads.get(String(params['threadId']));
        if (t === undefined) return fail(id, -32600, 'thread not found');
        const limit = typeof params['limit'] === 'number' ? params['limit'] : t.turns.length;
        const data = (params['sortDirection'] === 'asc' ? [...t.turns] : [...t.turns].reverse()).slice(0, limit);
        return respond(id, 'thread/turns/list', { data, nextCursor: null, backwardsCursor: null } satisfies ThreadTurnsListResponse);
      }
      case 'account/rateLimits/read': {
        if (script.signedOut === true) return fail(id, -32600, 'codex account authentication required to read rate limits');
        const empty: GetAccountRateLimitsResponse = { ordinaryUsageAllowed: true, rateLimitsByLimitId: null, rateLimitResetCredits: null,
          accountId: null, rateLimitUpsell: null, rateLimits: { limitId: 'codex', limitName: null, normalModelSlug: null, primary: null,
            secondary: null, credits: null, individualLimit: null, spendControlReached: null, planType: 'plus', rateLimitReachedType: null } };
        return respond(id, 'account/rateLimits/read', script.rateLimits ?? empty);
      }
      case 'model/list': {
        const data = (script.models ?? ['gpt-6.2-sol', 'gpt-6.2-astra']).map((m, i) => ({ id: m, model: m, upgrade: null, upgradeInfo: null,
          availabilityNux: null, displayName: m, description: '', modelSpecialty: null, hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }, { reasoningEffort: 'high', description: '' }],
          defaultReasoningEffort: 'medium', inputModalities: ['text' as const], supportsPersonality: false, multiAgentVersion: null,
          additionalSpeedTiers: [], serviceTiers: [], defaultServiceTier: null, availableAccessPrograms: null, isDefault: i === 0 }));
        return respond(id, 'model/list', { data, nextCursor: null } satisfies ModelListResponse);
      }
      case 'account/read':
        return respond(id, 'account/read', { account: { type: 'chatgpt', email: null, planType: 'plus', workspaceName: null }, userId: null,
          requiresOpenaiAuth: true });
      default:
        // What the real server answers when a request does not deserialize into its ClientRequest enum.
        return fail(id, -32600, `Invalid request: unknown variant \`${method}\``);
    }
  }

  let buf = '';
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line === '') continue;
      let f: Frame;
      try {
        f = JSON.parse(line) as Frame;
      } catch {
        continue;
      }
      o.log?.(f);
      const id = f['id'] as RequestId | undefined;
      if (typeof f['method'] === 'string' && id !== undefined) onRequest(id, f['method'], (f['params'] ?? {}) as Frame);
      else if (f['method'] === 'initialized') for (const g of script.greet ?? []) output.write(g.endsWith('\n') ? g : `${g}\n`);
      else if (id !== undefined && answers.has(String(id))) {
        const resolve = answers.get(String(id))!;
        answers.delete(String(id));
        resolve(f);
      }
    }
  });
}

const SELF = fileURLToPath(import.meta.url);
const SBRAIN_DIR = join(SELF, '..', '..', '..');

/**
 * A stand-in `codex` at `<dir>/<name>`: a shell script that records how it was started (its cwd, then each argument, one
 * per line in `<name>.argv`, its env in `<name>.env`, one `K=V` per line), then runs this fake with `script`, logging received
 * frames to `<name>.frames.jsonl`. The fake's own variables are set by the script, after the env was recorded, so the
 * record is exactly what the driver passed (its allowlist, D-301).
 */
export function writeFakeCodexBin(dir: string, name: string, script: FakeScript): { bin: string; argv: string; env: string; frames: string } {
  const bin = join(dir, name);
  const files = { argv: `${bin}.argv`, env: `${bin}.env`, frames: `${bin}.frames.jsonl`, script: `${bin}.script.json` };
  writeFileSync(files.script, JSON.stringify(script));
  const q = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
  writeFileSync(bin, ['#!/bin/sh', `pwd > ${q(files.argv)}`, `for a in "$@"; do printf '%s\\n' "$a" >> ${q(files.argv)}; done`,
    `/usr/bin/env > ${q(files.env)}`, `cd ${q(SBRAIN_DIR)} || exit 70`,
    `FAKE_CODEX_SCRIPT="$(cat ${q(files.script)})" FAKE_CODEX_LOG=${q(files.frames)} exec ${q(process.execPath)} --import tsx ${q(SELF)}`, ''].join('\n'));
  chmodSync(bin, 0o755);
  return { bin, argv: files.argv, env: files.env, frames: files.frames };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const script = JSON.parse(process.env['FAKE_CODEX_SCRIPT'] ?? '{}') as FakeScript;
  const logFile = process.env['FAKE_CODEX_LOG'];
  if (script.pidFile !== undefined) writeFileSync(script.pidFile, String(process.pid));
  serveFakeAppServer(process.stdin, process.stdout, script, {
    exit: (code) => process.exit(code),
    ...(logFile === undefined ? {} : { log: (f: Frame) => appendFileSync(logFile, `${JSON.stringify(f)}\n`) }),
  });
  if (script.wedged === true) setInterval(() => undefined, 1 << 30); // stays up after stdin ends: only a kill ends it
  else process.stdin.on('end', () => process.exit(0)); // the client closed stdin: the session is over, as with the real server
}
