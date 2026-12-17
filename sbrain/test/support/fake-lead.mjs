// A scripted Claude Code for a Lead's owner turn (e2e review): it is launched exactly as the real binary is (argv,
// env, the prompt on stdin), reads the MCP config from argv, expands ${SBRAIN_SESSION_TOKEN} from its env as Claude Code
// does, and does what an agent would do for "look at what <name> said on slack": initialize, tools/list, message_find,
// memory_get on the hit, message_draft as a reply to it. Prints the stream-json lines the driver reads.
import { appendFileSync, readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const at = (f) => (argv.indexOf(f) >= 0 ? argv[argv.indexOf(f) + 1] : null);
const prompt = readFileSync(0, 'utf8');
const rec = process.env.FAKE_LEAD_RECORD;
const log = (o) => { if (rec) appendFileSync(rec, `${JSON.stringify(o)}\n`); };
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sid = at('--session-id') ?? at('--resume') ?? 'none';
const cfg = JSON.parse(at('--mcp-config') ?? '{}');
const server = cfg.mcpServers?.sbrain;
const auth = String(server?.headers?.Authorization ?? '').replace(/\$\{(\w+)\}/g, (_, k) => process.env[k] ?? '');
let rpcId = 0;
const rpc = async (method, params) => {
  const r = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: auth },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  const j = await r.json();
  log({ method, params, status: r.status, result: j });
  return j;
};
const MODEL = 'claude-opus-5-5';
const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
let n = 0;
const tool = async (name, args) => {
  const id = `toolu_${++n}`;
  out({ type: 'assistant', message: { id: `msg_${n}`, model: MODEL, role: 'assistant', content: [{ type: 'tool_use', id, name: `mcp__sbrain__${name}`, input: args }], usage }, parent_tool_use_id: null, session_id: sid });
  const j = await rpc('tools/call', { name, arguments: args });
  const text = j.result?.content?.[0]?.text ?? '{}';
  out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] }, parent_tool_use_id: null, session_id: sid });
  return JSON.parse(text);
};

log({ argv, prompt, auth: auth.length, cwd: process.cwd() });
out({ type: 'system', subtype: 'init', session_id: sid, tools: ['mcp__sbrain__message_find'], mcp_servers: [{ name: 'sbrain', status: 'connected' }], model: MODEL, permissionMode: 'bypassPermissions', apiKeySource: 'none', claude_code_version: '2.1.352' });
let reply = 'I found nothing.';
try {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '0' } });
  const list = await rpc('tools/list', {});
  const names = (list.result?.tools ?? []).map((t) => t.name);
  const m = /look at what (\p{L}+) said on slack/iu.exec(prompt);
  if (!m) reply = `No ask in the prompt. tools=${names.join(',')}`;
  else {
    const found = await tool('message_find', { from: m[1], source: 'slack' });
    const mine = (found.messages ?? []).filter((x) => x.direction === 'in');
    const hit = mine.find((x) => (x.thread_size ?? 1) > 1) ?? mine[0];
    if (!hit) reply = `message_find found nothing: ${JSON.stringify(found).slice(0, 400)}`;
    else {
      const full = await tool('memory_get', { id: hit.id });
      log({ getKeys: Object.keys(full), eventKeys: Object.keys(full.event ?? {}) });
      const thread = (full.thread?.messages ?? full.event?.thread?.messages ?? full.event?.thread ?? []).map((t) => `${t.author}: ${t.text}`);
      out({ type: 'assistant', message: { id: 'msg_text', model: MODEL, role: 'assistant', content: [{ type: 'text', text: `${hit.author} wrote in ${hit.conversation?.title}: ${hit.text}` }], usage }, parent_tool_use_id: null, session_id: sid });
      const d = await tool('message_draft', { reply_to: hit.id, brief: 'Answer: yes, the scheduler fix shipped on Tuesday; the release notes follow tomorrow.' });
      const sendR = await tool('message_send', { draft_id: d.draft_id });
      log({ sendR });
      reply = `[send: ${sendR.status ?? sendR.error ?? JSON.stringify(sendR).slice(0, 120)}] ${hit.author} asked in ${hit.conversation?.title}: "${hit.text}" (thread of ${hit.thread_size}: ${thread.join(' | ')}). Draft ${d.draft_id ?? JSON.stringify(d)}: ${d.text ?? ''}`;
    }
  }
} catch (err) {
  reply = `fake lead error: ${String(err)}`;
}
out({ type: 'assistant', message: { id: 'msg_final', model: MODEL, role: 'assistant', content: [{ type: 'text', text: reply }], usage }, parent_tool_use_id: null, session_id: sid });
out({ type: 'result', subtype: 'success', is_error: false, api_error_status: null, num_turns: 4, duration_ms: 100, result: reply, usage, modelUsage: { [MODEL]: {} }, session_id: sid });
