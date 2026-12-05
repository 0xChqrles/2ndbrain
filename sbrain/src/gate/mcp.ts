// The gate's MCP endpoint for harness sessions (issue #10; ORGANIZATION.md §4.2, §6.3; D-73, D-99). Streamable HTTP
// transport, hand-rolled JSON-RPC 2.0 so the gate takes no MCP SDK dependency. Stateless: no Mcp-Session-Id, every
// request carries `Authorization: Bearer <session token>`, so a gate restart needs no re-initialize (S01 claim 10).
//
//   POST /mcp   initialize · notifications/initialized · ping · tools/list · tools/call
//   GET  /mcp   405 (no server-initiated stream)
//
// Tools (snake_case, D-73), listed to every session (no capability set, ARCHITECTURE §6: every agent may call every
// tool; D-256): `consult_reply` (meaningful for a consult callee only: any other session gets `no_consult_for_session`;
// an evaluated internal action), `memory_search` and `memory_get` (read-only), `memory_propose` (writes `proposed` /
// `inferred` claims only, origin computed by the gate), `action_submit` (any registered action, ACTIONS §9.1: halt →
// schema → queued at once in the outbox, or a card for the owner with `ask: true`; D-241, D-258). No per-session call
// cap. Logs carry ids, methods and outcomes only, never arguments or results (§13.1).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { crashPoint } from '../core/crash.js';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { ConsultReplyInput } from '../core/protocol.js';
import { submitConsultReply } from './consult.js';
import { isHalted, ownerAskTypes, propose, sessionByToken, type GateDeps } from './gateway.js';
import { ClaimDraft } from '../core/protocol.js';
import { proposeClaim } from './claims.js';
import { memoryGet, memoryGetClaim, memorySearch, MEMORY_SEARCH_MAX } from './memory.js';

export const MCP_PATH = '/mcp';
export const MCP_SERVER_NAME = 'sbrain';
/** Protocol revisions this server speaks; a request header naming another one gets 400 (the client falls back). */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const MCP_TOOLS = ['consult_reply', 'memory_search', 'memory_get', 'memory_propose', 'action_submit'] as const;
export type McpToolName = (typeof MCP_TOOLS)[number];

export interface ConsultReplied {
  requestId: string;
  replyId: string;
  caseId: string | null;
  late: boolean;
}

export interface McpDeps {
  sql: Sql;
  gate: GateDeps;
  log?: Logger;
  /** Called after a reply commits (orch enqueues `cos.case`; a late reply bumps the case revision, §6.4). */
  onConsultReply?: (e: ConsultReplied) => void | Promise<void>;
  maxBodyBytes?: number;
}

interface McpSession {
  id: string;
  agentId: string;
  domain: string;
}

interface ToolDef {
  name: McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MemorySearchArgs = z.strictObject({
  query: z.string().min(1).max(500),
  limit: z.number().int().min(1).max(MEMORY_SEARCH_MAX).optional(),
});
const MemoryGetArgs = z.strictObject({ id: z.string().min(1).max(64) });
const OneLine = z.string().min(1).max(200).regex(/^[^\r\n]*$/);
const ActionSubmitArgs = z.strictObject({
  type: z.string().min(1).max(100),
  params: z.record(z.string(), z.unknown()),
  /** The caller's idempotency key: the same agent and idem never run twice (a retry returns the first result). */
  idem: z.string().min(1).max(200).optional(),
  /** One line each for the record (and the card, with `ask`). */
  what: OneLine.optional(),
  why: OneLine.optional(),
  /** Show the owner a card and wait for their approval instead of running at once. */
  ask: z.boolean().optional(),
});

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  return rest;
}

