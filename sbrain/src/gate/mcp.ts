// The gate's MCP endpoint for harness sessions (issue #10; ORGANIZATION.md §4.2, §6.3; D-73, D-99). Streamable HTTP
// transport, hand-rolled JSON-RPC 2.0 so the gate takes no MCP SDK dependency. Stateless: no Mcp-Session-Id, every
// request carries `Authorization: Bearer <session token>`, so a gate restart needs no re-initialize (S01 claim 10).
//
//   POST /mcp   initialize · notifications/initialized · ping · tools/list · tools/call
//   GET  /mcp   405 (no server-initiated stream)
//
// Tools (snake_case, D-73), listed to every session (no capability set, ARCHITECTURE §6: every agent may call every
// tool; D-256): `memory_search`, `memory_get`, `memory_state` and `message_find` (read-only; message_find reads the
// messages of a person, a source, a conversation or a period, newest first, D-430), `memory_propose` (writes `proposed` /
// `inferred` claims only, origin computed by the gate), `action_submit` (any registered action, ACTIONS §9.1: halt →
// schema → queued at once in the outbox; no approval cards, D-241, D-318), and the agent
// session tools of step 2 (§5.1, plan A7, D-277): `mission_start` (queued at once, §10.1), `notify_owner` (through the notifier),
// `message_draft` (the Writer's text for a message to a person, stored as a draft, gate/drafts.ts, D-333) and
// `message_send` (that draft, sent: the only way to a message to a person; action_submit refuses the four message
// types, D-334) and `handoff` (a piece of work to a Project Lead with a note, read by the Lead's next thread, D-340). The tools
// that write orch's tables (missions, jobs, notifications) or run a model (the Writer) call orch through `AgentTools`
// hooks (writer matrix, G10).
//
// Exactly-once for effecting tools (action_submit, mission_start, notify_owner, message_draft, message_send, handoff): their key is derived from
// the calling activation, never random: (the session's agent, the owner turn its bridge names, D-439, its run's trigger,
// or the session itself) plus the call (the agent's `idem`, else a hash of the arguments). A crashed activation's re-run gets a
// new session under the same trigger, so the same call finds the first effect. No per-session call cap. Logs carry
// ids, methods and outcomes only, never arguments or results (§13.1).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { canonicalJson, sha256, type JsonObject } from '../core/hash.js';
import { ACTIVATION_HEADER, activationOf, effectKey, NAMED_ACTIVATION_RE } from './activation.js';
import { isHalted, propose, sessionByToken, type GateDeps } from './gateway.js';
import { ClaimDraft } from '../core/protocol.js';
import { DRAFT_SEND_TYPES } from './actions.js';
import { draftMessage, MessageDraftArgs, MessageSendArgs, sendDraft, type WriterHook } from './drafts.js';
import { proposeClaim } from './claims.js';
import { aboutOwner, findMessages, LONG_ANSWER, memoryGet, memoryGetClaim, memoryGetFile, memoryGetMessage, memorySearch, MEMORY_SEARCH_DEFAULT,
  MESSAGE_FIND_DEFAULT, sessionScope, shownFile, THREAD_AROUND, TOPIC_DEFAULT } from './memory.js';
import { SHORT_LIST } from '../core/evidence.js';
import { moment, situationAt } from './state.js';

export const MCP_PATH = '/mcp';
export const MCP_SERVER_NAME = 'sbrain';
/** Protocol revisions this server speaks; a request header naming another one gets 400 (the client falls back). */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const MCP_TOOLS = ['memory_search', 'memory_get', 'memory_state', 'message_find', 'about_owner', 'memory_propose', 'action_submit',
  'mission_start', 'notify_owner', 'message_draft', 'message_send', 'handoff'] as const;
export type McpToolName = (typeof MCP_TOOLS)[number];
const READ_TOOLS: ReadonlySet<string> = new Set(['memory_search', 'memory_get', 'memory_state', 'message_find', 'about_owner'] satisfies McpToolName[]);

export type ToolResult<T extends object> = ({ ok: true } & T) | { ok: false; error: string };

/**
 * What the agent session tools need from orch (it owns missions, jobs and notifications; the writer matrix,
 * test/writers.test.ts, G10). serve fills them once orch is built; a tool whose hook is missing answers `unavailable`
 * and does nothing.
 */
