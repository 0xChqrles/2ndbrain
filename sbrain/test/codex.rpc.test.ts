// The Codex app-server JSON-RPC client (plan step 4 C2, D-299): framing (a frame split over chunks, several frames in
// one chunk, a multi-byte character cut between chunks, garbage lines, a last frame with no newline), request/response
// correlation, server errors, timeouts and aborts, notifications (known, unknown, extra fields, `emittedAtMs`), server
// requests (plan C3's auto-answers, a refused unknown method, a throwing handler), the handshake, close, a spawned
// app-server whose exit or kill rejects every pending call, a child whose grandchild holds stdout past its exit (the
// STDIO_DRAIN_MS timer), a write to a closed stdin (EPIPE), the end-of-stdout grace, and linear framing of a big frame.
// The fake app-server (test/support/codex-app-server-fake.ts) speaks the real framing, in process over streams and as a
// child over real pipes. Nothing here runs codex.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { autoAnswers } from '../src/harness/codex/answers.js';
import { CODEX_PROTOCOL_VERSION, SERVER_NOTIFICATION_METHODS, type GetAccountRateLimitsResponse } from '../src/harness/codex/protocol/index.js';
import {
  CodexRpc, NOISY_NOTIFICATIONS, RPC_INTERNAL_ERROR, RPC_INVALID_REQUEST, RpcCancelledError, RpcClosedError, RpcError, STDIO_DRAIN_MS,
  type CodexNotification, type RpcOptions,
} from '../src/harness/codex/rpc.js';
import { FAKE_CODEX_HOME, serveFakeAppServer, type FakeScript } from './support/codex-app-server-fake.js';

const SBRAIN_DIR = new URL('..', import.meta.url).pathname;
const FAKE = join(SBRAIN_DIR, 'test', 'support', 'codex-app-server-fake.ts');
const scratch = mkdtempSync(join(tmpdir(), 'sbrain-codex-rpc-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const CLIENT = { name: 'sbrain', title: null, version: '0.0.0' };
type Frame = Record<string, unknown>;

/** A raw connection: what the client writes is parsed into `sent`; the test writes the server's side by hand. */
function raw(o: RpcOptions = {}): { rpc: CodexRpc; server: PassThrough; sent: Frame[] } {
  const server = new PassThrough();
  const client = new PassThrough();
  const sent: Frame[] = [];
  let buf = '';
  client.setEncoding('utf8');
  client.on('data', (c: string) => {
    buf += c;
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      sent.push(JSON.parse(buf.slice(0, nl)) as Frame);
      buf = buf.slice(nl + 1);
    }
  });
  return { rpc: new CodexRpc(server, client, o), server, sent };
}

/** The client against the fake app-server, in process; `frames`: what the fake received. */
function fake(script: FakeScript = {}, o: RpcOptions = {}): { rpc: CodexRpc; frames: Frame[]; notes: CodexNotification[] } {
  const toClient = new PassThrough();
  const toServer = new PassThrough();
  const frames: Frame[] = [];
  const notes: CodexNotification[] = [];
  serveFakeAppServer(toServer, toClient, script, { log: (f) => frames.push(f), exit: () => toClient.end() });
  const rpc = new CodexRpc(toClient, toServer, { onNotification: (n) => notes.push(n), ...o });
  return { rpc, frames, notes };
}

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await tick(5);
  }
}
const methods = (notes: CodexNotification[]): string[] => notes.map((n) => n.method);

/** Starts a thread and a turn, and waits for the turn to complete; returns the turn id. */
async function oneTurn(rpc: CodexRpc, notes: CodexNotification[]): Promise<string> {
  await rpc.initialize(CLIENT);
  const t = await rpc.request('thread/start', { cwd: '/work', model: 'gpt-6.2-sol', approvalPolicy: 'never', sandbox: 'danger-full-access' });
  const { turn } = await rpc.request('turn/start', { threadId: t.thread.id, input: [{ type: 'text', text: 'go', text_elements: [] }] });
  await until(() => notes.some((n) => n.method === 'turn/completed' && n.params.turn.id === turn.id));
  return turn.id;
}

