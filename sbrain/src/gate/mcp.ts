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
// schema → queued at once in the outbox, or a card for the owner with `ask: true`; D-241, D-258), and the agent
// session tools of step 2 (§5.1, plan A7, D-277): `consult_request` (any agent session, bounds §6.3; the callee runs
// through the `runConsult` hook and the caller holds ≤ 90 s for the reply), `mission_start` (queued at once, §10.1),
// `notify_owner` (through the notifier), `case_get` and `case_update`. The tools that write orch's tables (missions,
// jobs, notifications, cases) call orch through `AgentTools` hooks (writer matrix, G10).
//
// Exactly-once for effecting tools (action_submit, mission_start, notify_owner): their idempotency key is derived from
// the calling activation, never random: (the session's agent, its run's trigger, or the consult it answers, or the
// session itself) plus the call (the agent's `idem`, else a hash of the arguments). A crashed activation's re-run gets a
// new session under the same trigger, so the same call finds the first effect. No per-session call cap. Logs carry
// ids, methods and outcomes only, never arguments or results (§13.1).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { crashPoint } from '../core/crash.js';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { canonicalJson, sha256, type JsonObject } from '../core/hash.js';
import { ConsultReplyInput, ConsultRequest, type ConsultReply } from '../core/protocol.js';
import { awaitConsultReply, CONSULT_BOUNDS, consultRequest, submitConsultReply } from './consult.js';
import { isHalted, ownerAskTypes, propose, sessionByToken, type GateDeps } from './gateway.js';
import { ClaimDraft } from '../core/protocol.js';
import { proposeClaim } from './claims.js';
import { memoryGet, memoryGetClaim, memorySearch, MEMORY_SEARCH_MAX } from './memory.js';

export const MCP_PATH = '/mcp';
export const MCP_SERVER_NAME = 'sbrain';
/** Protocol revisions this server speaks; a request header naming another one gets 400 (the client falls back). */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const MCP_TOOLS = ['consult_reply', 'memory_search', 'memory_get', 'memory_propose', 'action_submit', 'consult_request',
  'mission_start', 'notify_owner', 'case_get', 'case_update'] as const;
export type McpToolName = (typeof MCP_TOOLS)[number];

export interface ConsultReplied {
  requestId: string;
  replyId: string;
  caseId: string | null;
  late: boolean;
}

/** A consult the gate just opened for `consult_request`: run its callee (serve: the agent session, in the background). */
export interface ConsultToRun {
  messageId: string;
  caseId: string | null;
  request: ConsultRequest;
  deadline: Date;
  /** The callee session: its token is shown once, here; the runner closes the session when the callee ends. */
  callee: { agentId: string; sessionId: string; token: string; budgetTokens: number };
}

export type ToolResult<T extends object> = ({ ok: true } & T) | { ok: false; error: string };

/**
 * What the agent session tools need from orch (it owns missions, jobs, notifications and cases; the writer matrix,
 * test/writers.test.ts, G10) and from serve (the consult callee's harness). serve fills them once orch is built; a
 * tool whose hook is missing answers `unavailable` and does nothing.
 */
export interface AgentTools {
  runConsult?: (c: ConsultToRun) => void;
  missionStart?: (i: { sessionId: string; agentId: string; ownerAgent: string; brief: JsonObject; idemKey: string })
    => Promise<ToolResult<{ mission_id: string; status: string; deduped: boolean }>>;
  notifyOwner?: (i: { agentId: string; text: string; when: 'now' | 'brief'; dedupKey: string })
    => Promise<ToolResult<{ notification_id: string; delivery: string; deduped: boolean }>>;
  caseGet?: (caseId: string) => Promise<ToolResult<{ case: JsonObject }>>;
  caseUpdate?: (i: { agentId: string; caseId: string; op: 'close' | 'restart'; revision: number | null })
    => Promise<ToolResult<{ state: string; revision: number }>>;
}

