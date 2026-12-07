// A stand-in for `claude -p` (test/runner.test.ts). It records what it was started with into FAKE_CLAUDE_RECORD
// and answers like Claude Code 2.1.332 does with `--output-format json --json-schema` (the shape observed live).
// FAKE_CLAUDE_MODE: ok | invalid-then-ok | invalid | halted | error-402 | hang | garbage. FAKE_CLAUDE_STATE counts
// calls.

import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

const mode = process.env.FAKE_CLAUDE_MODE ?? 'ok';
const state = process.env.FAKE_CLAUDE_STATE;
let n = 0;
if (state) {
  n = existsSync(state) ? Number(readFileSync(state, 'utf8')) : 0;
  writeFileSync(state, String(n + 1));
}

let stdinBytes = -1;
let stdin = '';
try {
  const buf = readFileSync(0); // the prompt (D-317), read to its end
  stdinBytes = buf.length;
  stdin = buf.toString('utf8');
} catch {
  stdinBytes = -2;
}

if (process.env.FAKE_CLAUDE_RECORD) {
  appendFileSync(process.env.FAKE_CLAUDE_RECORD, `${JSON.stringify({
    argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), cwdEntries: readdirSync(process.cwd()), stdinBytes, stdin,
  })}\n`);
}

const result = (structured, extra = {}) => ({
  type: 'result', subtype: 'success', is_error: false, api_error_status: null, num_turns: 2, duration_ms: 900,
  result: JSON.stringify(structured), structured_output: structured, total_cost_usd: 0.0003,
  usage: { input_tokens: 2, cache_creation_input_tokens: 1156, cache_read_input_tokens: 10, output_tokens: 123,
    output_tokens_details: { thinking_tokens: 70 } },
  modelUsage: { 'claude-haiku-5-5': { inputTokens: 2, outputTokens: 123 } },
  ...extra,
});

const good = JSON.parse(process.env.FAKE_CLAUDE_OUTPUT ?? '{"v":1,"text":"hello"}');

if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode === 'garbage') {
  process.stderr.write('something broke\n');
  process.exit(1);
} else if (mode === 'halted') {
  // Observed live (2.1.332) against the proxy's halt refusal: one request, exit 1 in ~190 ms.
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 403,
    api_error_type: 'permission_error', terminal_reason: 'api_error', num_turns: 1, usage: {}, modelUsage: {},
    result: 'Failed to authenticate. API Error: 403 sbrain: halted' }));
  process.exit(1);
} else if (mode === 'error-402') {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 402, usage: {} }));
} else if (mode === 'invalid' || (mode === 'invalid-then-ok' && n === 0)) {
  process.stdout.write(JSON.stringify(result({ text: '' })));
} else {
  process.stdout.write(JSON.stringify(result(good)));
}