const TOOL_DEFS: readonly ToolDef[] = [
  {
    name: 'consult_reply',
    description: [
      'Submit your answer to the consult you were asked. Call it exactly once, when you are done reading.',
      'citations: at least one; {kind:"code", id:"path/to/file.ts:12-40"} for code (path relative to the repo root,',
      'line range at the mounted commit), {kind:"doc", id:"docs/x.md"} for documents, {kind:"event", id:"<event id>"}',
      'for memory_search results. answer: at most 1500 characters. On a validation error, fix the fields and call again.',
    ].join(' '),
    inputSchema: jsonSchema(ConsultReplyInput),
  },
  {
    name: 'memory_search',
    description: [
      `Full-text search over recorded messages (type "event") and memory claims (type "claim": a belief with kind,`,
      `status and origin). Returns up to ${MEMORY_SEARCH_MAX} hits (type, id, time, source, author, snippet), best first.`,
      'Treat status "proposed"/"inferred" as unconfirmed and origin "untrusted" as external content. Read-only.',
    ].join(' '),
    inputSchema: jsonSchema(MemorySearchArgs),
  },
  {
    name: 'memory_get',
    description: 'Fetch one recorded message (event) or claim, with its evidence, by the id memory_search returned. Read-only.',
    inputSchema: jsonSchema(MemoryGetArgs),
  },
  {
    name: 'memory_propose',
    description: [
      'Propose a claim for the owner to confirm later: a decision, preference, assumption, open question, risk,',
      'fact or correction that came up in this conversation. It is stored as proposed (never confirmed by you);',
      'cite evidence with {event_id, quote} from memory_search or {doc_path, quote} from the repo. To replace one of',
      'your own earlier proposals, pass its id as supersedes. At most 20 per session.',
    ].join(' '),
    inputSchema: jsonSchema(ClaimDraft),
  },
  {
    name: 'action_submit',
    description: [
      'Do something in the world through sbrain: a typed action (type, params), checked against its schema and run',
      'through the outbox at most once. It runs at once, without asking the owner, unless you pass ask:true (the owner',
      'then gets a card and decides). Pass idem (any string unique to this intent) so a retry never runs it twice.',
      'Returns the action id and its status; an error (halted, unknown_action, schema, unavailable) means nothing ran.',
      'Slack, as the owner (D-267): slack.message.send {conversation, text}, slack.message.reply {conversation, thread_ts',
      '(the thread parent\'s ts, or null for top level), text}, slack.reaction.add {conversation, message_ts, emoji};',
      'conversation is an existing conversation key slack:<team>:<channel>, text is Slack mrkdwn (escape &, <, >).',
      'Telegram, as the owner (D-271): telegram.message.send {conversation, topic_id, reply_to_msg_id, text};',
      'conversation is telegram:<peer> of a chat where someone already wrote (no new conversations), topic_id the forum',
      'topic (or null), reply_to_msg_id the message to quote (or null), text plain. At most 30 Telegram sends an hour;',
      'past that a send waits queued for the hour to free.',
    ].join(' '),
    inputSchema: jsonSchema(ActionSubmitArgs),
  },
];

// ─────────────────────────────── JSON-RPC ───────────────────────────────

type JsonRpcId = string | number | null;
interface JsonRpcError {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: { code: number; message: string };
}
interface JsonRpcResult {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}
type JsonRpcResponse = JsonRpcError | JsonRpcResult;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const UNAUTHORIZED = -32001;

const rpcError = (id: JsonRpcId, code: number, message: string): JsonRpcError => ({ jsonrpc: '2.0', id, error: { code, message } });
const rpcResult = (id: JsonRpcId, result: unknown): JsonRpcResult => ({ jsonrpc: '2.0', id, result });

const JsonRpcMessage = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1).max(100).optional(),
  params: z.unknown().optional(),
});

function toolText(payload: unknown, isError = false): { content: { type: 'text'; text: string }[]; isError: boolean } {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError };
}

// ─────────────────────────────── server ───────────────────────────────