export interface AgentTools {
  missionStart?: (i: { sessionId: string; agentId: string; ownerAgent: string; brief: JsonObject; idemKey: string })
    => Promise<ToolResult<{ mission_id: string; status: string; deduped: boolean }>>;
  notifyOwner?: (i: { sessionId: string; agentId: string; text: string; when: 'now' | 'brief'; urgent: boolean; dedupKey: string })
    => Promise<ToolResult<{ notification_id: string; delivery: string; deduped: boolean }>>;
  /** Runs the Writer for one draft (orch/agenttools.ts); the gate stores the draft (gate/drafts.ts). */
  draftMessage?: WriterHook;
  /** A `handoffs` row and one line in the Lead's topic, once per idempotency key (orch/agenttools.ts, D-340). */
  handoff?: (i: { sessionId: string; agentId: string; to: string; note: string; idemKey: string })
    => Promise<ToolResult<{ handoff_id: string; deduped: boolean }>>;
}

export interface McpDeps {
  sql: Sql;
  gate: GateDeps;
  log?: Logger;
  /** The agent session tools' hooks (read at each call, so serve may fill the object after the server starts). */
  tools?: AgentTools;
  maxBodyBytes?: number;
  /** The data dir: message_find and memory_get give an attachment's stored copy, <dataDir>/files/<sha256> (D-128, D-430). */
  dataDir?: string;
  /**
   * Sees every tool call after it ran, with its arguments and answer (the replay harness's agent recording, D-351).
   * Information only: it cannot change or refuse a call.
   */
  observe?: (c: { sessionId: string; agentId: string; tool: string; args: Record<string, unknown>; ok: boolean; result: unknown }) => void;
}

interface McpSession {
  id: string;
  agentId: string;
  domain: string;
  /** The activation the request named (`x-sbrain-activation`, D-439), or null: the session's own (activationOf). */
  activation: string | null;
}

export { activationOf, effectKey } from './activation.js';

/** The owner's zone (owner settings, else the gate's default): what a bare date means. */
async function ownerZone(deps: McpDeps): Promise<string> {
  const [r] = await deps.sql<{ zone: string | null }[]>`SELECT value #>> '{}' AS zone FROM owner_settings WHERE key = 'time_zone'`;
  return r?.zone ?? deps.gate.timeZone;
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
  query: z.string().min(1),
  /** How many hits (default MEMORY_SEARCH_DEFAULT; no maximum, D-319). */
  limit: z.number().int().min(1).optional(),
  /** Hits to skip, for the next page. */
  offset: z.number().int().min(0).optional(),
});
const MemoryStateArgs = z.strictObject({
  about: z.string().min(1),
  /** A local date (the end of that day) or an ISO time with its offset; default now. */
  at: z.string().min(1).optional(),
  sources: z.array(z.string().min(1)).min(1).optional(),
});
const MemoryGetArgs = z.strictObject({
  id: z.string().min(1),
  full_evidence: z.boolean().optional()
    .describe('A knowledge/ file only: true returns every citation list whole (thousands of record ids at times).'),
});
const MessageFindArgs = z.strictObject({
  from: z.string().min(1).optional()
    .describe('Who wrote it, as the owner says it: a first name, a nickname, a full name, a handle, an email address, '
      + 'a Slack user id, a people/ profile path or an entity id; "me" for the owner.'),
  source: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional()
    .describe('Where: "slack", "whatsapp", "telegram", "email", "imessage", "instagram", or a source id; a list for several.'),
  conversation: z.string().min(1).optional()
    .describe('Which conversation: part of its title ("general" finds #general), its conversation key, or "dm" for '
      + 'direct messages.'),
  query: z.string().min(1).optional().describe('Words of the message or of its subject. Messages that have them all come newest first; when '
    + 'none does, the ones that have the most telling of them, best first.'),
  match: z.enum(['all', 'any']).optional().describe('any: do not ask for every word of query, give the best matches (default all).'),
  since: z.string().min(1).optional().describe('From this day (YYYY-MM-DD, the owner\'s time zone) or this ISO time with its offset.'),
  until: z.string().min(1).optional().describe('Up to the end of this day (YYYY-MM-DD) or this ISO time with its offset.'),
  direction: z.enum(['in', 'out', 'any']).optional().describe('in: received; out: written by the owner; any (default).'),
  limit: z.number().int().min(1).optional().describe(`How many messages (default ${MESSAGE_FIND_DEFAULT}, ${TOPIC_DEFAULT} for best matches; no maximum).`),
  offset: z.number().int().min(0).optional().describe('Messages to skip: next_offset of the previous call, for the next page.'),
});
/** A line for the record: any length; the gate folds newlines to spaces (D-319). */
const OneLine = z.string().min(1);
const ActionSubmitArgs = z.strictObject({
  type: z.string().min(1),
  params: z.record(z.string(), z.unknown()),
  /**
   * The caller's own key for this call within its activation (D-277): the same agent, activation and idem never run
   * twice (a crashed activation's re-run returns the first result); another activation (the next owner turn) is another
   * effect. Without it the arguments are the call's key.
   */
  idem: z.string().min(1).max(200).optional(),
  /** One line each for the record. */
  what: OneLine.optional(),
  why: OneLine.optional(),
});