describe('framing', () => {
  it('reassembles a frame split over chunks and splits several frames in one chunk, across a cut multi-byte character', async () => {
    const notes: CodexNotification[] = [];
    const { server } = raw({ onNotification: (n) => notes.push(n) });
    const a = JSON.stringify({ method: 'thread/status/changed', params: { threadId: 'é→🙂', status: { type: 'idle' } }, emittedAtMs: 1 });
    const b = JSON.stringify({ method: 'thread/status/changed', params: { threadId: 't2', status: { type: 'idle' } }, emittedAtMs: 2 });
    const bytes = Buffer.from(`${a}\n${b}\n${a}`);
    const cut = bytes.indexOf(Buffer.from('🙂')) + 2; // inside the 4-byte emoji
    server.write(bytes.subarray(0, 5));
    server.write(bytes.subarray(5, cut));
    server.write(bytes.subarray(cut));
    await tick();
    expect(notes).toHaveLength(2);
    server.write('\n');
    await tick();
    expect(notes.map((n) => (n.method === 'thread/status/changed' ? n.params.threadId : ''))).toEqual(['é→🙂', 't2', 'é→🙂']);
    expect(notes.map((n) => n.emittedAtMs)).toEqual([1, 2, 1]);
  });

  it('drops garbage lines and frames that are not JSON objects, and goes on', async () => {
    const notes: CodexNotification[] = [];
    const { rpc, server } = raw({ onNotification: (n) => notes.push(n) });
    server.write('not json\n[1,2]\n"str"\n\n   \n{"neither":"request nor response"}\n');
    server.write(`${JSON.stringify({ method: 'thread/status/changed', params: { threadId: 't', status: { type: 'idle' } } })}\n`);
    await tick();
    expect(rpc.stats.dropped).toBe(4);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.emittedAtMs).toBeNull(); // an older server does not stamp it
    expect(rpc.closed).toBe(false);
  });

  it('reads a last frame that has no newline when stdout ends, then ends the connection', async () => {
    const notes: CodexNotification[] = [];
    const { rpc, server } = raw({ onNotification: (n) => notes.push(n) });
    server.end(JSON.stringify({ method: 'thread/status/changed', params: { threadId: 't', status: { type: 'idle' } } }));
    expect(await rpc.done).toBe('app-server closed its stdout');
    expect(notes).toHaveLength(1);
  });

  it('frames a 40 MB reply cut in 64 KiB chunks in linear time, a newline at a chunk edge, and caps an endless line', async () => {
    const { rpc, server } = raw();
    const big = 'x'.repeat(40 * 1024 * 1024);
    const frame = `${JSON.stringify({ id: 1, result: { big } })}\n${JSON.stringify({ id: 2, result: { small: true } })}\n`;
    const a = rpc.request('thread/read', { threadId: 't', includeTurns: true });
    const b = rpc.request('thread/read', { threadId: 't' });
    const t0 = performance.now();
    for (let i = 0; i < frame.length; i += 64 * 1024) server.write(frame.slice(i, i + 64 * 1024));
    const ra = await a as unknown as { big: string };
    const ms = performance.now() - t0;
    expect(ra.big.length).toBe(big.length);
    expect(await b).toEqual({ small: true });
    // Rescanning the whole pending line on every chunk took ~1.8 s here (quadratic); one scan per chunk takes tens of ms.
    expect(ms).toBeLessThan(1_000);

    const c = rpc.request('model/list', {});
    server.write('{"id":3,'); // a frame whose newline is the next chunk's first character
    server.write('"result":{"c":1}}');
    server.write('\n');
    expect(await c).toEqual({ c: 1 });
    expect(rpc.stats.dropped).toBe(0);

    const chunk = 'y'.repeat(8 * 1024 * 1024);
    const d = rpc.request('model/list', {}).catch((e: unknown) => e);
    for (let i = 0; i < 9 && !rpc.closed; i += 1) server.write(chunk); // 72 Mi characters with no newline
    expect(await rpc.done).toBe('app-server sent a line over 67108864 characters');
    expect(await d).toBeInstanceOf(RpcClosedError);
  }, 30_000);
});

