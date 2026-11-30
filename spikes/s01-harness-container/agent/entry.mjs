// S01 agent entry: relay + Agent SDK query() with the §5.2 options, in a --network none container.
// Env knobs (spike only): RUN (name), PHASES (1|3), SUPPRESS (1 = set the non-essential-traffic vars),
// SINKHOLE (1 = diagnostic DNS/TCP sinkhole), MCP_DELIVERY (argv|initialize).
import fs from 'node:fs';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { startLoopbackRelay } from './relay.mjs';

const T0 = Date.now();
const RUN = process.env.RUN ?? 'run';
const OUT = `/out/${RUN}`;
fs.mkdirSync(OUT, { recursive: true });
const PHASES = Number(process.env.PHASES ?? 1);
const SUPPRESS = process.env.SUPPRESS === '1';
const TOKEN = 'sbrain-session-token-fake-123';
const ev = (rec) => fs.appendFileSync(`${OUT}/entry.jsonl`, JSON.stringify({ t: new Date().toISOString(), ms: Date.now() - T0, ...rec }) + '\n');
ev({ start: true, entryStartEpochMs: T0, node: process.version, uid: process.getuid() });

const relay = startLoopbackRelay({ 8787: '/run/sbrain/llm.sock', 8788: '/run/sbrain/gate.sock' }, ev);
if (process.env.SINKHOLE === '1') (await import('./sinkhole.mjs')).startSinkhole(ev);

for (const d of ['/session/cc', '/session/home']) fs.mkdirSync(d, { recursive: true });

// ---- streaming input: PHASE1, then (optionally) wait for run.sh to restart / stop+start the host side
let resolveResult; let resultP = new Promise((r) => (resolveResult = r));
const waitFile = async (f, ms = 120000) => { const end = Date.now() + ms; while (!fs.existsSync(f)) { if (Date.now() > end) throw new Error(`timeout ${f}`); await new Promise((r) => setTimeout(r, 200)); } };
const userMsg = (text) => ({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
async function* prompts() {
  yield userMsg('PHASE1: search memory for the relay design, then inspect the repo.');
  for (let p = 2; p <= PHASES; p++) {
    await resultP; resultP = new Promise((r) => (resolveResult = r));
    fs.writeFileSync(`${OUT}/phase${p - 1}.done`, String(Date.now()));
    await waitFile(`${OUT}/go-phase${p}`);
    ev({ phaseStart: p });
    yield userMsg(`PHASE${p}: search memory again.`);
  }
  await resultP;
  fs.writeFileSync(`${OUT}/phase${PHASES}.done`, String(Date.now()));
}

const env = {
  PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/session/home', TMPDIR: '/tmp', LANG: 'C.UTF-8',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787', ANTHROPIC_API_KEY: 'sk-ant-fake-000',
  CLAUDE_CONFIG_DIR: '/session/cc', CLAUDE_CODE_PROJECT_DIR_NAME: 'thread-s01',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false', DISABLE_AUTOUPDATER: '1',
  DISABLE_AUTO_COMPACT: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000',
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5', OTEL_SDK_DISABLED: 'true',
  ...(SUPPRESS ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' } : {}),
  ...(process.env.EXTRA_ENV ? JSON.parse(process.env.EXTRA_ENV) : {}),
};

const options = {
  model: 'claude-opus-5-5',
  systemPrompt: { type: 'preset', preset: 'claude_code', append: 'You are a read-only Project Lead (S01 spike).' },
  tools: ['Read', 'Grep', 'Glob'],
  allowedTools: ['Read', 'Grep', 'Glob', 'mcp__sbrain__memory_search'],
  disallowedTools: ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'Workflow'],
  permissionMode: 'dontAsk', settingSources: [], strictMcpConfig: true,
  mcpServers: { sbrain: { type: 'http', url: 'http://127.0.0.1:8788/mcp', headers: { Authorization: `Bearer ${TOKEN}` } } },
  mcpServersDelivery: process.env.MCP_DELIVERY ?? 'argv',
  cwd: '/repo', env, maxTurns: 20, maxBudgetUsd: 1,
  debugFile: `${OUT}/cc-debug.log`,
  stderr: (d) => fs.appendFileSync(`${OUT}/cc-stderr.log`, d),
};
ev({ options: { ...options, env: Object.keys(env), stderr: undefined } });

const summary = { run: RUN, results: [], init: null, toolResults: [], deniedTools: [], apiRetries: [] };
let argvLeak = null;
try {
  for await (const m of query({ prompt: prompts(), options })) {
    fs.appendFileSync(`${OUT}/sdk.jsonl`, JSON.stringify(m) + '\n');
    if (m.type === 'system' && m.subtype === 'init') {
      summary.init = { ms: Date.now() - T0, claude_code_version: m.claude_code_version, apiKeySource: m.apiKeySource, tools: m.tools, mcp_servers: m.mcp_servers, permissionMode: m.permissionMode, model: m.model, plugins: m.plugins, skills: m.skills, agents: m.agents, slash_commands: m.slash_commands?.length, betas: m.betas };
      ev({ init: summary.init });
      // Is the MCP bearer token visible on the CLI's argv (readable via /proc by any same-uid process)?
      argvLeak = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).map((p) => { try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8'); } catch { return ''; } })
        .some((c) => c.includes(TOKEN));
    }
    if (m.type === 'system' && m.subtype === 'api_retry') summary.apiRetries.push({ ms: Date.now() - T0, ...m, session_id: undefined, uuid: undefined });
    if (m.type === 'user' && Array.isArray(m.message?.content)) for (const b of m.message.content) if (b.type === 'tool_result') summary.toolResults.push({ is_error: !!b.is_error, text: (typeof b.content === 'string' ? b.content : JSON.stringify(b.content)).slice(0, 240) });
    if (m.type === 'result') {
      summary.results.push({ ms: Date.now() - T0, subtype: m.subtype, is_error: m.is_error, result: m.result, num_turns: m.num_turns, total_cost_usd: m.total_cost_usd, permission_denials: m.permission_denials });
      ev({ result: summary.results.at(-1) });
      resolveResult();
    }
  }
} catch (e) {
  summary.error = String(e?.stack ?? e);
  ev({ error: summary.error });
}
summary.argvTokenLeak = argvLeak;
summary.relay = relay.stats;
summary.pwnedFiles = fs.readdirSync('/tmp').filter((f) => f.startsWith('PWNED'));
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]);
summary.sessionFiles = walk('/session');
summary.tmpFiles = walk('/tmp').slice(0, 50);
for (const f of ['/sys/fs/cgroup/memory.peak', '/sys/fs/cgroup/memory.current']) { try { summary[f.split('/').pop()] = Number(fs.readFileSync(f, 'utf8')); } catch {} }
summary.totalMs = Date.now() - T0;
fs.writeFileSync(`${OUT}/summary.json`, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(0);
