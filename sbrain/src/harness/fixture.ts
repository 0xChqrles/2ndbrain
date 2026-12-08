// The `fixture` agent engine (D-74): no model, fully deterministic. Background sessions (missions, their reports, the
// heartbeat, inbound sessions) reach it through fixtureDriver, the CodingAgentDriver (./driver.ts, plan M1) that runs
// the scripted `agentRunScript` (MCP tool calls over the real endpoint, D-327) or answers with `agentRunReply`, so CI
// exercises the gate's tools (auth, the evaluated action, the outbox) without a model or the network.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { register } from '../core/children.js';
import type { CodingAgentDriver } from './driver.js';

export interface FixtureEngine {
  kind: 'fixture';
  /**
   * An owner turn's reply (a cockpit or Telegram conversation, D-279), so the replay harness can run one end to end
   * without a model; absent, an owner turn on the fixture engine fails. A script (a recorded or scripted turn, D-351)
   * runs through the fixture driver: its MCP calls over the real endpoint, then its text as the reply.
   */
  turnReply?: string | ((ctx: { agentId: string; message: string }) => string | AgentScript);
  /**
   * A background session's last message (a heartbeat, a mission, a mission's review; plan A8, A9), so a test can run
   * one through serve without a model; absent, a background run on the fixture engine fails.
   */
  agentRunReply?: FixtureFinal | ((ctx: { agentId: string; purpose: string; prompt: string; cwd: string }) => FixtureFinal | Promise<FixtureFinal>);
  /**
   * A background session's script (an inbound session's, D-327): the MCP tool calls it makes over the real endpoint,
   * in order, then its last message. Null for a session it does not script: `agentRunReply` answers that one. A call the
   * gate answers with an error fails the session (a scripted session is a test's, and must not go wrong silently).
   */
  agentRunScript?: (ctx: { agentId: string; purpose: string; prompt: string; cwd: string }) => AgentScript | null | Promise<AgentScript | null>;
}

/**
 * A session's last message: a text, or an object, which stands for the structured answer an output schema asks for
 * (an inbound session's or a mission's note, D-344) and is returned as its JSON, as the engines return it.
 */
export type FixtureFinal = string | Record<string, unknown>;

const finalText = (f: FixtureFinal): string => (typeof f === 'string' ? f : JSON.stringify(f));

/**
 * A scripted session: its tool calls (`name` without the `mcp__sbrain__` prefix), then its last message. `{{draft_id}}`
 * in a call's arguments stands for the draft the last `message_draft` call returned (to `message_send` it).
 */
export interface AgentScript {
  calls: readonly { name: string; arguments: Record<string, unknown> }[];
  text: FixtureFinal;
  /**
   * Files the session writes before its calls (`path` relative to its cwd), whole: each is an `Edit` tool call when the
   * file exists and a `Write` when it does not, whose path is in the turn's `touched` (the per-turn knowledge commit, D-342).
   */
  edits?: readonly { path: string; text: string }[];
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
          const touched: string[] = [];
          if (script !== null) {
            if ((script.delayMs ?? 0) > 0) await thinking(script.delayMs ?? 0, abort.signal);
            for (const e of script.edits ?? []) {
              const path = resolve(o.cwd, e.path);
              // Claude edits a file that exists with Edit and makes one with Write (the curator's tool log, D-351).
              const name = existsSync(path) ? 'Edit' : 'Write';
              mkdirSync(dirname(path), { recursive: true });
              writeFileSync(path, e.text);
              toolCalls.push(name);
              touched.push(path);
              t.onEvent?.({ kind: 'tool_call', name, item: 'tool_use', paths: [path] });
            }
            const mcp = mcpClient(o.mcpUrl, o.sessionToken, abort.signal);
            await mcp.init();
            let draftId = ''; // the last message_draft's, for `{{draft_id}}` in a later call (message_send, D-334)
            for (const c of script.calls) {
              toolCalls.push(`mcp__sbrain__${c.name}`);
              t.onEvent?.({ kind: 'tool_call', name: `mcp__sbrain__${c.name}` });
              const r = await mcp.post('tools/call', { name: c.name, arguments: withDraft(c.arguments, draftId) });
              if (r?.error || r?.result?.isError === true) {
                const why = r?.error?.message ?? r?.result?.content?.find((x) => x.type === 'text')?.text ?? 'error';
                throw new Error(`fixture ${c.name}: ${why}`.slice(0, 300));
              }
              const out = JSON.parse(r?.result?.content?.find((x) => x.type === 'text')?.text ?? '{}') as { draft_id?: unknown };
              if (c.name === 'message_draft' && typeof out.draft_id === 'string') draftId = out.draft_id;
            }
            text = finalText(script.text);
          } else if (reply !== undefined) {
            text = finalText(typeof reply === 'function' ? await reply(ctx) : reply);
          } else {
            throw new Error('background agent runs need the claude-cli engine');
          }
          t.onEvent?.({ kind: 'finished', isError: false });
          return { ok: true, text, toolCalls, durationMs: Date.now() - started, ...(touched.length > 0 ? { touched } : {}) };
        },
        interrupt: () => abort.abort(),
        usage: () => null,
        close: async () => undefined,
      };
    },
  };
}

/** The arguments with `{{draft_id}}` in a string replaced by the last draft's id. */
function withDraft(args: Record<string, unknown>, draftId: string): Record<string, unknown> {
  const fill = (v: unknown): unknown => typeof v === 'string' ? v.replaceAll('{{draft_id}}', draftId)
    : Array.isArray(v) ? v.map(fill) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v;
  return fill(args) as Record<string, unknown>;
}

interface RpcReply {
  result?: { tools?: { name: string }[]; content?: { type: string; text: string }[]; isError?: boolean };
  error?: { code: number; message: string };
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