describe('requests', () => {
  it('writes one line per request with integer ids and no jsonrpc member; omits absent params', async () => {
    const { rpc, server, sent } = raw();
    const a = rpc.request('model/list', { limit: 5 });
    const b = rpc.request('account/rateLimits/read', undefined);
    await tick();
    expect(sent).toEqual([{ id: 1, method: 'model/list', params: { limit: 5 } }, { id: 2, method: 'account/rateLimits/read' }]);
    server.write(`${JSON.stringify({ id: 2, result: { b: true } })}\n${JSON.stringify({ id: 1, result: { a: true } })}\n`);
    expect(await a).toEqual({ a: true }); // answered out of order: correlated by id
    expect(await b).toEqual({ b: true });
  });

  it('rejects with the server error (code, message, data); a malformed error is an internal error', async () => {
    const { rpc, server } = raw();
    const a = rpc.request('thread/read', { threadId: 'x' });
    const b = rpc.request('thread/read', { threadId: 'y' });
    server.write(`${JSON.stringify({ id: 1, error: { code: -32001, message: 'overloaded', data: { retry: true } } })}\n`);
    server.write(`${JSON.stringify({ id: 2, error: 'nope' })}\n`);
    const ea = await a.catch((e: unknown) => e);
    expect(ea).toBeInstanceOf(RpcError);
    expect(ea).toMatchObject({ code: -32001, message: 'thread/read: overloaded', data: { retry: true } });
    expect(await b.catch((e: unknown) => e)).toMatchObject({ code: RPC_INTERNAL_ERROR });
  });

  it('a timeout or an abort rejects locally; the late answer is dropped, not delivered to another call', async () => {
    const { rpc, server, sent } = raw();
    const t = await rpc.request('thread/read', { threadId: 'x' }, { timeoutMs: 20 }).catch((e: unknown) => e);
    expect(t).toBeInstanceOf(RpcCancelledError);
    expect(t).toMatchObject({ why: 'timeout' });
    const ctl = new AbortController();
    const p = rpc.request('thread/read', { threadId: 'y' }, { signal: ctl.signal });
    ctl.abort();
    expect(await p.catch((e: unknown) => e)).toMatchObject({ why: 'aborted' });
    expect(await rpc.request('thread/read', { threadId: 'z' }, { signal: ctl.signal }).catch((e: unknown) => e)).toMatchObject({ why: 'aborted' });
    const next = rpc.request('thread/read', { threadId: 'w' });
    server.write(`${JSON.stringify({ id: 1, result: 'late' })}\n${JSON.stringify({ id: 2, result: 'late' })}\n`);
    server.write(`${JSON.stringify({ id: 3, result: 'mine' })}\n`);
    expect(await next).toBe('mine');
    expect(rpc.stats.dropped).toBe(2);
    expect(sent.map((f) => f['id'])).toEqual([1, 2, 3]); // the already-aborted call never went out
  });

  it('close rejects every pending call, refuses new ones, ends stdin and resolves done', async () => {
    const { rpc } = raw();
    const a = rpc.request('thread/read', { threadId: 'x' });
    const b = rpc.request('model/list', {});
    rpc.close('test over');
    for (const p of [a, b]) {
      const e = await p.catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RpcClosedError);
      expect((e as Error).message).toBe('test over');
    }
    expect(await rpc.request('model/list', {}).catch((e: unknown) => e)).toBeInstanceOf(RpcClosedError);
    expect(await rpc.done).toBe('test over');
    rpc.close('again'); // idempotent
    expect(await rpc.done).toBe('test over');
  });
});

