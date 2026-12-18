// A warm claude stand-in for the e2e review: records argv and the system prompt (`--system-prompt`, or the file of
// `--append-system-prompt-file` for the launch with every tool, D-438) and each turn to FAKE_WARM_RECORD,
// streams a fixed answer word by word, then the result line. A warm-up turn answers "ready".
import { appendFileSync, readFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

const rec = process.env.FAKE_WARM_RECORD;
const log = (o) => { if (rec) appendFileSync(rec, `${JSON.stringify(o)}\n`); };
const out = (o) => writeSync(1, `${JSON.stringify(o)}\n`);
const argv = process.argv.slice(2);
const flagValue = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const systemFile = flagValue('--append-system-prompt-file');
const system = systemFile !== undefined ? readFileSync(systemFile, 'utf8') : flagValue('--system-prompt') ?? null;
log({ kind: 'start', argv, system, pid: process.pid });
const MODEL = 'claude-opus-5-5';
let turn = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type !== 'user') return;
  turn++;
  const asked = m.message?.content?.find((b) => b.type === 'text')?.text ?? '';
  log({ kind: 'turn', turn, asked });
  out({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: MODEL, claude_code_version: '2.1.352' });
  const answer = asked === '<warmup/>' ? 'ready' : 'Yes, still on for Friday at 10, see you there.';
  const id = `msg_${turn}`;
  const usage = { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 9 };
  const ev = (event) => out({ type: 'stream_event', event, parent_tool_use_id: null });
  ev({ type: 'message_start', message: { id, model: MODEL, role: 'assistant', content: [], usage } });
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  for (const w of answer.split(/(?<= )/)) ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w } });
  out({ type: 'assistant', message: { id, model: MODEL, role: 'assistant', content: [{ type: 'text', text: answer }], usage }, parent_tool_use_id: null });
  out({ type: 'result', subtype: 'success', is_error: false, api_error_status: null, num_turns: 1, duration_ms: 5, result: answer, usage, modelUsage: { [MODEL]: {} } });
});
process.stdin.on('end', () => process.exit(0));
