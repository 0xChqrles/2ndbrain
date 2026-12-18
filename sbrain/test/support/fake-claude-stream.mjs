// A stand-in for a warm `claude -p --input-format stream-json --output-format stream-json --include-partial-messages`
// (test/warm.test.ts). It stays alive and answers each user line on stdin the way Claude Code 2.1.352 was seen to: a
// system init, the partial `stream_event` lines (message_start, content_block_start, one content_block_delta per word,
// …), the whole assistant message, then a `result` line with that turn's usage. stdin's end ends it.
// FAKE_STREAM_MODE: ok | nopartial (no stream_event lines) | shed (the proxy's refused-lane answer) | halted (the
// proxy's halt refusal, then exit 1) | die (exit 3, the lane token on stderr) | hang (never answers) | tool (a sentence and
// a Read tool call in a first message, then the answer in a second: the `result` is the last message's text).
// FAKE_STREAM_RECORD: a file its argv, env and cwd are written to at start. FAKE_STREAM_PIDS: a file its pid and a
// child's (`sleep`, in its process group) are written to, for the halt test.

import { spawn } from 'node:child_process';
import { writeFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_STREAM_MODE ?? 'ok';
if (process.env.FAKE_STREAM_RECORD) {
  writeFileSync(process.env.FAKE_STREAM_RECORD, JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd() }));
}
if (process.env.FAKE_STREAM_PIDS) {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  writeFileSync(process.env.FAKE_STREAM_PIDS, JSON.stringify({ pid: process.pid, child: child.pid }));
}

// Synchronous writes: a line written just before process.exit() is never lost (pipes are asynchronous on macOS).
const out = (o) => writeSync(1, `${JSON.stringify(o)}\n`);
const MODEL = 'claude-opus-5-5';
let turn = 0;

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.type !== 'user') return;
  turn += 1;
  const asked = m.message?.content?.find((b) => b.type === 'text')?.text ?? '';
  out({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: MODEL, permissionMode: 'default', apiKeySource: 'none',
    claude_code_version: '2.1.352' });
  if (mode === 'hang') return;
  if (mode === 'die') {
    writeSync(2, `boom with ${process.env.CLAUDE_CODE_OAUTH_TOKEN ?? ''}\n`);
    process.exit(3);
  }
  if (mode === 'shed') {
    out({ type: 'result', subtype: 'success', is_error: true, api_error_status: 402, usage: {}, modelUsage: {},
      result: 'API Error: 402 {"type":"error","error":{"type":"sbrain_plan_shed","message":"the plan refuses this lane now"}}' });
    return;
  }
  if (mode === 'halted') {
    out({ type: 'result', subtype: 'success', is_error: true, api_error_status: 403, usage: {}, modelUsage: {},
      result: 'Failed to authenticate. API Error: 403 sbrain: halted' });
    process.exit(1);
  }
  const answer = `echo ${turn}: ${asked}`;
  const id = `msg_${turn}`;
  if (mode === 'tool') {
    const said = 'Known: little; checking the docs.';
    const u0 = { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 };
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: said } }, parent_tool_use_id: null });
    out({ type: 'assistant', message: { id: `${id}a`, model: MODEL, role: 'assistant', usage: u0, content: [{ type: 'text', text: said },
      { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: `${process.cwd()}/README.md` } }] }, parent_tool_use_id: null });
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] }, parent_tool_use_id: null });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } }, parent_tool_use_id: null });
    out({ type: 'assistant', message: { id, model: MODEL, role: 'assistant', usage: u0, content: [{ type: 'text', text: answer }] }, parent_tool_use_id: null });
    out({ type: 'result', subtype: 'success', is_error: false, api_error_status: null, num_turns: 2, duration_ms: 50, result: answer,
      usage: u0, modelUsage: { [MODEL]: { inputTokens: 1 } } });
    return;
  }
  const usage = { input_tokens: turn, cache_creation_input_tokens: 100 * turn, cache_read_input_tokens: 10 * turn, output_tokens: 3 * turn,
    output_tokens_details: { thinking_tokens: turn } };
  const ev = (event) => out({ type: 'stream_event', event, parent_tool_use_id: null, api_message_id: id });
  if (mode !== 'nopartial') {
    ev({ type: 'message_start', message: { id, model: MODEL, role: 'assistant', content: [], usage } });
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    for (const w of answer.split(/(?<= )/)) ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w } });
  }
  out({ type: 'assistant', message: { id, model: MODEL, role: 'assistant', content: [{ type: 'text', text: answer }], usage },
    parent_tool_use_id: null });
  if (mode !== 'nopartial') {
    ev({ type: 'content_block_stop', index: 0 });
    ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage });
    ev({ type: 'message_stop' });
  }
  out({ type: 'result', subtype: 'success', is_error: false, api_error_status: null, num_turns: 1, duration_ms: 50, result: answer,
    usage, modelUsage: { [MODEL]: { inputTokens: turn } }, total_cost_usd: 0.001 * turn });
});
process.stdin.on('end', () => process.exit(0));
