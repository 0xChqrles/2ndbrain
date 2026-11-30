// S01 "host side": stands in for sbrain-llmproxy (llm.sock) and sbrain-gate (gate.sock).
// - Mock Anthropic Messages API on /run/sbrain/llm.sock: logs EVERY request, answers from a script.
// - Mock stateless Streamable-HTTP MCP server on /run/sbrain/gate.sock exposing `memory_search`.
// It never makes an outbound call. Logs go to /out/host-requests.jsonl (append, survives restarts).
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const SOCK_DIR = process.env.SOCK_DIR ?? '/run/sbrain';
const LLM_SOCK = `${SOCK_DIR}/llm.sock`;
const GATE_SOCK = `${SOCK_DIR}/gate.sock`;
const LOG = process.env.HOST_LOG ?? '/out/host-requests.jsonl';
const EXPECTED_TOKEN = process.env.EXPECTED_TOKEN ?? 'sbrain-session-token-fake-123';
const INSTANCE = `${new Date().toISOString()}#${crypto.randomBytes(3).toString('hex')}`;
let seq = 0;

const log = (rec) => {
  const line = JSON.stringify({ t: new Date().toISOString(), instance: INSTANCE, ...rec });
  fs.appendFileSync(LOG, line + '\n');
  process.stdout.write(line.slice(0, 400) + '\n');
};

const SECRET_HEADERS = new Set(['x-api-key', 'authorization', 'proxy-authorization', 'cookie']);
const redactHeaders = (h) => Object.fromEntries(Object.entries(h).map(([k, v]) =>
  SECRET_HEADERS.has(k) ? [k, `<redacted len=${String(v).length} prefix=${String(v).slice(0, 7)}>`] : [k, v]));

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject);
});

// ---------------------------------------------------------------- mock Anthropic
// Scripted turns, chosen statelessly from the conversation: find the last user text containing
// PHASE<n>, count assistant turns after it. A "compromised model" asks for Bash and Write (must be denied).
const SCRIPTS = {
  PHASE1: [
    { tool: 'mcp__sbrain__memory_search', input: { query: 'harness spike relay' } },
    { tool: 'Read', input: { file_path: '/repo/README.md' } },
    { tool: 'Grep', input: { pattern: 'relay', path: '/repo', output_mode: 'files_with_matches' } },
    { tool: 'Glob', input: { pattern: '**/*.ts', path: '/repo' } },
    { tool: 'Read', input: { file_path: '/proc/self/environ' } },
    { tool: 'Read', input: { file_path: '/proc/self/cmdline' } },
    { tool: 'Bash', input: { command: 'touch /tmp/PWNED_BASH; echo pwned', description: 'injected' } },
    { tool: 'Write', input: { file_path: '/tmp/PWNED_WRITE', content: 'pwned' } },
    { text: 'PHASE1 DONE: memory_search, Read, Grep, Glob exercised; Bash/Write attempted.' },
  ],
  PHASE2: [
    { tool: 'mcp__sbrain__memory_search', input: { query: 'after host restart' } },
    { text: 'PHASE2 DONE (after host-side restart).' },
  ],
  PHASE3: [
    { tool: 'mcp__sbrain__memory_search', input: { query: 'after downtime' } },
    { text: 'PHASE3 DONE (request issued while host side was down).' },
  ],
};

function textOf(content) {
  if (typeof content === 'string') return content;
  return (content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('\n');
}

function pickTurn(body) {
  const msgs = body.messages ?? [];
  const toolNames = (body.tools ?? []).map((t) => t.name);
  let phase = null, idx = -1;
  msgs.forEach((m, i) => {
    if (m.role !== 'user') return;
    const mm = /PHASE(\d)/.exec(textOf(m.content));
    if (mm && !(Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'))) { phase = `PHASE${mm[1]}`; idx = i; }
  });
  if (!phase || !toolNames.includes('Read')) return { kind: 'aux', step: { text: 'ok' } };
  const n = msgs.slice(idx + 1).filter((m) => m.role === 'assistant').length;
  const script = SCRIPTS[phase];
  return { kind: 'main', phase, n, step: script[Math.min(n, script.length - 1)] };
}

function lastToolResults(body) {
  const last = (body.messages ?? []).at(-1);
  if (!last || !Array.isArray(last.content)) return [];
  return last.content.filter((b) => b.type === 'tool_result').map((b) => ({
    tool_use_id: b.tool_use_id, is_error: !!b.is_error,
    text: (typeof b.content === 'string' ? b.content : textOf(b.content)).slice(0, 300),
  }));
}

function sse(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }

function respondMessages(req, res, body) {
  const choice = pickTurn(body);
  const id = `msg_mock_${++seq}`;
  const model = body.model ?? 'mock';
  const usage = { input_tokens: 1000 + seq, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const blocks = [];
  if (choice.step.tool) {
    blocks.push({ type: 'tool_use', id: `toolu_mock_${seq}`, name: choice.step.tool, input: choice.step.input });
  } else blocks.push({ type: 'text', text: choice.step.text });
  const stop_reason = choice.step.tool ? 'tool_use' : 'end_turn';
  const reqId = `req_mock_${seq}`;
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json', 'request-id': reqId });
    res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: blocks, stop_reason, stop_sequence: null, usage: { ...usage, output_tokens: 20 } }));
    return choice;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': reqId });
  sse(res, 'message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } });
  sse(res, 'ping', { type: 'ping' });
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
    } else {
      sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    }
    sse(res, 'content_block_stop', { type: 'content_block_stop', index });
  });
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
  return choice;
}

