// The `fixture` Lead engine (D-74): no model, fully deterministic. It plays a Lead against the real MCP endpoint over
// HTTP (initialize → tools/list → tools/call consult_reply) with a scripted reply, so CI exercises the whole consult
// path (auth, tool listing, the evaluated action, the agent_messages rows) without Docker or the network.

import { LEAD_MCP_TOOLS } from './claude.js';
import type { LeadPromptInput } from './prompt.js';

export interface FixtureEngine {
  kind: 'fixture';
  /** The consult_reply arguments, or a function of the question and the read-only checkout. */
  reply: unknown | ((ctx: { question: string; repoDir: string }) => unknown | Promise<unknown>);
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
  i: LeadPromptInput & { sessionToken: string; mcpUrl: string; repoDir: string; timeoutMs: number; signal?: AbortSignal })
  : Promise<FixtureOutcome> {
  const signal = i.signal ? AbortSignal.any([i.signal, AbortSignal.timeout(i.timeoutMs)]) : AbortSignal.timeout(i.timeoutMs);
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

  const init = await post('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'sbrain-fixture-lead', version: '0' } });
  protocolVersion = (init?.result as { protocolVersion?: string } | undefined)?.protocolVersion ?? '2025-06-18';
  await post('notifications/initialized', undefined, true);
  const listed = await post('tools/list', {});
  const tools = (listed?.result?.tools ?? []).map((t) => t.name).sort();
  const out: FixtureOutcome = { replyMessageId: null, replyErrors: [], toolCalls: [], tools };
  if (!LEAD_MCP_TOOLS.every((t) => tools.includes(t))) {
    out.replyErrors.push(`tools: ${tools.join(',')}`);
    return out;
  }

  const args = typeof engine.reply === 'function'
    ? await (engine.reply as (ctx: { question: string; repoDir: string }) => unknown)({ question: i.question, repoDir: i.repoDir })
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