export interface McpDeps {
  sql: Sql;
  gate: GateDeps;
  log?: Logger;
  /** Called after a reply commits (orch enqueues `cos.case`; a late reply bumps the case revision, §6.4). */
  onConsultReply?: (e: ConsultReplied) => void | Promise<void>;
  /** The agent session tools' hooks (read at each call, so serve may fill the object after the server starts). */
  tools?: AgentTools;
  /** The longest `consult_request` hold, ≤ CONSULT_BOUNDS.maxHoldMs (tests shorten it). */
  consultHoldMs?: number;
  maxBodyBytes?: number;
}

interface McpSession {
  id: string;
  agentId: string;
  domain: string;
  caseId: string | null;
}

/**
 * The activation a session belongs to, for the idempotency of effecting tools (D-277): the run it was minted for (its
 * agent and trigger: a re-run after a crash has the same), else the consult it answers, else the session itself (an
 * owner's `chat` or `attach` session, one conversation).
 */
export async function activationOf(sql: Sql, sessionId: string): Promise<string> {
  const [run] = await sql<{ agent_id: string; trigger_kind: string; trigger_ref: string }[]>`
    SELECT agent_id, trigger_kind, trigger_ref::text FROM runs WHERE session_id = ${sessionId} ORDER BY started_at, id LIMIT 1`;
  if (run) return `run:${run.agent_id}:${run.trigger_kind}:${run.trigger_ref}`;
  const [consult] = await sql<{ id: string }[]>`
    SELECT id::text FROM agent_messages WHERE kind = 'consult.request' AND body->'gate'->>'callee_session' = ${sessionId}`;
  if (consult) return `consult:${consult.id}`;
  return `session:${sessionId}`;
}

/** The idempotency key of one effecting call: the agent, its activation, the tool and the call's own key. */
export function effectKey(agentId: string, activation: string, tool: string, call: string): string {
  return `k:${sha256(canonicalJson({ agent: agentId, activation, tool, call })).toString('hex')}`;
}

