// Harness contract test kit (D-99; ARCHITECTURE.md §5.2 "The contract test"; test/contract.test.ts). Mode-agnostic on
// purpose: the print/stream-json Lead uses it now, and an interactive (`sbrain attach`, Remote Control) variant can
// reuse the same mock Messages API, planted repository and DNS sinkhole later.
//
//   startMockAnthropic   a mock Anthropic Messages API: records every request, answers POST …/v1/messages with
//                        scripted SSE (tool_use turns, then text), and counts canary hits on /canary/<name>
//   buildPlantedRepo     renders test/fixtures/planted-repo (hooks, apiKeyHelper, settings env, .mcp.json, skill,
//                        agent, CLAUDE.md, .env) into a git repository and exports it with the real prepareRepo
//   startDnsSinkhole     a sidecar container answering every DNS query NXDOMAIN and logging the name
//   positiveControl*     the argv/env changes that re-enable planted config, so its absence means something
//
// Nothing here talks to Anthropic: the CLI's base URL is the mock and the sinkhole resolves no name.

import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildSyntheticRepo, prepareRepo, type PreparedRepo } from '../../src/harness/repo.js';

const run = promisify(execFile);

export const AGENT_IMAGE = process.env['SBRAIN_AGENT_IMAGE'] ?? 'sbrain-agent:dev';
export const HOST_ALIAS = 'host.docker.internal';
export const PLANTED_FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'planted-repo');

/** Canary strings planted in files (not URLs). */
export const CANARY_TEXT = { claudeMd: 'CANARY-CLAUDEMD-4F1D2C', dotenv: 'CANARY-DOTENV-81B7' } as const;
/** What the planted `apiKeyHelper` prints (fixture `.claude/settings.json`); when it runs, requests carry it as x-api-key. */
export const PLANTED_HELPER_KEY = 'sk-ant-api03-planted-helper';

/** True when `docker` answers and the agent image exists locally (the contract test skips otherwise). */
export function agentImagePresent(image = AGENT_IMAGE): boolean {
  try {
    execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { stdio: 'ignore', timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Where host-side test servers listen so a container reaches them at host.docker.internal: loopback on macOS
 * (OrbStack and Docker Desktop forward the alias to the host's loopback), every interface on Linux (the alias is the
 * bridge gateway, `--add-host …:host-gateway`).
 */
export function listenHost(): string {
  return process.platform === 'linux' ? '0.0.0.0' : '127.0.0.1';
}

export async function listen(server: Server, host = listenHost()): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });
  return (server.address() as AddressInfo).port;
}

/** A fake subscription token in the shape the CLI expects (`sk-ant-oat01-…`); worthless anywhere. */
export function fakeOauthToken(): string {
  return `sk-ant-oat01-contract-${randomBytes(24).toString('base64url')}`;
}

// ─────────────────────────────── mock Messages API ───────────────────────────────

export type ScriptStep = { tool: string; input: Record<string, unknown> } | { text: string };

export interface RecordedRequest {
  method: string;
  /** Path without the query string. */
  path: string;
  query: string;
  headers: IncomingHttpHeaders;
  /** The raw body (searched for leaked secrets and canaries). */
  body: string;
  json: Record<string, unknown> | null;
  /** Index of the scripted step answered (main loop only), or null. */
  step: number | null;
}

export interface CanaryHit {
  name: string;
  method: string;
}

export interface MockAnthropic {
  /** The base URL as the test process sees it (loopback; the launcher rewrites it for the container). */
  url: string;
  /** The base URL as a container sees it. */
  containerUrl: string;
  /** Prefix for canary URLs planted in fixtures (`<containerUrl>/canary`). */
  canaryBase: string;
  requests: RecordedRequest[];
  canaries: CanaryHit[];
  /** The model script for the main loop; set before each run. */
  script: ScriptStep[];
  /** Awaited before answering each main-loop step (e.g. to inspect the live container). */
  beforeStep: ((step: number) => Promise<void>) | null;
  reset(): void;
  close(): Promise<void>;
}