describe('against the fake app-server', () => {
  it.each(['line', 'split', 'batch'] as const)('handshake, a thread and a turn with tools, framing %s', async (framing) => {
    const { rpc, frames, notes } = fake({ framing, tools: ['sbrain/memory_search', 'shell'], reply: 'all done 🙂', usage: { input: 1200, cachedInput: 800, output: 90 } });
    const init = await rpc.initialize(CLIENT);
    expect(init.codexHome).toBe(FAKE_CODEX_HOME);
    const t = await rpc.request('thread/start', { cwd: '/work', model: 'gpt-6.2-sol', approvalPolicy: 'never', sandbox: 'danger-full-access' });
    expect(t.model).toBe('gpt-6.2-sol');
    const { turn } = await rpc.request('turn/start', { threadId: t.thread.id, input: [{ type: 'text', text: 'go', text_elements: [] }] });
    expect(turn.status).toBe('inProgress');
    await until(() => notes.some((n) => n.method === 'turn/completed'));
    expect(methods(notes)).toEqual(['thread/started', 'turn/started', 'item/started', 'item/completed', 'item/started', 'item/completed',
      'item/started', 'item/completed', 'thread/tokenUsage/updated', 'turn/completed']);
    expect(notes.every((n) => typeof n.emittedAtMs === 'number')).toBe(true);
    const done = notes.filter((n) => n.method === 'item/completed').map((n) => n.params.item);
    expect(done.map((i) => (i.type === 'mcpToolCall' ? `${i.server}/${i.tool}` : i.type === 'agentMessage' ? i.text : i.type)))
      .toEqual(['sbrain/memory_search', 'sbrain/shell', 'all done 🙂']);
    const usage = notes.find((n) => n.method === 'thread/tokenUsage/updated');
    expect(usage?.method === 'thread/tokenUsage/updated' && usage.params.tokenUsage.last).toMatchObject({ inputTokens: 1200, cachedInputTokens: 800, outputTokens: 90 });
    // What the client sent: the handshake first, no jsonrpc member anywhere.
    expect(frames[0]).toMatchObject({ id: 1, method: 'initialize', params: { clientInfo: CLIENT,
      capabilities: { experimentalApi: false, optOutNotificationMethods: [...NOISY_NOTIFICATIONS] } } });
    expect(frames[1]).toEqual({ method: 'initialized' });
    expect(frames.some((f) => 'jsonrpc' in f)).toBe(false);
    rpc.close();
  });

  it('a request before initialize is refused, as the real server does', async () => {
    const { rpc } = fake();
    const e = await rpc.request('model/list', {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RpcError);
    expect(e).toMatchObject({ code: RPC_INVALID_REQUEST });
    rpc.close();
  });

  it('a method the server does not know is answered -32600, and the connection goes on', async () => {
    const { rpc } = fake();
    await rpc.initialize(CLIENT);
    const e = await rpc.request('thread/fork' as 'thread/read', { threadId: 'x' }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: RPC_INVALID_REQUEST });
    expect((await rpc.request('model/list', {})).data.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra']);
    rpc.close();
  });

  it('tolerates notifications it does not read, unknown fields and garbage; a throwing handler does not stop the reader', async () => {
    let calls = 0;
    const seen: CodexNotification[] = [];
    const { rpc } = fake({ greet: [
      JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: 'x' }, emittedAtMs: 1 }),
      JSON.stringify({ method: 'some/futureNotification', params: {}, emittedAtMs: 1, extra: true }),
      'garbage {',
      JSON.stringify({ method: 'thread/status/changed', params: { threadId: 'a', status: { type: 'idle' }, futureField: 1 }, emittedAtMs: 5, more: 'x' }),
      JSON.stringify({ method: 'thread/status/changed', params: { threadId: 'b', status: { type: 'idle' } }, emittedAtMs: 6 }),
    ] }, { onNotification: (n) => {
      calls += 1;
      if (calls === 1) throw new Error('handler bug');
      seen.push(n);
    } });
    await rpc.initialize(CLIENT);
    await until(() => calls === 2);
    expect(rpc.stats).toEqual({ dropped: 1, ignored: 2 });
    expect(seen).toEqual([{ method: 'thread/status/changed', params: { threadId: 'b', status: { type: 'idle' } }, emittedAtMs: 6 }]);
    rpc.close();
  });

  it('answers server requests with plan C3 auto-answers; an unknown or unhandled one gets -32600 at once', async () => {
    const ids = { threadId: 'th', turnId: 'tu', itemId: 'it' };
    const { rpc, frames, notes } = fake({ serverRequests: [
      { method: 'item/commandExecution/requestApproval', params: { ...ids, kind: 'command', startedAtMs: 1, environmentId: null, command: 'ls' } },
      { method: 'item/fileChange/requestApproval', params: { ...ids, startedAtMs: 1 } },
      { method: 'item/permissions/requestApproval', params: { ...ids, environmentId: null, startedAtMs: 1, cwd: '/w', reason: null,
        permissions: { network: { enabled: true }, fileSystem: null } } },
      { method: 'mcpServer/elicitation/request', params: { threadId: 'th', turnId: 'tu', serverName: 'x' } },
      { method: 'item/tool/requestUserInput', params: { ...ids, questions: [{ id: 'q1', header: '', question: '?', isOther: false, isSecret: false, options: null }],
        isBlocking: true, autoResolutionMs: null } },
      { method: 'applyPatchApproval', params: {} },
      { method: 'execCommandApproval', params: {} },
      { method: 'item/tool/call', params: {} },
      { method: 'account/chatgptAuthTokens/refresh', params: {} },
    ] }, { serverRequests: autoAnswers });
    await oneTurn(rpc, notes);
    const msg = notes.filter((n) => n.method === 'item/completed').map((n) => n.params.item).find((i) => i.type === 'agentMessage');
    const answers = JSON.parse((msg?.type === 'agentMessage' ? msg.text : '').replace(/^done /, '')) as unknown[];
    expect(answers).toEqual([
      { result: { decision: 'acceptForSession' } },
      { result: { decision: 'acceptForSession' } },
      { result: { permissions: { network: { enabled: true } }, scope: 'session' } },
      { result: { action: 'decline', content: null, _meta: null } },
      { result: { answers: {} } },
      { result: { decision: 'approved_for_session' } },
      { result: { decision: 'approved_for_session' } },
      { error: { code: RPC_INVALID_REQUEST, message: 'sbrain does not handle item/tool/call' } },
      { error: { code: RPC_INVALID_REQUEST, message: 'sbrain does not handle account/chatgptAuthTokens/refresh' } },
    ]);
    // The answers echo the server's ids (strings here) and carry no jsonrpc member.
    expect(frames.filter((f) => 'result' in f || 'error' in f).map((f) => f['id'])).toEqual(answers.map((_, i) => `srv-${i}`));
    expect(frames.some((f) => 'jsonrpc' in f)).toBe(false);
    rpc.close();
  });

  it('a handler that throws answers with its RpcError, or -32603; no handlers at all refuses every server request', async () => {
    const reqs = [{ method: 'item/fileChange/requestApproval', params: {} }, { method: 'item/commandExecution/requestApproval', params: {} }];
    const a = fake({ serverRequests: reqs }, { serverRequests: {
      'item/fileChange/requestApproval': () => { throw new RpcError(-32000, 'not now', { why: 'test' }); },
      'item/commandExecution/requestApproval': async () => { throw new Error('bug'); },
    } });
    await oneTurn(a.rpc, a.notes);
    const b = fake({ serverRequests: reqs });
    await oneTurn(b.rpc, b.notes);
    const errors = (f: Frame[]): unknown[] => f.filter((x) => 'error' in x).map((x) => x['error']);
    expect(errors(a.frames)).toEqual([{ code: -32000, message: 'not now', data: { why: 'test' } }, { code: RPC_INTERNAL_ERROR, message: 'bug' }]);
    expect(errors(b.frames)).toEqual([
      { code: RPC_INVALID_REQUEST, message: 'sbrain does not handle item/fileChange/requestApproval' },
      { code: RPC_INVALID_REQUEST, message: 'sbrain does not handle item/commandExecution/requestApproval' },
    ]);
    a.rpc.close();
    b.rpc.close();
  });

  it('turn/interrupt ends a hanging turn as interrupted; thread/read and thread/turns/list show it', async () => {
    const { rpc, notes } = fake({ hang: true });
    await rpc.initialize(CLIENT);
    const t = await rpc.request('thread/start', { cwd: '/work' });
    const { turn } = await rpc.request('turn/start', { threadId: t.thread.id, input: [{ type: 'text', text: 'go', text_elements: [] }] });
    await until(() => methods(notes).includes('turn/started'));
    await tick(20);
    expect(methods(notes)).not.toContain('turn/completed');
    expect(await rpc.request('turn/interrupt', { threadId: t.thread.id, turnId: turn.id })).toEqual({});
    await until(() => methods(notes).includes('turn/completed'));
    const read = await rpc.request('thread/read', { threadId: t.thread.id, includeTurns: true });
    expect(read.thread.turns.map((x) => [x.id, x.status])).toEqual([[turn.id, 'interrupted']]);
    const list = await rpc.request('thread/turns/list', { threadId: t.thread.id });
    expect(list.data.map((x) => x.status)).toEqual(['interrupted']);
    expect((await rpc.request('thread/read', { threadId: t.thread.id })).thread.turns).toEqual([]);
    rpc.close();
  });

  it('rate limits, a reroute and the account', async () => {
    const rateLimits: GetAccountRateLimitsResponse = { ordinaryUsageAllowed: true, rateLimitsByLimitId: null, rateLimitResetCredits: null,
      accountId: null, rateLimitUpsell: null, rateLimits: { limitId: 'codex', limitName: null, normalModelSlug: null, credits: null,
        primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 4_102_444_800 },
        secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 4_102_444_800 },
        individualLimit: null, spendControlReached: null, planType: 'plus', rateLimitReachedType: null } };
    const { rpc, notes } = fake({ rateLimits, reroute: { from: 'gpt-6.2-sol', to: 'gpt-6.2-astra' } });
    await oneTurn(rpc, notes);
    expect(await rpc.request('account/rateLimits/read', undefined)).toEqual(rateLimits);
    const updated = notes.find((n) => n.method === 'account/rateLimits/updated');
    expect(updated?.method === 'account/rateLimits/updated' && updated.params.rateLimits.primary?.usedPercent).toBe(42);
    const rerouted = notes.find((n) => n.method === 'model/rerouted');
    expect(rerouted?.method === 'model/rerouted' && rerouted.params).toMatchObject({ fromModel: 'gpt-6.2-sol', toModel: 'gpt-6.2-astra' });
    const acct = await rpc.request('account/read', {});
    expect(acct.account?.type === 'chatgpt' && acct.account.planType).toBe('plus');
    rpc.close();
  });

  it('the vendored protocol names its version; every notification sbrain reads is in the generated map', () => {
    expect(CODEX_PROTOCOL_VERSION).toBe(readFileSync(join(SBRAIN_DIR, 'src', 'harness', 'codex', 'protocol', 'VERSION'), 'utf8').trim());
    expect(SERVER_NOTIFICATION_METHODS).toEqual(expect.arrayContaining(['turn/completed', 'item/completed', 'thread/tokenUsage/updated',
      'account/rateLimits/updated', 'model/rerouted', 'error']));
  });
});