/** The call's own key: the agent's `idem`, else the arguments (without `idem`) in canonical form. */
function callKey(args: Record<string, unknown>): string {
  const { idem, ...rest } = args;
  return typeof idem === 'string' ? `idem:${idem}` : `args:${sha256(canonicalJson(rest as JsonObject)).toString('hex')}`;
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

const AgentId = z.string().regex(/^[a-z][a-z0-9_.:-]{0,63}$/);
const Idem = z.string().min(1).max(200);
const ConsultRequestArgs = z.strictObject({
  to_agent: AgentId,
  question: z.string().min(1).max(2000),
  why: z.string().max(300).optional(),
  want: ConsultRequest.shape.want.optional(),
  mode: ConsultRequest.shape.mode.optional(),
  /** How long to wait for the answer before `pending` (seconds, ≤ 90). */
  wait_s: z.number().int().min(0).max(90).optional(),
});
const MissionStartArgs = z.strictObject({
  brief: z.string().min(1).max(8000),
  title: OneLine.optional(),
  /** The agent the mission reports to (default: the caller). */
  owner_agent: AgentId.optional(),
  /** A project repository to work on (`owner/name`), else a scratch directory. */
  repo: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/).optional(),
  idem: Idem.optional(),
});
const NotifyOwnerArgs = z.strictObject({
  text: z.string().min(1).max(3500),
  /** `now` (default): as soon as the owner's attention rules allow; `brief`: in the next daily brief. */
  when: z.enum(['now', 'brief']).optional(),
  idem: Idem.optional(),
});
const CaseGetArgs = z.strictObject({ case_id: z.uuid() });
const CaseUpdateArgs = z.strictObject({
  case_id: z.uuid(),
  /** `close`: close it silently (nothing goes out); `restart`: a case a halt paused starts again where it stopped. */
  op: z.enum(['close', 'restart']),
  /** The revision case_get showed: the update applies only if the case is still at it. */
  revision: z.number().int().nonnegative().optional(),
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
  {
    name: 'consult_request',
    description: [
      'Ask another agent (to_agent: a project Lead pl:<project>, lead:pro, lead:perso, cos) a question and get its',
      'structured answer (verdict, answer, citations). want: feasibility | facts | options | risk_check | review |',
      'estimate | mission_brief | errand (hand the work over to it) | status; mode quick (default) or thorough. Waits',
      'up to wait_s seconds (default 60, at most 90); if the answer is not there yet the status is "pending": call',
      'consult_request again with the same to_agent and question to read it (it is asked once). Bounds: depth 3, three',
      'consults per turn, five open per case.',
    ].join(' '),
    inputSchema: jsonSchema(ConsultRequestArgs),
  },
  {
    name: 'mission_start',
    description: [
      'Start a mission: a separate agent session that works on a brief (a piece of work with a clear outcome) in its',
      'own directory or a worktree of repo, and reports to owner_agent (default: you). Queued at once, without',
      'approval. The same call twice in this turn starts one mission; pass a different idem to start another.',
      'Returns the mission id and its status.',
    ].join(' '),
    inputSchema: jsonSchema(MissionStartArgs),
  },
  {
    name: 'notify_owner',
    description: [
      'Tell the owner something: what you did, what you found, what needs them. Delivered by sbrain\'s notifier, which',
      'follows the owner\'s focus and quiet hours; when: "brief" puts it in the next daily brief instead. The same text',
      'twice in this turn is sent once. Do not use it to answer the owner in a conversation they are having with you.',
    ].join(' '),
    inputSchema: jsonSchema(NotifyOwnerArgs),
  },
  {
    name: 'case_get',
    description: [
      'Read a case (an ask to the owner that came in): its state and revision, the ask, who sent it, the thread,',
      'its consults and proposals with what each action did. Read-only.',
    ].join(' '),
    inputSchema: jsonSchema(CaseGetArgs),
  },
  {
    name: 'case_update',
    description: [
      'Change a case: op "close" closes it silently (no reply goes out; only before a proposal, or when a halt',
      'paused it); op "restart" starts a case a halt paused again where it stopped. Pass the revision case_get',
      'showed, so a case that moved meanwhile is left alone. sbrain\'s case pipeline sends the replies: never send a',
      'case\'s reply yourself with action_submit.',
    ].join(' '),
    inputSchema: jsonSchema(CaseUpdateArgs),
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
    const [row] = await deps.sql<{ agent_id: string; domain: string; case_id: string | null }[]>`
      SELECT agent_id, domain, case_id FROM sessions WHERE id = ${id}`;
    return row ? { id, agentId: row.agent_id, domain: row.domain, caseId: row.case_id } : null;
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
      // The idem is the activation's (D-277): a re-run of a crashed turn submits the same call under the same key.
      const idem = effectKey(session.agentId, await activationOf(deps.sql, session.id), 'action_submit',
        callKey({ type: a.data.type, params: a.data.params, ...(a.data.idem ? { idem: a.data.idem } : {}) }));
      const r = await propose(deps.sql, deps.gate, { sessionId: session.id, caseId: null, actions: [{ type: a.data.type, params: a.data.params }],
        what: a.data.what ?? `${session.agentId}: ${a.data.type}`.slice(0, 200),
        why: a.data.why ?? `Submitted by ${session.agentId} through action_submit`.slice(0, 200),
        recommend: willAsk ? 'Approve to run it' : 'Ran without approval (D-241)',
        idem, ask: a.data.ask === true });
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
    if (tool.name === 'consult_request') return consultRequestTool(session, id, args, outcome);
    if (tool.name === 'mission_start' || tool.name === 'notify_owner' || tool.name === 'case_get' || tool.name === 'case_update') {
      const r = await orchTool(session, tool.name, args);
      outcome(r.ok, r.ok ? '' : r.error);
      return rpcResult(id, toolText(r, !r.ok));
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

  /**
   * `consult_request`: the gate opens the consult (bounds, callee session) and serve runs the callee in the background;
   * the caller holds for the reply. Asking the same question of the same agent again in this activation's tree reads
   * the first consult (the gate's duplicate check) rather than starting a second one.
   */
  async function consultRequestTool(session: McpSession, id: JsonRpcId, args: Record<string, unknown>,
    outcome: (ok: boolean, detail?: string) => void): Promise<JsonRpcResponse> {
    const fail = (error: string): JsonRpcResponse => {
      outcome(false, error);
      return rpcResult(id, toolText({ ok: false, error }, true));
    };
    const a = ConsultRequestArgs.safeParse(args);
    if (!a.success) return fail('invalid_arguments');
    const run = deps.tools?.runConsult;
    if (!run) return fail('unavailable');
    const request: ConsultRequest = { v: 1, question: a.data.question, why: a.data.why ?? '', want: a.data.want ?? 'facts',
      mode: a.data.mode ?? 'quick', context_refs: [] };
    const r = await consultRequest(deps.sql, deps.gate, { fromSessionId: session.id, toAgent: a.data.to_agent, caseId: session.caseId,
      request });
    let messageId: string;
    if (r.ok) {
      messageId = r.messageId;
      try {
        run({ messageId, caseId: session.caseId, request, deadline: r.deadline, callee: r.callee });
      } catch {
        log?.error('mcp_run_consult_failed', { consult: messageId }); // the request times out; boot recovery cancels it
      }
    } else if (r.reason === 'duplicate' && r.existing) {
      messageId = r.existing;
    } else {
      return fail(r.reason);
    }
    const holdMs = Math.min((a.data.wait_s ?? 60) * 1000, deps.consultHoldMs ?? CONSULT_BOUNDS.maxHoldMs);
    const got = await awaitConsultReply(deps.sql, deps.gate, { messageId, holdMs });
    outcome(true, got.status);
    const reply = (x: ConsultReply): JsonObject => x as unknown as JsonObject;
    return rpcResult(id, toolText(got.status === 'answered'
      ? { ok: true, consult_id: messageId, status: 'answered', late: got.late, reply: reply(got.reply) }
      : got.status === 'pending'
        ? { ok: true, consult_id: messageId, status: 'pending', deadline: got.deadline.toISOString(),
          next: 'Call consult_request again with the same to_agent and question to read the answer.' }
        : { ok: true, consult_id: messageId, status: got.status }));
  }

  /** The tools orch carries out (AgentTools hooks); the gate validates, derives the idempotency key and checks halt. */
  async function orchTool(session: McpSession, name: 'mission_start' | 'notify_owner' | 'case_get' | 'case_update',
    args: Record<string, unknown>): Promise<ToolResult<object>> {
    const tools = deps.tools ?? {};
    const key = async (tool: string, call: Record<string, unknown>): Promise<string> =>
      effectKey(session.agentId, await activationOf(deps.sql, session.id), tool, callKey(call));
    if (name === 'mission_start') {
      const a = MissionStartArgs.safeParse(args);
      if (!a.success) return { ok: false, error: 'invalid_arguments' };
      if (!tools.missionStart) return { ok: false, error: 'unavailable' };
      const brief: JsonObject = { v: 1, title: a.data.title ?? null, brief: a.data.brief, repo: a.data.repo ?? null };
      return tools.missionStart({ sessionId: session.id, agentId: session.agentId, ownerAgent: a.data.owner_agent ?? session.agentId,
        brief, idemKey: await key('mission_start', args) });
    }
    if (name === 'notify_owner') {
      const a = NotifyOwnerArgs.safeParse(args);
      if (!a.success) return { ok: false, error: 'invalid_arguments' };
      if (!tools.notifyOwner) return { ok: false, error: 'unavailable' };
      return tools.notifyOwner({ agentId: session.agentId, text: a.data.text, when: a.data.when ?? 'now',
        dedupKey: await key('notify_owner', args) });
    }
    if (name === 'case_get') {
      const a = CaseGetArgs.safeParse(args);
      if (!a.success) return { ok: false, error: 'invalid_arguments' };
      if (!tools.caseGet) return { ok: false, error: 'unavailable' };
      return tools.caseGet(a.data.case_id);
    }
    const a = CaseUpdateArgs.safeParse(args);
    if (!a.success) return { ok: false, error: 'invalid_arguments' };
    if (!tools.caseUpdate) return { ok: false, error: 'unavailable' };
    return tools.caseUpdate({ agentId: session.agentId, caseId: a.data.case_id, op: a.data.op, revision: a.data.revision ?? null });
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