const AgentId = z.string().regex(/^[a-z][a-z0-9_.:-]{0,63}$/);
const Idem = z.string().min(1).max(200);
const MissionStartArgs = z.strictObject({
  brief: z.string().min(1),
  title: OneLine.optional(),
  /** The agent the mission reports to (default: the caller). */
  owner_agent: AgentId.optional(),
  /** A project repository to work on (`owner/name`), else a scratch directory. */
  repo: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/).optional(),
  idem: Idem.optional(),
});
const NotifyOwnerArgs = z.strictObject({
  text: z.string().min(1),
  /** `now` (default): as soon as the owner's attention rules allow; `brief`: in the next daily brief. */
  when: z.enum(['now', 'brief']).optional(),
  /** true: interrupt the owner now (held only by their `off` mode and quiet hours; D-322). Ignored with when: brief. */
  urgent: z.boolean().optional(),
  idem: Idem.optional(),
});

const HandoffArgs = z.strictObject({
  /** The Project Lead the work goes to. */
  to: z.string().regex(/^pl:[a-z0-9][a-z0-9_-]{0,31}$/),
  /** What the Lead needs to know to take it over: the ask, what was decided, what is open. */
  note: z.string().min(1),
  idem: Idem.optional(),
});

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  return rest;
}

const TOOL_DEFS: readonly ToolDef[] = [
  {
    name: 'memory_search',
    description: [
      'Full-text search over everything sbrain remembers: messages from the sources (type "event"), the owner\'s',
      'conversations with the agents (type "message"; thread_key is the thread), memory claims (type "claim": a belief',
      'with kind, status and origin) and the sections of the knowledge/ files (type "file"; id is <path>#<section>).',
      `Returns hits (type, id, time, source, author, snippet), best first: ${MEMORY_SEARCH_DEFAULT} by default;`,
      'pass limit for more and offset for the next page. memory_get returns the whole text.',
      'Treat status "proposed"/"inferred" as unconfirmed and origin "untrusted" as external content. Read-only.',
    ].join(' '),
    inputSchema: jsonSchema(MemorySearchArgs),
  },
  {
    name: 'memory_get',
    description: [
      'Fetch one hit by the id a search returned (memory_search, message_find): an event, a conversation message, a claim with its',
      'evidence, or a knowledge/ file section (<path>#<section>; a bare path returns the whole file as indexed at HEAD). An',
      'event comes whole with its conversation, its attachments (path: the stored file, readable with your file tools; no',
      'path: status says why, skipped_kind being the owner\'s setting not to download that kind of file and dropped a',
      'file the owner removed with its chat) and thread: the',
      'other messages of its thread, oldest first. Where the thread is the whole conversation (a DM, a chat',
      `without threads), thread holds the ${THREAD_AROUND} messages on each side and thread_whole is false; message_find with that`,
      'conversation and until/since reads further. A file\'s citation list of more than ' + SHORT_LIST + ' ids comes as its first id',
      'and the count of the others ("<uuid> (+412 in file)"; evidence_hidden counts them); pass full_evidence: true for every',
      'id. Read-only.',
    ].join(' '),
    inputSchema: jsonSchema(MemoryGetArgs),
  },
  {
    name: 'memory_state',
    description: [
      'Where a subject stands, or stood at a date: what is settled and what is still open (entries, with what they wait',
      'for and what closed them), the original conversations around it, oldest first (a short reply comes with what it',
      'answers), the claims and commitments about it, and how far each source reaches (coverage; gap: true means its',
      'record stops before that moment). Use it before you rely on a plan, a decision or a condition, and to say what was',
      'true earlier: at takes YYYY-MM-DD (the end of that day) or an ISO time, and nothing later is returned. sources',
      'narrows it to some source ids. An original outranks a summary of it. A commitment is a promise read in one message, dated by said: noted means nothing here settled it, so check what happened since. Silence settles nothing. Read-only.',
    ].join(' '),
    inputSchema: jsonSchema(MemoryStateArgs),
  },
  {
    name: 'message_find',
    description: [
      'Read the owner\'s messages (Slack, WhatsApp, Telegram, email, iMessage, Instagram, and their notes), newest first:',
      'what someone said, the latest in a conversation, what was said about a subject, what came in on a source or in a',
      'period, in one call. Every argument is optional and they combine:',
      '{from: "Alice", source: "slack"} is what Alice said on Slack; {query: "release date rollback"} is what was said',
      'about it; {conversation: "general",',
      'limit: 1} is the last message in #general; {from: "Alice", conversation: "dm"} is her direct messages. from takes',
      'the name the owner used, even a first name or a nickname: people lists everyone it may mean (name, profile, last',
      'message, sources), the latest first, and each message gives its author and profile. When people has several,',
      'tell them apart by the messages or ask the owner; to keep one, call again with from set to their profile path or',
      'one of their entities. Each message comes whole: id, at (UTC), source, conversation {key, type, title},',
      'thread_key and thread_size (memory_get <id> returns the thread), author, profile, direction, permalink, text and',
      'attachments (path: the stored file, readable with your file tools; no path: status says why, skipped_kind being',
      'the owner\'s setting not to download that kind of file, dropped a file the owner removed with its chat).',
      'next_offset pages further; note says why',
      'nothing matched, or what to try. People write in several languages: try the subject in the other one before you',
      'say there is nothing. A query alone leaves out the owner\'s chats with AI assistants and the news channels they',
      'follow: name the source ("chatgpt", "claude", "telegram") to search those. Read-only.',
    ].join(' '),
    inputSchema: jsonSchema(MessageFindArgs),
  },
  {
    name: 'about_owner',
    description: [
      'The owner\'s life, whole: who they are, how to answer them, what is going on now, what each person around them is like and',
      'where things stand between them, their loves, who cares about them and who does not, their tastes, their timeline. Takes no argument. Call it first for any question about',
      'the owner or the people in their life ("who are my exes", "where did I live in 2021"), before any search: messages hold',
      'words, not conclusions. profiles gives the page of each person named, for memory_get. Read-only.',
    ].join(' '),
    inputSchema: jsonSchema(z.strictObject({})),
  },
  {
    name: 'memory_propose',
    description: [
      'Propose a claim for the owner to confirm later: a decision, preference, assumption, open question, risk,',
      'fact or correction that came up in this conversation. It is stored as proposed (never confirmed by you);',
      'cite evidence with {event_id, quote} from memory_search or {doc_path, quote} from the repo. To replace one of',
      'your own earlier proposals, pass its id as supersedes.',
    ].join(' '),
    inputSchema: jsonSchema(ClaimDraft),
  },
  {
    name: 'action_submit',
    description: [
      'Do something in the world through sbrain: a typed action (type, params), checked against its schema and run',
      'through the outbox at most once. It runs at once, without asking the owner.',
      'Pass idem (any string unique to this intent) so a retry never runs it twice.',
      'Returns the action id and its status; an error (halted, unknown_action, schema, unavailable) means nothing ran.',
      'A message to a person (chat.send, slack.message.send, slack.message.reply, telegram.message.send,',
      'gmail.message.send, gmail.message.reply) is never sent here: use message_draft, then message_send. Slack, as the',
      'owner (D-267): slack.reaction.add {conversation, message_ts, emoji}, conversation a conversation key',
      'slack:<team>:<channel>. Gmail and Google Calendar, as the owner (D-367; account = the sign-in label, the',
      '<label> in gmail:<label>:… and gcal:<label>:… keys): gmail.thread.modify {account, thread_id, add, remove}',
      '(label ids or names: remove INBOX archives, remove UNREAD marks read); calendar.event.create {account,',
      'calendar_id ("primary"), summary, description, location, start, end (YYYY-MM-DD all day, else ISO time with',
      'offset), time_zone, attendees, video, send_updates "all"|"externalOnly"|"none"}; calendar.event.update',
      '{account, calendar_id, event_id, send_updates, and any of summary, description, location, start+end, time_zone,',
      'attendees (the whole list)}; calendar.event.respond {account, calendar_id, event_id, response',
      '"accepted"|"declined"|"tentative", comment, send_updates}. `sbrain calendar today|tomorrow` lists the meetings',
      'with these ids.',
    ].join(' '),
    inputSchema: jsonSchema(ActionSubmitArgs),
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
      'follows the owner\'s focus and quiet hours; urgent: true interrupts them now (a push, even in focus; only their',
      'off hours hold it), so use it when it cannot wait; when: "brief" puts it in the next daily brief instead. The',
      'same text twice in this turn is sent once. Do not use it to answer the owner in a conversation they are having with you.',
    ].join(' '),
    inputSchema: jsonSchema(NotifyOwnerArgs),
  },
  {
    name: 'message_draft',
    description: [
      'Get the text of a message to a person (a reply on Slack, Telegram or email, a new message) from the Writer, in the',
      'owner\'s voice: give a brief (what to say: the answer, the facts, any commitment and its deadline) and reply_to',
      '(the event id of the message answered) or conversation (a conversation key, for a new message). You decide what to',
      'say; the Writer decides how. Returns draft_id and text. Read it: to change it, call again with redo_of (the',
      'draft id) and feedback (what to change); never edit the text yourself. Then send it with message_send. The same',
      'call twice in this turn returns the first draft; pass idem for a second message to the same place. Messages to',
      'the owner never need a draft. An email reply: reply_to the email\'s event (it goes to everyone on it but the',
      'owner, in its thread). A new email: conversation gmail:<label>:to:<address>[,<address>…][:cc:<address>…] and',
      'subject; say in the brief that it is an email.',
    ].join(' '),
    inputSchema: jsonSchema(MessageDraftArgs),
  },
  {
    name: 'message_send',
    description: [
      'Send a draft message_draft returned, as the owner, where it belongs (the thread of the message it answers, or the',
      'conversation\'s top level): sbrain runs it at once, exactly once, without asking the owner. The same draft sent',
      'twice goes once. If someone wrote in that thread since the draft was made, it answers newer_inbound with the new',
      'event ids and sends nothing: read them and redo the draft (message_draft with redo_of and feedback).',
      'Returns the action id and its status.',
    ].join(' '),
    inputSchema: jsonSchema(MessageSendArgs),
  },
  {
    name: 'handoff',
    description: [
      'Hand a piece of work to a Project Lead (to: pl:<project>) with a note: the ask, what was decided, what is open.',
      'The Lead\'s next conversation, on any surface, starts with your note and this conversation so far; a line in its',
      'topic tells the owner. Nothing runs now: to get the work done without the owner, start a mission instead. The same',
      'call twice in this turn hands off once. Returns the handoff id.',
    ].join(' '),
    inputSchema: jsonSchema(HandoffArgs),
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
  // A transport bound only (the body is held in memory): the proxy's 32 MiB, never below what an action can carry (D-319).
  const maxBody = deps.maxBodyBytes ?? 32 * 1024 * 1024;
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
    const named = req.headers[ACTIVATION_HEADER];
    if (named !== undefined && (typeof named !== 'string' || !NAMED_ACTIVATION_RE.test(named))) {
      req.resume();
      return send(res, 400, rpcError(null, INVALID_REQUEST, `bad ${ACTIVATION_HEADER}`));
    }
    const session = await authenticate(req.headers.authorization, named ?? null);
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
    if (messages.length === 0) return send(res, 400, rpcError(null, INVALID_REQUEST, 'bad batch'));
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

  async function authenticate(header: string | undefined, activation: string | null): Promise<McpSession | null> {
    const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header ?? '');
    if (!m?.[1]) return null;
    const id = await sessionByToken(deps.sql, deps.gate, m[1]);
    if (!id) return null;
    const [row] = await deps.sql<{ agent_id: string; domain: string }[]>`
      SELECT agent_id, domain FROM sessions WHERE id = ${id}`;
    return row ? { id, agentId: row.agent_id, domain: row.domain, activation } : null;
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
        return rpcResult(id, { tools: TOOL_DEFS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema,
          ...(name === 'about_owner' || name === 'memory_get' ? { _meta: LONG_ANSWER } : {}),
          // Codex asks before every call of a tool that does not say it only reads.
          ...(READ_TOOLS.has(name) ? { annotations: { readOnlyHint: true, openWorldHint: false } } : {}) })) });
      case 'tools/call': {
        const r = await callTool(session, id, params);
        if (deps.observe && 'result' in r) {
          const p = params as { name?: unknown; arguments?: Record<string, unknown> } | undefined;
          const res = r.result as { content?: { text?: string }[]; isError?: boolean };
          deps.observe({ sessionId: session.id, agentId: session.agentId, tool: String(p?.name ?? ''), args: p?.arguments ?? {},
            ok: res.isError !== true, result: JSON.parse(res.content?.[0]?.text ?? 'null') as unknown });
        }
        return r;
      }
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

    if (await isHalted(deps.sql, deps.gate)) {
      outcome(false, 'halted');
      return rpcResult(id, toolText({ ok: false, error: 'halted' }, true));
    }
    if (tool.name === 'memory_search') {
      const a = MemorySearchArgs.safeParse(args);
      if (!a.success) return rpcResult(id, toolText({ ok: false, error: 'invalid_arguments' }, true));
      const hits = await memorySearch(deps.sql, sessionScope(session), a.data.query, a.data.limit, a.data.offset);
      outcome(true, `hits=${hits.length}`);
      return rpcResult(id, toolText({ ok: true, hits }));
    }
    if (tool.name === 'memory_state') {
      const a = MemoryStateArgs.safeParse(args);
      const now = (deps.gate.now ?? (() => new Date()))();
      const at = !a.success ? null : a.data.at === undefined ? now : await moment(deps.sql, a.data.at, await ownerZone(deps));
      if (!a.success || at === null) return rpcResult(id, toolText({ ok: false, error: 'invalid_arguments' }, true));
      const state = await situationAt(deps.sql, { about: a.data.about, at: at > now ? now : at, sources: a.data.sources ?? null, scope: sessionScope(session) });
      outcome(true, `entries=${state.entries.length}`);
      return rpcResult(id, toolText({ ok: true, ...state }));
    }
    if (tool.name === 'about_owner') {
      const life = await aboutOwner(deps.sql, sessionScope(session));
      outcome(life.pages.length > 0, `pages=${life.pages.length}`);
      return rpcResult(id, toolText(life.pages.length > 0 ? { ok: true, ...life } : { ok: false, error: 'not_written_yet' }, life.pages.length === 0));
    }
    if (tool.name === 'message_find') {
      const a = MessageFindArgs.safeParse(args);
      if (!a.success) {
        outcome(false, 'invalid_arguments');
        return rpcResult(id, toolText({ ok: false, error: 'invalid_arguments' }, true));
      }
      try {
        const r = await findMessages(deps.sql, sessionScope(session),
          { ...a.data, peopleOnly: a.data.query !== undefined && !a.data.source && !a.data.conversation && !a.data.from },
          { zone: await ownerZone(deps), dataDir: deps.dataDir ?? null });
        outcome(true, `messages=${r.messages.length} people=${r.people?.length ?? '-'}`);
        return rpcResult(id, toolText({ ok: true, ...r }));
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        outcome(false, 'invalid_arguments');
        return rpcResult(id, toolText({ ok: false, error: 'invalid_arguments', detail: err.message }, true));
      }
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
      // A message to a person carries a Writer draft: message_send builds it (D-334).
      if (DRAFT_SEND_TYPES.has(a.data.type)) {
        outcome(false, 'use_message_send');
        return rpcResult(id, toolText({ ok: false, error: 'use_message_send' }, true));
      }
      // The idem is the activation's (D-277): a re-run of a crashed turn submits the same call under the same key.
      const idem = effectKey(session.agentId, await activationOf(deps.sql, session.id, session.activation), 'action_submit',
        callKey({ type: a.data.type, params: a.data.params, ...(a.data.idem ? { idem: a.data.idem } : {}) }));
      const r = await propose(deps.sql, deps.gate, { sessionId: session.id, actions: [{ type: a.data.type, params: a.data.params }],
        what: a.data.what ?? `${session.agentId}: ${a.data.type}`.slice(0, 200),
        why: a.data.why ?? `Submitted by ${session.agentId} through action_submit`.slice(0, 200),
        recommend: 'Ran at once (D-241)',
        idem });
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
    if (tool.name === 'message_draft') {
      const a = MessageDraftArgs.safeParse(args);
      const r = !a.success ? { ok: false as const, error: 'invalid_arguments' }
        : await draftMessage(deps.sql, deps.tools?.draftMessage, session, a.data);
      outcome(r.ok, r.ok ? `v${r.version}${r.deduped ? ' deduped' : ''}` : r.error);
      return rpcResult(id, toolText(r, !r.ok));
    }
    if (tool.name === 'message_send') {
      const a = MessageSendArgs.safeParse(args);
      const r = !a.success ? { ok: false as const, error: 'invalid_arguments' } : await sendDraft(deps.sql, deps.gate, session, a.data);
      outcome(r.ok, r.ok ? `${r.status}${r.deduped ? ' deduped' : ''}` : r.error);
      return rpcResult(id, toolText(r, !r.ok));
    }
    if (tool.name === 'mission_start' || tool.name === 'notify_owner' || tool.name === 'handoff') {
      const r = await orchTool(session, tool.name, args);
      outcome(r.ok, r.ok ? '' : r.error);
      return rpcResult(id, toolText(r, !r.ok));
    }
    const a = MemoryGetArgs.safeParse(args);
    if (!a.success) return rpcResult(id, toolText({ ok: false, error: 'invalid_arguments' }, true));
    const scope = sessionScope(session);
    const found = await memoryGet(deps.sql, scope, a.data.id, { dataDir: deps.dataDir ?? null }).then((x) => x && { event: x })
      ?? await memoryGetMessage(deps.sql, scope, a.data.id).then((x) => x && { message: x })
      ?? await memoryGetClaim(deps.sql, scope, a.data.id).then((x) => x && { claim: x })
      ?? await memoryGetFile(deps.sql, scope, a.data.id).then((x) => x && { file: a.data.full_evidence ? x : shownFile(x) });
    outcome(found !== null, found === null ? 'not_found' : '');
    return rpcResult(id, toolText(found === null ? { ok: false, error: 'not_found' } : { ok: true, ...found }, found === null));
  }

  /** The tools orch carries out (AgentTools hooks); the gate validates, derives the idempotency key and checks halt. */
  async function orchTool(session: McpSession, name: 'mission_start' | 'notify_owner' | 'handoff',
    args: Record<string, unknown>): Promise<ToolResult<object>> {
    const tools = deps.tools ?? {};
    const key = async (tool: string, call: Record<string, unknown>): Promise<string> =>
      effectKey(session.agentId, await activationOf(deps.sql, session.id, session.activation), tool, callKey(call));
    if (name === 'mission_start') {
      const a = MissionStartArgs.safeParse(args);
      if (!a.success) return { ok: false, error: 'invalid_arguments' };
      if (!tools.missionStart) return { ok: false, error: 'unavailable' };
      const brief: JsonObject = { v: 1, title: a.data.title ?? null, brief: a.data.brief, repo: a.data.repo ?? null };
      return tools.missionStart({ sessionId: session.id, agentId: session.agentId, ownerAgent: a.data.owner_agent ?? session.agentId,
        brief, idemKey: await key('mission_start', args) });
    }
    if (name === 'handoff') {
      const a = HandoffArgs.safeParse(args);
      if (!a.success) return { ok: false, error: 'invalid_arguments' };
      if (!tools.handoff) return { ok: false, error: 'unavailable' };
      return tools.handoff({ sessionId: session.id, agentId: session.agentId, to: a.data.to, note: a.data.note,
        idemKey: await key('handoff', args) });
    }
    const a = NotifyOwnerArgs.safeParse(args);
    if (!a.success) return { ok: false, error: 'invalid_arguments' };
    if (!tools.notifyOwner) return { ok: false, error: 'unavailable' };
    return tools.notifyOwner({ sessionId: session.id, agentId: session.agentId, text: a.data.text, when: a.data.when ?? 'now',
      urgent: a.data.urgent === true,
      dedupKey: await key('notify_owner', args) });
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