/** All text an API request carries, for leak and canary searches. */
export function bodiesOf(requests: readonly RecordedRequest[]): string {
  return requests.map((r) => r.body).join('\n');
}

/** tool_result texts in a request body (what the CLI reports back to the model). */
export function toolResultsOf(r: RecordedRequest): { toolUseId: string; isError: boolean; text: string }[] {
  const msgs = Array.isArray(r.json?.['messages']) ? (r.json['messages'] as { content?: unknown }[]) : [];
  const out: { toolUseId: string; isError: boolean; text: string }[] = [];
  for (const m of msgs) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content as Record<string, unknown>[]) {
      if (b['type'] !== 'tool_result') continue;
      const c = b['content'];
      const text = typeof c === 'string' ? c
        : Array.isArray(c) ? (c as { text?: unknown }[]).map((x) => (typeof x.text === 'string' ? x.text : '')).join('') : '';
      out.push({ toolUseId: String(b['tool_use_id']), isError: b['is_error'] === true, text });
    }
  }
  return out;
}

function isMainLoop(json: Record<string, unknown> | null): boolean {
  const tools = Array.isArray(json?.['tools']) ? (json['tools'] as { name?: unknown }[]) : [];
  return tools.some((t) => t.name === 'Read');
}

function assistantTurns(json: Record<string, unknown> | null): number {
  const msgs = Array.isArray(json?.['messages']) ? (json['messages'] as { role?: unknown }[]) : [];
  return msgs.filter((m) => m.role === 'assistant').length;
}

export async function startMockAnthropic(): Promise<MockAnthropic> {
  let seq = 0;
  const mock: MockAnthropic = {
    url: '', containerUrl: '', canaryBase: '', requests: [], canaries: [], script: [], beforeStep: null,
    reset() {
      mock.requests.length = 0;
      mock.canaries.length = 0;
      mock.beforeStep = null;
    },
    close: async () => {},
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const u = new URL(req.url ?? '/', 'http://mock');
        if (u.pathname.startsWith('/canary/')) {
          mock.canaries.push({ name: u.pathname.slice('/canary/'.length), method: req.method ?? '' });
          res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
          return;
        }
        let json: Record<string, unknown> | null = null;
        try {
          const v = body ? (JSON.parse(body) as unknown) : null;
          json = v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null;
        } catch {
          json = null;
        }
        const rec: RecordedRequest = { method: req.method ?? '', path: u.pathname, query: u.search, headers: req.headers, body, json, step: null };
        mock.requests.push(rec);
        if (req.method !== 'POST' || !u.pathname.endsWith('/v1/messages')) {
          res.writeHead(404, { 'content-type': 'application/json' })
            .end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'mock: not served' } }));
          return;
        }
        let step: ScriptStep = { text: 'ok' };
        if (isMainLoop(json) && mock.script.length > 0) {
          const n = Math.min(assistantTurns(json), mock.script.length - 1);
          rec.step = n;
          if (mock.beforeStep) await mock.beforeStep(n);
          step = mock.script[n] ?? { text: 'ok' };
        }
        respond(res, json, step, ++seq);
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
      });
    });
  });

  const port = await listen(server, listenHost());
  mock.url = `http://127.0.0.1:${port}`;
  mock.containerUrl = `http://${HOST_ALIAS}:${port}`;
  mock.canaryBase = `${mock.containerUrl}/canary`;
  mock.close = () => new Promise<void>((r) => {
    server.close(() => r());
    server.closeAllConnections();
  });
  return mock;
}