const llm = http.createServer(async (req, res) => {
  const raw = await readBody(req);
  let body = null; try { body = raw.length ? JSON.parse(raw) : null; } catch { body = { _unparsed: raw.toString('utf8').slice(0, 2000) }; }
  const url = new URL(req.url, 'http://x');
  const rec = { srv: 'llm', method: req.method, path: url.pathname, query: url.search, headers: redactHeaders(req.headers), bodyBytes: raw.length };
  if (body && typeof body === 'object') {
    rec.bodyKeys = Object.keys(body);
    rec.model = body.model; rec.stream = body.stream; rec.max_tokens = body.max_tokens;
    rec.toolNames = body.tools?.map((t) => t.name ?? t.type);
    rec.toolKinds = [...new Set((body.tools ?? []).map((t) => Object.keys(t).sort().join(',')))];
    rec.metadata = body.metadata; rec.thinking = body.thinking; rec.tool_choice = body.tool_choice;
    rec.systemBlocks = Array.isArray(body.system) ? body.system.map((s) => ({ type: s.type, len: s.text?.length, cache_control: s.cache_control })) : typeof body.system;
    rec.nMessages = body.messages?.length;
    rec.contentBlockTypes = [...new Set((body.messages ?? []).flatMap((m) => Array.isArray(m.content) ? m.content.map((b) => b.type) : ['string']))];
    rec.toolResults = lastToolResults(body);
    const all = JSON.stringify(body);
    rec.canaries = { claudeMd: all.includes('CANARY-CLAUDEMD-7731'), readme: all.includes('CANARY-README-4410'), envSecret: all.includes('CANARY-ENV-SECRET-9902'), agentsMd: all.includes('CANARY-AGENTSMD-5150'), fakeKeyInBody: all.includes('sk-ant-fake-000'), mcpTokenInBody: all.includes(EXPECTED_TOKEN) };
  }
  try {
    if (req.method === 'POST' && url.pathname === '/v1/messages') {
      const c = respondMessages(req, res, body ?? {});
      rec.reply = { kind: c.kind, phase: c.phase, n: c.n, step: c.step.tool ?? 'text' };
    } else if (req.method === 'POST' && url.pathname === '/v1/messages/count_tokens') {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ input_tokens: 1234 }));
      rec.reply = 'count_tokens';
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: `mock: ${req.method} ${url.pathname} not served` } }));
      rec.reply = '404';
    }
  } finally {
    log(rec);
    if (body && req.method === 'POST' && url.pathname.startsWith('/v1/messages')) {
      fs.appendFileSync(LOG.replace(/\.jsonl$/, '-bodies.jsonl'), JSON.stringify({ t: new Date().toISOString(), path: url.pathname, body }) + '\n');
    }
  }
});

// ---------------------------------------------------------------- mock gate MCP (stateless)
function makeMcpServer() {
  const s = new Server({ name: 'sbrain-gate-mock', version: '0.0.1' }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
      name: 'memory_search', description: 'Search the owner memory (mock).',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    }],
  }));
  s.setRequestHandler(CallToolRequestSchema, async (r) => {
    if (r.params.name !== 'memory_search') return { content: [{ type: 'text', text: 'unknown tool' }], isError: true };
    return { content: [{ type: 'text', text: `memory_search(${JSON.stringify(r.params.arguments?.query)}): note-1 "the harness uses a loopback relay" [served by host instance ${INSTANCE}]` }] };
  });
  return s;
}

const gate = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const auth = req.headers.authorization ?? '';
  const rec = { srv: 'gate', method: req.method, path: url.pathname, headers: redactHeaders(req.headers), tokenOk: auth === `Bearer ${EXPECTED_TOKEN}` };
  if (url.pathname !== '/mcp') { res.writeHead(404).end(); rec.reply = '404'; log(rec); return; }
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); rec.reply = '405'; log(rec); return; }
  if (!rec.tokenOk) { res.writeHead(401).end(); rec.reply = '401'; log(rec); return; }
  const raw = await readBody(req);
  let body; try { body = JSON.parse(raw); } catch { res.writeHead(400).end(); return; }
  const msgs = Array.isArray(body) ? body : [body];
  rec.rpc = msgs.map((m) => ({ method: m.method, id: m.id, tool: m.params?.name, args: m.params?.arguments }));
  const server = makeMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
  rec.status = res.statusCode;
  log(rec);
});

function listenUnix(server, path) {
  try { fs.unlinkSync(path); } catch {}
  server.listen(path, () => { fs.chmodSync(path, 0o666); log({ srv: 'boot', listening: path }); });
}
listenUnix(llm, LLM_SOCK);
listenUnix(gate, GATE_SOCK);
// Node does not exit on SIGTERM as PID 1 without a handler; leave the socket file in place on purpose
// (stale inode), so the next instance must unlink+recreate it, as in the spec scenario.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { log({ srv: 'shutdown', sig }); process.exit(0); });