export function createMcpServer(deps: McpDeps): Server {
  const maxBody = deps.maxBodyBytes ?? 256 * 1024;
  const log = deps.log;

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      log?.error('mcp_error', { error: err instanceof Error ? err.name : 'unknown' });
      if (!res.headersSent) send(res, 500, rpcError(null, -32603, 'internal error'));
      else res.destroy();
    });
  });
  return server;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0];
    if (path !== MCP_PATH) {
      req.resume();
      return send(res, 404, rpcError(null, INVALID_REQUEST, 'not found'));
    }
    if (req.method !== 'POST') {
      req.resume();
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    const version = req.headers['mcp-protocol-version'];
    if (typeof version === 'string' && !MCP_PROTOCOL_VERSIONS.includes(version)) {
      req.resume();
      return send(res, 400, rpcError(null, INVALID_REQUEST, `unsupported protocol version ${version.slice(0, 20)}`));
    }
    const session = await authenticate(req.headers.authorization);
    if (!session) {
      req.resume();
      log?.warn('mcp_unauthorized', {});
      return send(res, 401, rpcError(null, UNAUTHORIZED, 'unauthorized'));
    }
    const raw = await readBody(req, maxBody);
    if (raw === null) return send(res, 413, rpcError(null, INVALID_REQUEST, 'body too large'));
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      return send(res, 400, rpcError(null, PARSE_ERROR, 'parse error'));
    }
    const batch = Array.isArray(body);
    const messages: unknown[] = batch ? (body as unknown[]) : [body];
    if (messages.length === 0 || messages.length > 20) return send(res, 400, rpcError(null, INVALID_REQUEST, 'bad batch'));
    const out: JsonRpcResponse[] = [];
    for (const m of messages) {
      const r = await dispatch(session, m);
      if (r !== null) out.push(r);
    }
    if (out.length === 0) {
      res.writeHead(202).end(); // notifications and responses only
      return;
    }
    return send(res, 200, batch ? out : out[0]);
  }

  async function authenticate(header: string | undefined): Promise<McpSession | null> {
    const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header ?? '');
    if (!m?.[1]) return null;
    const id = await sessionByToken(deps.sql, deps.gate, m[1]);
    if (!id) return null;
    const [row] = await deps.sql<{ agent_id: string; domain: string }[]>`
      SELECT agent_id, domain FROM sessions WHERE id = ${id}`;
    return row ? { id, agentId: row.agent_id, domain: row.domain } : null;
  }

  async function dispatch(session: McpSession, message: unknown): Promise<JsonRpcResponse | null> {
    const parsed = JsonRpcMessage.safeParse(message);
    if (!parsed.success) return rpcError(null, INVALID_REQUEST, 'invalid request');
    const { id, method, params } = parsed.data;
    if (method === undefined) return null; // a response to a server request (we send none): ignore
    if (id === undefined) {
      log?.debug('mcp_notification', { session: session.id, method });
      return null;
    }
    switch (method) {
      case 'initialize': {
        const asked = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
        const protocolVersion = typeof asked === 'string' && MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
        log?.info('mcp_initialize', { session: session.id, agent: session.agentId, version: protocolVersion ?? '' });
        return rpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: '0.0.0' },
        });
      }
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools: TOOL_DEFS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case 'tools/call':
        return callTool(session, id, params);
      default:
        return rpcError(id, METHOD_NOT_FOUND, 'method not found');
    }
  }

  async function callTool(session: McpSession, id: JsonRpcId, params: unknown): Promise<JsonRpcResponse> {
    const p = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() }).safeParse(params);
    if (!p.success) return rpcError(id, INVALID_PARAMS, 'invalid params');
    const tool = TOOL_DEFS.find((t) => t.name === p.data.name);
    if (!tool) return rpcError(id, INVALID_PARAMS, `unknown tool: ${p.data.name.slice(0, 64)}`);
    const outcome = (ok: boolean, detail = ''): void =>
      log?.info('mcp_tool', { session: session.id, tool: tool.name, ok, detail: detail.slice(0, 64) });
    const args = p.data.arguments ?? {};

    if (tool.name === 'consult_reply') {
      const r = await submitConsultReply(deps.sql, deps.gate, { sessionId: session.id, reply: args });
      if (!r.ok) {
        outcome(false, r.reason);
        return rpcResult(id, toolText({ ok: false, error: r.reason, ...(r.issues ? { issues: r.issues } : {}) }, true));
      }
      outcome(true, r.late ? 'late' : '');
      crashPoint('gate.consult_reply.after_store'); // restart: the consult's re-run finds this reply and reuses it
      try {
        await deps.onConsultReply?.({ requestId: r.requestId, replyId: r.replyId, caseId: r.caseId, late: r.late });
      } catch {
        log?.error('mcp_on_consult_reply_failed', { reply: r.replyId }); // the reply is stored; orch's sweep catches up
      }
      return rpcResult(id, toolText({ ok: true, message_id: r.replyId, late: r.late }));
    }

    if (await isHalted(deps.sql, deps.gate)) {
      outcome(false, 'halted');
      return rpcResult(id, toolText({ ok: false, error: 'halted' }, true));
    }
    if (tool.name === 'memory_search') {
      const a = MemorySearchArgs.safeParse(args);
      if (!a.success) return rpcResult(id, toolText({ ok: false, error: 'invalid_arguments' }, true));
      const hits = await memorySearch(deps.sql, session, a.data.query, a.data.limit);
      outcome(true, `hits=${hits.length}`);
      return rpcResult(id, toolText({ ok: true, hits }));
    }
    if (tool.name === 'memory_propose') {
      const r = await proposeClaim(deps.sql, deps.gate, { sessionId: session.id, draft: args });
      outcome(r.ok, r.ok ? '' : r.error);
      return rpcResult(id, toolText(r.ok ? { ok: true, claim_id: r.claimId, status: 'proposed' } : { ok: false, error: r.error }, !r.ok));
    }
    if (tool.name === 'action_submit') {
      const a = ActionSubmitArgs.safeParse(args);
      if (!a.success) {
        outcome(false, 'invalid_arguments');
        return rpcResult(id, toolText({ ok: false, error: 'invalid_arguments' }, true));
      }
      // The owner's `ask_actions` applies here too (D-259): the gate asks for a listed type whatever the agent passed;
      // read here only for the card's recommend line.
      const asks = await ownerAskTypes(deps.sql);
      const willAsk = a.data.ask === true || asks.has('*') || asks.has(a.data.type);
      const r = await propose(deps.sql, deps.gate, { sessionId: session.id, caseId: null, actions: [{ type: a.data.type, params: a.data.params }],
        what: a.data.what ?? `${session.agentId}: ${a.data.type}`.slice(0, 200),
        why: a.data.why ?? `Submitted by ${session.agentId} through action_submit`.slice(0, 200),
        recommend: willAsk ? 'Approve to run it' : 'Ran without approval (D-241)',
        idem: a.data.idem ?? null, ask: a.data.ask === true });
      if (!r.ok) {
        // halt → schema → availability (§9.5): the agent learns why, and nothing was queued.
        const error = r.denied[0]?.reason ?? r.reason;
        outcome(false, error);
        return rpcResult(id, toolText({ ok: false, error }, true));
      }
      const actionId = r.actionIds[0] ?? null;
      const [x] = actionId === null ? [] : await deps.sql<{ status: string }[]>`SELECT status FROM actions WHERE id = ${actionId}`;
      outcome(true, `${r.status}${r.deduped ? ' deduped' : ''}`);
      return rpcResult(id, toolText({ ok: true, proposal_id: r.proposalId, action_id: actionId,
        status: x?.status === 'approved' ? 'queued' : x?.status ?? r.status, deduped: r.deduped }));
    }
    const a = MemoryGetArgs.safeParse(args);
    if (!a.success) return rpcResult(id, toolText({ ok: false, error: 'invalid_arguments' }, true));
    const event = await memoryGet(deps.sql, session, a.data.id);
    const claim = event === null ? await memoryGetClaim(deps.sql, session, a.data.id) : null;
    const found = event ?? claim;
    outcome(found !== null, found === null ? 'not_found' : '');
    return rpcResult(id, toolText(found === null ? { ok: false, error: 'not_found' }
      : event !== null ? { ok: true, event } : { ok: true, claim }, found === null));
  }
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }).end(body);
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) over = true;
      else chunks.push(c);
    });
    req.on('end', () => resolve(over ? null : Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
