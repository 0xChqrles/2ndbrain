// The `fixture` Lead engine (D-74): no model, fully deterministic. It plays a Lead against the real MCP endpoint over
// HTTP (initialize → tools/list → tools/call consult_reply) with a scripted reply, so CI exercises the whole consult
// path (auth, tool listing, the evaluated action, the agent_messages rows) without a model or the network. Background
// sessions (missions, their reports, the heartbeat) reach it through fixtureDriver, the CodingAgentDriver (./driver.ts,
// plan M1) that answers with the scripted `agentRunReply`.

import { register } from '../core/children.js';
import type { CodingAgentDriver } from './driver.js';
import type { LeadPromptInput } from './prompt.js';

/** The tools a consult needs from the gate's listing (every session sees every tool, §5.2). */
const CONSULT_TOOLS = ['consult_reply', 'memory_search', 'memory_get'] as const;

export interface FixtureEngine {
  kind: 'fixture';
  /** The consult_reply arguments, or a function of the question and the Lead's worktree. */
  reply: unknown | ((ctx: { question: string; cwd: string }) => unknown | Promise<unknown>);
  /**
   * Thinking time before the Lead answers (a number, or a function called once per run), so a test
   * can halt mid-consult (S-halt). While it waits, the run is a registered child: a halt kills it as it would kill a
   * Lead session (core/children.ts).
   */
  delayMs?: number | (() => number);
  /**
   * An owner turn's reply (a cockpit or Telegram conversation, D-279), so the replay harness can run one end to end
   * without a model; absent, an owner turn on the fixture engine fails.
   */
  turnReply?: string | ((ctx: { agentId: string; message: string }) => string);
  /**
   * A background session's last message (a heartbeat, a mission, a mission's review; plan A8, A9), so a test can run
   * one through serve without a model; absent, a background run on the fixture engine fails.
   */
  agentRunReply?: string | ((ctx: { agentId: string; purpose: string; prompt: string; cwd: string }) => string | Promise<string>);
}

/**
 * The fixture's CodingAgentDriver: each turn answers with `agentRunReply` (given the session's agent, purpose and
 * working directory and the turn's prompt), no process, no usage, no engine session. Without a scripted reply, or for
 * a session that does not say who runs it, the open fails as a background run on the fixture engine always has.
 */
export function fixtureDriver(engine: FixtureEngine): CodingAgentDriver {
  return {
    engine: 'fixture',
    async open(o) {
      const reply = engine.agentRunReply;
      const who = o.who;
      if (reply === undefined || who === undefined) throw new Error('background agent runs need the claude-cli engine');
      return {
        engine: 'fixture',
        engineSessionId: null,
        async turn(prompt, t) {
          const started = Date.now();
          const text = typeof reply === 'function' ? await reply({ agentId: who.agentId, purpose: who.purpose, prompt, cwd: o.cwd }) : reply;
          t.onEvent?.({ kind: 'finished', isError: false });
          return { ok: true, text, toolCalls: [], durationMs: Date.now() - started };
        },
        interrupt: () => undefined,
        usage: () => null,
        close: async () => undefined,
      };
    },
  };
}

export interface FixtureOutcome {
  replyMessageId: string | null;
  replyErrors: string[];
  toolCalls: string[];
  tools: string[];
}

interface RpcReply {
  result?: { tools?: { name: string }[]; content?: { type: string; text: string }[]; isError?: boolean };
  error?: { code: number; message: string };
}

export async function runFixture(engine: FixtureEngine,
  i: LeadPromptInput & { sessionToken: string; mcpUrl: string; cwd: string; idleMs?: number | undefined; signal?: AbortSignal })
  : Promise<FixtureOutcome> {
  // A scripted fixture makes no progress between its calls: the idle limit bounds the whole run (tests only).
  const limits = [...(i.signal ? [i.signal] : []), ...(i.idleMs !== undefined ? [AbortSignal.timeout(i.idleMs)] : [])];
  const signal = AbortSignal.any(limits);
  let nextId = 1;
  let protocolVersion: string | null = null;
  const post = async (method: string, params?: unknown, notify = false): Promise<RpcReply | null> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: `Bearer ${i.sessionToken}`,
    };
    if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;
    const body = notify ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: nextId++, method, params };
    const res = await fetch(i.mcpUrl, { method: 'POST', headers, body: JSON.stringify(body), signal });
    if (res.status === 202) return null;
    if (!res.ok) throw new Error(`mcp ${method}: HTTP ${res.status}`);
    return (await res.json()) as RpcReply;
  };


  const delay = typeof engine.delayMs === 'function' ? engine.delayMs() : engine.delayMs ?? 0;
  if (delay > 0) await thinking(delay, signal);

  const init = await post('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'sbrain-fixture-lead', version: '0' } });
  protocolVersion = (init?.result as { protocolVersion?: string } | undefined)?.protocolVersion ?? '2025-06-18';
  await post('notifications/initialized', undefined, true);
  const listed = await post('tools/list', {});
  const tools = (listed?.result?.tools ?? []).map((t) => t.name).sort();
  const out: FixtureOutcome = { replyMessageId: null, replyErrors: [], toolCalls: [], tools };
  if (!CONSULT_TOOLS.every((t) => tools.includes(t))) {
    out.replyErrors.push(`tools: ${tools.join(',')}`);
    return out;
  }

  const args = typeof engine.reply === 'function'
    ? await (engine.reply as (ctx: { question: string; cwd: string }) => unknown)({ question: i.question, cwd: i.cwd })
    : engine.reply;
  out.toolCalls.push('mcp__sbrain__consult_reply');
  const r = await post('tools/call', { name: 'consult_reply', arguments: args });
  const text = r?.result?.content?.find((c) => c.type === 'text')?.text ?? '';
  let payload: { ok?: boolean; message_id?: string; error?: string } = {};
  try {
    payload = JSON.parse(text) as typeof payload;
  } catch {
    // leave empty
  }
  if (r?.error) out.replyErrors.push(r.error.message);
  else if (payload.ok === true && typeof payload.message_id === 'string') out.replyMessageId = payload.message_id;
  else out.replyErrors.push(payload.error ?? 'unparseable');
  return out;
}

/** Waits `ms`, as a killable child: a halt's killAll() aborts the wait (the run then fails like a killed session). */
async function thinking(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const listeners: (() => void)[] = [];
    let done = false;
    const finish = (err: Error | null): void => {
      if (done) return;
      done = true;
      clearTimeout(t);
      signal.removeEventListener('abort', onAbort);
      for (const l of listeners) l();
      if (err) reject(err);
      else resolve();
    };
    const t = setTimeout(() => finish(null), ms);
    const onAbort = (): void => finish(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    register({
      get exitCode() { return done ? 0 : null; },
      kill: () => { finish(Object.assign(new Error('killed by a halt'), { name: 'KilledError' })); return true; },
      once: (_e: 'exit', l: (...args: unknown[]) => void) => { listeners.push(() => l()); },
    });
  });
}