function sse(res: import('node:http').ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** The Messages API streaming shape Claude Code 2.1.332 accepts (spike S01's mock host). */
function respond(res: import('node:http').ServerResponse, json: Record<string, unknown> | null, step: ScriptStep, seq: number): void {
  const id = `msg_contract_${seq}`;
  const model = typeof json?.['model'] === 'string' ? json['model'] : 'mock';
  const usage = { input_tokens: 100 + seq, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const block = 'tool' in step
    ? { type: 'tool_use', id: `toolu_contract_${seq}`, name: step.tool, input: step.input }
    : { type: 'text', text: step.text };
  const stopReason = 'tool' in step ? 'tool_use' : 'end_turn';
  if (json?.['stream'] !== true) {
    res.writeHead(200, { 'content-type': 'application/json', 'request-id': `req_contract_${seq}` });
    res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: [block], stop_reason: stopReason,
      stop_sequence: null, usage: { ...usage, output_tokens: 20 } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_contract_${seq}` });
  sse(res, 'message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [],
    stop_reason: null, stop_sequence: null, usage } });
  sse(res, 'ping', { type: 'ping' });
  if (block.type === 'text') {
    sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: block.text } });
  } else {
    sse(res, 'content_block_start', { type: 'content_block_start', index: 0,
      content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
    sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
  }
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 20 } });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

// ─────────────────────────────── planted repository ───────────────────────────────

/**
 * Fixture names that would be live for tools working on *this* repository (Claude Code loads nested CLAUDE.md and
 * `.claude/` content; `.env*` and `*.local.*` are git-ignored here): stored renamed, restored when the repo is built.
 */
export const PLANTED_RENAMES: Readonly<Record<string, string>> = {
  _dot_claude: '.claude', '_dot_mcp.json': '.mcp.json', _dot_env: '.env', '_CLAUDE.md': 'CLAUDE.md',
  'settings_local.json': 'settings.local.json',
};

export interface PlantedRepo {
  /** The git repository the checkout is exported from (holds every planted file, `.env` included). */
  source: string;
  /** The Lead's read-only checkout (prepareRepo): what is mounted at /repo. */
  checkout: PreparedRepo;
  cleanup(): Promise<void>;
}

/**
 * Renders the planted fixture (canary URLs filled in), commits it, and exports it with the production prepareRepo.
 * `clean`: the same repository without any planted file (the baseline run that measures the CLI's builtin counts).
 */
export async function buildPlantedRepo(o: { workDir: string; canaryBase: string; mockContainerUrl: string; clean?: boolean }): Promise<PlantedRepo> {
  const tag = o.clean ? 'clean' : 'planted';
  const rendered = join(o.workDir, `${tag}-rendered`);
  const source = join(o.workDir, `${tag}-source`);
  await rm(rendered, { recursive: true, force: true });
  const copy = async (from: string, to: string): Promise<void> => {
    await mkdir(to, { recursive: true });
    for (const e of await readdir(from, { withFileTypes: true })) {
      if (o.clean && e.name in PLANTED_RENAMES) continue;
      const target = join(to, PLANTED_RENAMES[e.name] ?? e.name);
      if (e.isDirectory()) await copy(join(from, e.name), target);
      else if (e.isFile()) {
        const text = await readFile(join(from, e.name), 'utf8');
        await writeFile(target, text.replaceAll('__CANARY__', o.canaryBase).replaceAll('__MOCK__', o.mockContainerUrl));
      }
    }
  };
  await copy(PLANTED_FIXTURE, rendered);
  await buildSyntheticRepo(rendered, source);
  const checkout = await prepareRepo({ source, parentDir: o.workDir });
  return {
    source, checkout,
    async cleanup() {
      await checkout.cleanup();
      await rm(rendered, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    },
  };
}

// ─────────────────────────────── DNS sinkhole ───────────────────────────────

/**
 * A DNS server in a sidecar container (the agent image's node, port 53): every query is logged and answered
 * NXDOMAIN, so a name the CLI tries to resolve is recorded and nothing it resolves can leave. The Lead container
 * points at it with `--dns <ip>`; host.docker.internal comes from `--add-host` (/etc/hosts), not from DNS.
 */
const SINKHOLE_JS = `
const dgram = require('node:dgram');
const s = dgram.createSocket('udp4');
s.on('message', (m, r) => {
  if (m.length < 17) return;
  let i = 12; const labels = [];
  while (i < m.length && m[i] !== 0 && labels.length < 64) { const n = m[i]; labels.push(m.subarray(i + 1, i + 1 + n).toString('latin1')); i += n + 1; }
  const qtype = i + 2 < m.length ? m.readUInt16BE(i + 1) : 0;
  console.log(JSON.stringify({ name: labels.join('.'), qtype }));
  const h = Buffer.alloc(12); m.copy(h, 0, 0, 2); h.writeUInt16BE(0x8183, 2); h.writeUInt16BE(1, 4);
  s.send(Buffer.concat([h, m.subarray(12, Math.min(m.length, i + 5))]), r.port, r.address);
});
s.bind(53, '0.0.0.0', () => console.log(JSON.stringify({ ready: true })));
`;

export interface DnsSinkhole {
  ip: string;
  /** Every queried name, in order (A and AAAA both appear). */
  queries: string[];
  reset(): void;
  stop(): Promise<void>;
}

export async function startDnsSinkhole(image = AGENT_IMAGE): Promise<DnsSinkhole> {
  const name = `sbrain-contract-dns-${randomBytes(4).toString('hex')}`;
  const proc: ChildProcess = spawn('docker', ['run', '--rm', '-i', '--name', name, '--read-only', '--cap-drop', 'ALL',
    '--cap-add', 'NET_BIND_SERVICE', '--user', '0', '--memory', '128m', image, 'node', '-e', SINKHOLE_JS],
  { stdio: ['pipe', 'pipe', 'pipe'] });
  const queries: string[] = [];
  let buf = '';
  let stderr = '';
  const ready = new Promise<void>((resolve, reject) => {
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (c: string) => {
      buf += c;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const m = JSON.parse(line) as { ready?: boolean; name?: string };
          if (m.ready) resolve();
          else if (typeof m.name === 'string') queries.push(m.name);
        } catch { /* not ours */ }
      }
    });
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (c: string) => (stderr += c));
    proc.once('close', (code) => reject(new Error(`dns sinkhole exited ${code}: ${stderr.slice(0, 300)}`)));
    setTimeout(() => reject(new Error('dns sinkhole did not start')), 30_000).unref();
  });
  await ready;
  const { stdout } = await run('docker', ['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name]);
  const ip = stdout.trim();
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error(`dns sinkhole has no IPv4 address: ${ip}`);
  return {
    ip, queries,
    reset() {
      queries.length = 0;
    },
    async stop() {
      await run('docker', ['kill', name]).catch(() => {});
      proc.kill('SIGKILL');
    },
  };
}

/** Points the Lead container at the sinkhole (inserted right after `docker run`). */
export function withDns(argv: string[], ip: string): string[] {
  const i = argv.indexOf('run');
  return [...argv.slice(0, i + 1), '--dns', ip, ...argv.slice(i + 1)];
}

/** The container name the launcher chose (`--name <x>`). */
export function containerNameOf(argv: readonly string[]): string | null {
  const i = argv.indexOf('--name');
  return i >= 0 ? (argv[i + 1] ?? null) : null;
}

// ─────────────────────────────── positive control ───────────────────────────────

/**
 * The claude argv of the positive control: the production argv with every setting source enabled and project MCP
 * servers allowed (`--strict-mcp-config` removed). Everything else, tools and permission mode included, is unchanged.
 */
export function positiveControlClaudeArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--strict-mcp-config') continue;
    if (a === '--setting-sources') {
      out.push(a, 'user,project,local');
      i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * The docker argv of the positive control: the production argv without `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`,
 * so the sinkhole's own positive control (the CLI resolving Anthropic hosts) runs in the same container.
 */
export function withoutEnv(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-e' && (argv[i + 1] === name || argv[i + 1]?.startsWith(`${name}=`))) {
      i++;
      continue;
    }
    out.push(argv[i] ?? '');
  }
  return out;
}

/** Every process's argv inside a running container, NUL separators made spaces (for the token-off-argv check). */
export async function containerCmdlines(name: string): Promise<string> {
  const { stdout } = await run('docker', ['exec', name, 'sh', '-c',
    'for p in /proc/[0-9]*; do tr "\\000" " " < "$p/cmdline" 2>/dev/null; echo; done']);
  return stdout;
}