describe('a spawned app-server', () => {
  const spawnFake = (script: FakeScript, log?: string): ReturnType<typeof spawn> =>
    spawn(process.execPath, ['--import', 'tsx', FAKE], { cwd: SBRAIN_DIR, stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, FAKE_CODEX_SCRIPT: JSON.stringify(script), ...(log === undefined ? {} : { FAKE_CODEX_LOG: log }) } });

  it('a full turn over real pipes, frames cut in 3 bytes; closing stdin ends the server', async () => {
    const log = join(scratch, 'frames.jsonl');
    const child = spawnFake({ framing: 'split', tools: ['shell'] }, log);
    const notes: CodexNotification[] = [];
    const rpc = CodexRpc.overChild(child, { onNotification: (n) => notes.push(n) });
    await oneTurn(rpc, notes);
    expect(methods(notes).at(-1)).toBe('turn/completed');
    rpc.close();
    expect(await rpc.done).toBe('closed by sbrain');
    await until(() => child.exitCode !== null, 10_000);
    expect(child.exitCode).toBe(0);
    const received = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Frame);
    expect(received.map((f) => f['method'] ?? 'response')).toEqual(['initialize', 'initialized', 'thread/start', 'turn/start']);
  }, 30_000);

  it('the child exiting rejects every pending call with its exit code', async () => {
    const child = spawnFake({ exitOn: { method: 'turn/start', code: 3 } });
    const rpc = CodexRpc.overChild(child);
    await rpc.initialize(CLIENT);
    const t = await rpc.request('thread/start', { cwd: '/work' });
    const input = [{ type: 'text' as const, text: 'go', text_elements: [] }];
    const calls = [rpc.request('turn/start', { threadId: t.thread.id, input }), rpc.request('turn/start', { threadId: t.thread.id, input })];
    for (const p of calls) {
      const e = await p.catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RpcClosedError);
      expect((e as Error).message).toBe('app-server exited (code 3)');
    }
    expect(await rpc.done).toBe('app-server exited (code 3)');
    expect(await rpc.request('model/list', {}).catch((e: unknown) => e)).toBeInstanceOf(RpcClosedError);
  }, 30_000);

  it('a killed child rejects the pending call with the signal; a spawn error ends the connection', async () => {
    const log = join(scratch, 'killed.jsonl');
    const child = spawnFake({ ignore: ['thread/read'] }, log);
    const rpc = CodexRpc.overChild(child);
    await rpc.initialize(CLIENT);
    const pending = rpc.request('thread/read', { threadId: 'stuck' });
    await until(() => readFileSync(log, 'utf8').includes('thread/read')); // the server has it, and will never answer
    child.kill('SIGKILL');
    const e = await pending.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RpcClosedError);
    expect((e as Error).message).toBe('app-server exited (signal SIGKILL)');
    expect(await rpc.done).toBe('app-server exited (signal SIGKILL)');

    const missing = spawn(join(scratch, 'no-such-codex'), ['app-server'], { stdio: ['pipe', 'pipe', 'inherit'] });
    const r2 = CodexRpc.overChild(missing);
    const p2 = r2.request('model/list', {});
    expect(await r2.done).toMatch(/^app-server: spawn .*ENOENT/);
    expect(await p2.catch((x: unknown) => x)).toBeInstanceOf(RpcClosedError);
  }, 30_000);

  /** A shell child in its own process group, killed whole afterwards (its background grandchild included). */
  const spawnSh = (script: string): ReturnType<typeof spawn> =>
    spawn('/bin/sh', ['-c', script], { stdio: ['pipe', 'pipe', 'inherit'], detached: true });
  const killGroup = (child: ReturnType<typeof spawn>): void => {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      // already gone
    }
  };

  it('a child that exits while a grandchild holds its stdout ends the connection STDIO_DRAIN_MS later, with its exit code', async () => {
    const child = spawnSh('sleep 30 & exit 3'); // the background sleep inherits stdout, so the pipes never close
    try {
      const at = Date.now();
      const rpc = CodexRpc.overChild(child);
      const e = await rpc.request('thread/read', { threadId: 't' }).catch((x: unknown) => x);
      const ms = Date.now() - at;
      expect(e).toBeInstanceOf(RpcClosedError);
      expect((e as Error).message).toBe('app-server exited (code 3)');
      expect(await rpc.done).toBe('app-server exited (code 3)');
      expect(ms).toBeGreaterThanOrEqual(STDIO_DRAIN_MS - 100);
      expect(ms).toBeLessThan(STDIO_DRAIN_MS + 1_000);
    } finally {
      killGroup(child);
    }
  }, 30_000);

  it('a write to a child that closed its stdin (EPIPE) ends the connection cleanly instead of crashing sbrain', async () => {
    const child = spawnSh('exec 0<&-; echo ready; sleep 30');
    try {
      const rpc = CodexRpc.overChild(child);
      await until(() => rpc.stats.dropped === 1); // 'ready' (not a frame): stdin is closed now
      const pending = rpc.request('turn/interrupt', { threadId: 't', turnId: 'u' }).catch((x: unknown) => x);
      expect(await rpc.done).toMatch(/^app-server stdin: /);
      expect(await pending).toBeInstanceOf(RpcClosedError);
      expect(child.exitCode).toBeNull(); // the child still runs: the write error alone ended it
    } finally {
      killGroup(child);
    }
  }, 30_000);
});

describe('the end of stdout with a grace period', () => {
  it('waits endGraceMs so that a better reason can come first, else ends with "closed its stdout"', async () => {
    const server = new PassThrough();
    const rpc = new CodexRpc(server, new PassThrough(), {}, 300);
    const pending = rpc.request('model/list', {}).catch((x: unknown) => x);
    const at = Date.now();
    server.end();
    await tick(100);
    expect(rpc.closed).toBe(false); // inside the grace
    expect(await rpc.done).toBe('app-server closed its stdout');
    expect(Date.now() - at).toBeGreaterThanOrEqual(290);
    expect(await pending).toBeInstanceOf(RpcClosedError);

    const s2 = new PassThrough();
    const r2 = new CodexRpc(s2, new PassThrough(), {}, 10_000);
    s2.end();
    await tick(50);
    r2.close('app-server exited (code 7)'); // e.g. overChild's exit reason, inside the grace
    expect(await r2.done).toBe('app-server exited (code 7)');
  });
});
