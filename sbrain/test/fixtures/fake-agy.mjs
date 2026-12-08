#!/usr/bin/env node
// A stand-in for the Antigravity CLI (`agy`, 1.5.26) in headless mode (test/agy.test.ts): never the real binary. It
// records what it was started with into AGY_FAKE_RECORD and answers like agy does with `--input-format stream-json
// --output-format stream-json --json-schema` (the event shapes observed live on 2026-12-08), or, for `agy usage
// --output-format json`, with the usage envelope. Only AGY_* variables reach it (runner/agy.ts agyEnv), so its knobs are
// AGY_FAKE_*:
//   AGY_FAKE_MODE   ok | invalid-then-ok | invalid | signed-out | quota | bad-model | error | hang | garbage
//                   | wrapped (the model's JSON answer put as text into the schema's `text`, as seen live) | response-only
//                   (no structured_output: the message, then the object on its own line)
//   AGY_FAKE_USAGE  ok | exhausted | signed-out | garbage (the `usage` subcommand)
//   AGY_FAKE_CLEANED a file the `conversations clean` calls are appended to
//   AGY_FAKE_STATE  a file counting calls; AGY_FAKE_OUTPUT the structured answer (JSON)

import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
// `agy conversations clean -y <id>` (runner/agy.ts deletes each run's conversation): recorded in AGY_FAKE_CLEANED, not
// counted as a call.
if (argv[0] === 'conversations') {
  if (process.env.AGY_FAKE_CLEANED) appendFileSync(process.env.AGY_FAKE_CLEANED, `${argv.join(' ')}\n`);
  process.exit(0);
}
const state = process.env.AGY_FAKE_STATE;
let n = 0;
if (state) {
  n = existsSync(state) ? Number(readFileSync(state, 'utf8')) : 0;
  writeFileSync(state, String(n + 1));
}
let stdin = '';
try {
  stdin = readFileSync(0).toString('utf8');
} catch {
  stdin = '';
}
if (process.env.AGY_FAKE_RECORD) {
  const cwd = process.cwd();
  appendFileSync(process.env.AGY_FAKE_RECORD, `${JSON.stringify({ argv, env: process.env, cwd, cwdEntries: readdirSync(cwd),
    agents: existsSync(`${cwd}/AGENTS.md`) ? readFileSync(`${cwd}/AGENTS.md`, 'utf8') : null, stdin })}\n`);
}
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const ZERO = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };

if (argv[0] === 'usage') {
  const mode = process.env.AGY_FAKE_USAGE ?? 'ok';
  if (mode === 'signed-out') {
    process.stderr.write('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n');
    process.exit(1);
  }
  if (mode === 'garbage') {
    process.stderr.write('boom\n');
    process.exit(2);
  }
  const weekly = mode === 'exhausted' ? 0.4 : 0.9895964860916138;
  const five = mode === 'exhausted' ? 0 : 0.9883859157562256;
  out({ conversation_id: '', status: 'SUCCESS', response: 'Gemini Models\tWeekly Limit Remaining\t99%\n', duration_seconds: 0, num_turns: 0, usage: ZERO,
    command: { name: 'usage', data: { description: 'Within each group, models share a weekly limit and a 5-hour limit.', groups: [
      { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Hydrogen', buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: weekly, reset_time: '2026-12-15T18:17:53Z' },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: five, reset_time: '2026-12-08T23:17:53Z' }] },
      { name: 'Claude and GPT models', buckets: [
        { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
        { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] }] } } });
  process.exit(0);
}

const mode = process.env.AGY_FAKE_MODE ?? 'ok';
const id = 'c74e1692-404f-4b07-80fe-40d27ed57c05';
const model = argv[argv.indexOf('--model') + 1];
const usage = { input_tokens: 10897, output_tokens: 124, thinking_tokens: 95, cache_read_tokens: 8000, total_tokens: 11021 };
const result = (r) => out({ event: 'result', result: { conversation_id: id, duration_seconds: 1.6, num_turns: 1, usage, ...r } });
const failure = (error, code = 1) => {
  out({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error, duration_seconds: 0, num_turns: 0, usage: ZERO,
    finished_reason: 'error' } });
  process.stderr.write(`error: ${error}\n`);
  process.exit(code);
};

if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode === 'garbage') {
  process.stderr.write('something broke\n');
  process.exit(1);
} else if (mode === 'signed-out') {
  process.stderr.write("Error: authentication required. Run 'agy' to log in, then retry.\n");
  failure('authentication failed or timed out');
} else if (mode === 'bad-model') {
  failure(`invalid model selection (--model "${model}" --effort ""): model ${model} is not recognized as a known model or custom model in settings`);
} else if (mode === 'quota') {
  failure('Usage limit reached for Gemini models. Your limit resets in 2 hours.');
} else if (mode === 'error') {
  failure('backend returned an empty conversation id');
} else {
  out({ event: 'init', conversation_id: id, init: { model, cwd: process.cwd(), tools: ['run_command', 'view_file'], permission_mode: 'request-review' } });
  out({ event: 'step_update', step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'user_input' } });
  const good = JSON.parse(process.env.AGY_FAKE_OUTPUT ?? '{"text":"hello"}');
  const answer = mode === 'invalid' || (mode === 'invalid-then-ok' && n === 0) ? { text: '' } : good;
  out({ event: 'step_update', step_update: { conversation_id: id, step_index: 1, state: 'DONE', step_type: 'agent_response',
    text_delta: `${JSON.stringify(answer)}\n`, usage } });
  if (mode === 'wrapped') {
    const fenced = `\`\`\`json\n${JSON.stringify(answer, null, 1)}\n\`\`\``;
    const so = { text: fenced, v: 1 };
    result({ status: 'SUCCESS', response: `${fenced}\n${JSON.stringify(so)}\n`, structured_output: so });
  } else if (mode === 'response-only') {
    result({ status: 'SUCCESS', response: `${answer.text}\n${JSON.stringify(answer)}\n` });
  } else {
    result({ status: 'SUCCESS', response: `${JSON.stringify(answer)}\n`, structured_output: answer });
  }
}
