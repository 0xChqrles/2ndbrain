// The `fixture` Lead engine (D-74): no model, fully deterministic. It plays a Lead against the real MCP endpoint over
// HTTP (initialize → tools/list → tools/call consult_reply) with a scripted reply, so CI exercises the whole consult
// path (auth, tool listing, the evaluated action, the agent_messages rows) without a model or the network. Background
// sessions (missions, their reports, the heartbeat, inbound sessions) reach it through fixtureDriver, the
// CodingAgentDriver (./driver.ts, plan M1) that runs the scripted `agentRunScript` (MCP tool calls over the real
// endpoint, D-327) or answers with `agentRunReply`.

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
  /**
   * A background session's script (an inbound session's, D-327): the MCP tool calls it makes over the real endpoint,
   * in order, then its last message. Null for a session it does not script: `agentRunReply` answers that one. A call the
   * gate answers with an error fails the session (a scripted session is a test's, and must not go wrong silently).
   */
  agentRunScript?: (ctx: { agentId: string; purpose: string; prompt: string; cwd: string }) => AgentScript | null | Promise<AgentScript | null>;
}

/** A scripted session: its tool calls (`name` without the `mcp__sbrain__` prefix), then its last message. */
export interface AgentScript {
  calls: readonly { name: string; arguments: Record<string, unknown> }[];
  text: string;
  /** Thinking time before the first call, as a killable child (a halt can land mid-session, S-halt). */
  delayMs?: number;
}

/**
 * The fixture's CodingAgentDriver: each turn runs the `agentRunScript` of the session's agent and purpose over the
 * session's MCP endpoint, or answers with `agentRunReply`; no process, no usage, no engine session. Without either, or
 * for a session that does not say who runs it, the open fails as a background run on the fixture engine always has.
 */
export function fixtureDriver(engine: FixtureEngine): CodingAgentDriver {
  return {
    engine: 'fixture',
    async open(o) {
      const reply = engine.agentRunReply;
      const scripted = engine.agentRunScript;
      const who = o.who;
      if ((reply === undefined && scripted === undefined) || who === undefined) {
        throw new Error('background agent runs need the claude-cli engine');
      }
      const abort = new AbortController();
      return {
        engine: 'fixture',
        engineSessionId: null,
        async turn(prompt, t) {
          const started = Date.now();
          const ctx = { agentId: who.agentId, purpose: who.purpose, prompt, cwd: o.cwd };
          const script = scripted ? await scripted(ctx) : null;
          let text: string;
          const toolCalls: string[] = [];
          if (script !== null) {
            if ((script.delayMs ?? 0) > 0) await thinking(script.delayMs ?? 0, abort.signal);
            const mcp = mcpClient(o.mcpUrl, o.sessionToken, abort.signal);
            await mcp.init();
            for (const c of script.calls) {
              toolCalls.push(`mcp__sbrain__${c.name}`);
              t.onEvent?.({ kind: 'tool_call', name: `mcp__sbrain__${c.name}` });
              const r = await mcp.post('tools/call', { name: c.name, arguments: c.arguments });
              if (r?.error || r?.result?.isError === true) {
                const why = r?.error?.message ?? r?.result?.content?.find((x) => x.type === 'text')?.text ?? 'error';
                throw new Error(`fixture ${c.name}: ${why}`.slice(0, 300));
              }
            }
            text = script.text;
          } else if (reply !== undefined) {
            text = typeof reply === 'function' ? await reply(ctx) : reply;
          } else {
            throw new Error('background agent runs need the claude-cli engine');
          }
          t.onEvent?.({ kind: 'finished', isError: false });
          return { ok: true, text, toolCalls, durationMs: Date.now() - started };
        },
        interrupt: () => abort.abort(),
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
  const mcp = mcpClient(i.mcpUrl, i.sessionToken, signal);
  const post = mcp.post;

  const delay = typeof engine.delayMs === 'function' ? engine.delayMs() : engine.delayMs ?? 0;
  if (delay > 0) await thinking(delay, signal);

  await mcp.init();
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

/** A minimal MCP client over the gate's HTTP endpoint (JSON responses): initialize, then JSON-RPC posts. */
function mcpClient(url: string, token: string, signal: AbortSignal): {
  init(): Promise<void>;
  post(method: string, params?: unknown, notify?: boolean): Promise<RpcReply | null>;
} {
  let nextId = 1;
  let protocolVersion: string | null = null;
  const post = async (method: string, params?: unknown, notify = false): Promise<RpcReply | null> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`,
    };
    if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;
    const body = notify ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: nextId++, method, params };
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
    if (res.status === 202) return null;
    if (!res.ok) throw new Error(`mcp ${method}: HTTP ${res.status}`);
    return (await res.json()) as RpcReply;
  };
  return {
    post,
    async init() {
      const init = await post('initialize', { protocolVersion: '2025-06-18', capabilities: {},
        clientInfo: { name: 'sbrain-fixture', version: '0' } });
      protocolVersion = (init?.result as { protocolVersion?: string } | undefined)?.protocolVersion ?? '2025-06-18';
      await post('notifications/initialized', undefined, true);
    },
  };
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
