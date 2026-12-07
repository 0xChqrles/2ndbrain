// Step runner (issues #9, #50; docs/m0-runtime.md "Step runner"): engines, validation and retry, cassettes, the
// Writer's draft check. The `claude-cli` engine runs a fake `claude` (test/fixtures/fake-claude.mjs) that records
// its argv, env, cwd and stdin; the `gemini` engine talks to a mock proxy.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { planACredentials } from '../src/core/lanes.js';
import { z } from 'zod';
import { killAll, liveCount } from '../src/core/children.js';
import { CosCaseOutput, type ContentSpec } from '../src/core/protocol.js';
import type { QReadCandidates, QReadEvent, ThreadMessage } from '../src/orch/ports.js';
import { createCassetteEngine, stepKey } from '../src/runner/cassette.js';
import { charterText, loadCharter } from '../src/runner/charters.js';
import { claudeArgs, createClaudeCliEngine, parseClaudeResult } from '../src/runner/claude-cli.js';
import { isStop, outputJsonSchema, StepError, type StepSpec } from '../src/runner/engine.js';
import { createFakeEngine } from '../src/runner/fake.js';
import { createGeminiEngine } from '../src/runner/gemini.js';
import { createRoutedEngine, overrideRoute, defaultRoutes } from '../src/runner/routes.js';
import { createStepPorts } from '../src/runner/ports.js';
import { qreaderStep } from '../src/runner/steps/qreader.js';
import { draftMessage, type DraftRequest } from '../src/runner/steps/writer.js';

const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const AUTH = { sessionToken: 'tok_' + 'a'.repeat(39) };
const tmp = mkdtempSync(join(tmpdir(), 'sbrain-runner-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** A small output schema for engine-level tests. */
const TextOut = z.object({ text: z.string().min(1).max(2000) });
const spec = (over: Partial<StepSpec<{ text: string }>> = {}): StepSpec<{ text: string }> =>
  ({ agent: 'writer', route: 'qreader', system: 'Be brief.', input: { x: 1 }, output: TextOut, ...over });

const CANDIDATES: QReadCandidates = {
  projects: [{ id: 'runtime', name: 'runtime', description: null }],
  people: [{ id: 'alex', name: 'Alex', role: 'PM' }, { id: 'sam', name: 'Sam', role: null }],
};
const EVENT: QReadEvent = {
  eventId: 'e1', sourceId: 'sim', occurredAt: '2026-12-01T09:02:00.000Z', conversation: { key: 'sim:runtime', type: 'channel', title: 'runtime' },
  author: { personId: 'alex', name: 'Alex', status: 'active' }, direction: 'in', text: 'Could we support it by Friday?', mentionsOwner: false,
  badges: [], forwarded: null, attachments: [], thread: [],
};
const READING = {
  v: 1, kind: 'request', topic: 'technical', project: 'runtime', project_confidence: 0.9, people: ['alex'],
  asks: [{ text: 'support it', quote: 'Could we support it by Friday?', explicitness: 'explicit', addressee_hint: 'owner', due_text: 'by Friday' }],
  commitments: [], claimed_urgency: 'none', gist: 'Alex asks for the strategy by Friday',
};

describe('schemas and prompts', () => {
  it('sends a JSON Schema without $schema, with the Q-reader ids constrained to the candidates', () => {
    const s = qreaderStep(EVENT, CANDIDATES, 'sys');
    const js = outputJsonSchema(s.output) as { $schema?: unknown; properties: Record<string, unknown> };
    expect(js.$schema).toBeUndefined();
    expect(JSON.stringify(js.properties['project'])).toContain('"enum":["runtime"]');
    expect(JSON.stringify(js.properties['people'])).toContain('"enum":["alex","sam"]');
    expect(s.output.safeParse(READING).success).toBe(true);
    expect(s.output.safeParse({ ...READING, project: 'other' }).success).toBe(false);
    expect(s.output.safeParse({ ...READING, people: ['bob'] }).success).toBe(false);
    // No candidates: null and an empty list, never a `not: {}` schema the model cannot satisfy.
    const empty = qreaderStep(EVENT, { projects: [], people: [] }, 'sys');
    expect(JSON.stringify(outputJsonSchema(empty.output))).not.toContain('"not"');
    expect(empty.output.safeParse({ ...READING, project: null, people: [] }).success).toBe(true);
    expect(s.input).toEqual({ event: EVENT, candidates: CANDIDATES });
  });

  it('loads the charters without frontmatter, comments or TODOs', () => {
    for (const a of ['qreader', 'cos', 'writer'] as const) {
      const t = loadCharter(a);
      expect(t).not.toMatch(/^---|<!--|TODO/m);
      expect(t.length).toBeGreaterThan(500);
    }
    expect(charterText('---\nid: x\n---\n\n# T\n\n<!-- c -->\n\nbody\n')).toBe('# T\n\nbody');
    expect(() => loadCharter('qreader', tmp)).toThrow();
  });
});

describe('fake engine: validation and the single retry', () => {
  it('retries once with a note naming the failed field, then fails closed', async () => {
    const e = createFakeEngine({ qreader: (_i, { attempt }) => (attempt === 0 ? { text: '' } : { text: 'ok' }) });
    expect((await e.run(spec(), AUTH)).output).toEqual({ text: 'ok' });
    expect(e.calls.map((c) => c.attempt)).toEqual([0, 1]);
    expect(e.calls[1]?.retryNote).toMatch(/^text: /);

    const bad = createFakeEngine({ qreader: () => ({ nope: true }) });
    await expect(bad.run(spec(), AUTH)).rejects.toMatchObject({ code: 'invalid_output' });
    expect(bad.calls).toHaveLength(2);
  });

  it('routes each step to its provider engine', async () => {
    const a = createFakeEngine({ qreader: () => ({ text: 'from anthropic' }) });
    const g = createFakeEngine({ writer: () => ({ text: 'from google' }) });
    const r = createRoutedEngine({ anthropic: a, google: g });
    expect((await r.run(spec({ route: 'qreader' }), AUTH)).output.text).toBe('from anthropic');
    expect((await r.run(spec({ route: 'writer' }), AUTH)).output.text).toBe('from google');
    await expect(r.run(spec({ route: 'nope' }), AUTH)).rejects.toMatchObject({ code: 'engine' });
  });

  it('routes a step to the provider of the pick\'s ladder step (the Writer\'s Opus step, D-293)', async () => {
    const a = createFakeEngine({ writer: () => ({ text: 'from anthropic' }) });
    const g = createFakeEngine({ writer: () => ({ text: 'from google' }) });
    const r = createRoutedEngine({ anthropic: a, google: g });
    expect((await r.run(spec({ route: 'writer' }), { ...AUTH, lane: 'claude-a',
      target: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' } })).output.text).toBe('from anthropic');
  });
});

describe('claude-cli engine', () => {
  const record = join(tmp, 'claude-record.jsonl');
  const run = (mode: string, extra: Record<string, string> = {}, idleMs = 10_000) => {
    const state = join(tmp, `state-${Math.random().toString(36).slice(2)}`);
    const engine = createClaudeCliEngine({
      proxyUrl: 'http://127.0.0.1:9', credentials: planACredentials('sk-ant-oat01-test'), command: [process.execPath, FAKE_CLAUDE],
      idleMs, extraEnv: { FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_STATE: state, FAKE_CLAUDE_RECORD: record, ...extra },
    });
    return engine.run(spec(), AUTH);
  };
  const lastRecord = (): { argv: string[]; env: Record<string, string>; cwd: string; cwdEntries: string[]; stdinBytes: number; stdin: string } => {
    const lines = readFileSync(record, 'utf8').trim().split('\n');
    return JSON.parse(lines[lines.length - 1] ?? '{}');
  };

  it('runs tool-less with the D-99 env, an empty cwd, the prompt on stdin and no API key', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-api-must-not-leak';
    try {
      const r = await run('ok');
      expect(r.output).toEqual({ text: 'hello' });
      expect(r.usage).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-5-5', attempts: 1, inputTokens: 2, outputTokens: 123,
        cacheWriteTokens: 1156, cacheReadTokens: 10, thinkingTokens: 70 });
    } finally {
      delete process.env['ANTHROPIC_API_KEY'];
    }
    const rec = lastRecord();
    expect(rec.argv.slice(1)).toEqual(['--tools', '', '--json-schema', JSON.stringify(outputJsonSchema(TextOut)), '--output-format', 'json',
      '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--model', 'claude-opus-5-5', '--effort', 'medium',
      '--system-prompt', 'Be brief.']);
    expect(rec.argv[0]).toBe('-p');
    expect(rec.argv[1]).toBe('--tools'); // the prompt is not an argument: it is on stdin (D-317)
    expect(rec.stdin).toContain('"x": 1');
    expect(rec.env['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:9');
    expect(rec.env['ANTHROPIC_CUSTOM_HEADERS']).toBe(`x-sbrain-session: ${AUTH.sessionToken}`);
    expect(rec.env['CLAUDE_CODE_OAUTH_TOKEN']).toBe('sk-ant-oat01-test');
    expect(rec.env).toMatchObject({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' });
    expect(rec.env['ANTHROPIC_API_KEY']).toBeUndefined();
    const sbrainVars = Object.keys(rec.env).filter((k) => k.startsWith('SBRAIN_') || k.startsWith('PG'));
    expect(sbrainVars).toEqual([]);
    expect(rec.cwdEntries).toEqual([]);
    expect(rec.cwd).not.toBe(process.cwd());
    expect(rec.env['HOME']).not.toBe(process.env['HOME']);
    expect(existsSync(rec.cwd)).toBe(false); // the temp dir is removed afterwards
    expect(liveCount()).toBe(0);
  });

  it('passes the route table it is given: an eval override runs the candidate model at its effort (D-285)', async () => {
    const engine = createClaudeCliEngine({
      proxyUrl: 'http://127.0.0.1:9', command: [process.execPath, FAKE_CLAUDE], routes: overrideRoute(defaultRoutes(), 'qreader=claude-sonnet-5-5@high'),
      extraEnv: { FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_RECORD: record },
    });
    await engine.run(spec(), AUTH);
    const argv = lastRecord().argv;
    expect(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 4)).toEqual(['--model', 'claude-sonnet-5-5', '--effort', 'high']);
    expect(claudeArgs('m', 's', {})).not.toContain('--effort'); // a route without an effort (tests only) passes none
  });

  it('runs the pick\'s lane and ladder step (D-293): its credential and its model, never another vendor\'s lane', async () => {
    const engine = createClaudeCliEngine({
      proxyUrl: 'http://127.0.0.1:9', command: [process.execPath, FAKE_CLAUDE],
      credentials: { ...planACredentials('sk-ant-oat01-aaaa'), 'claude-b': { kind: 'oauth', token: 'sk-ant-oat01-bbbb' } },
      extraEnv: { FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_RECORD: record },
    });
    await engine.run(spec({ route: 'writer' }), { ...AUTH, lane: 'claude-b', target: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'high' } });
    const rec = lastRecord();
    expect(rec.env['CLAUDE_CODE_OAUTH_TOKEN']).toBe('sk-ant-oat01-bbbb');
    expect(rec.argv.slice(rec.argv.indexOf('--model'), rec.argv.indexOf('--model') + 4)).toEqual(['--model', 'claude-opus-5-5', '--effort', 'high']);
    await expect(engine.run(spec(), { ...AUTH, lane: 'gemini-api' })).rejects.toMatchObject({ code: 'engine' });
    await expect(engine.run(spec({ route: 'writer' }), AUTH)).rejects.toMatchObject({ code: 'engine' }); // a Google route without a pick
  });

  it('retries once on an invalid answer, with the validation note in the prompt', async () => {
    const r = await run('invalid-then-ok');
    expect(r.output.text).toBe('hello');
    expect(r.usage?.attempts).toBe(2);
    expect(lastRecord().stdin).toMatch(/previous answer was rejected: text: /);
    await expect(run('invalid')).rejects.toMatchObject({ code: 'invalid_output' });
  });

  it('maps a proxy refusal, garbage output and a timeout to step errors', async () => {
    await expect(run('error-402')).rejects.toMatchObject({ code: 'upstream', status: 402 });
    await expect(run('halted')).rejects.toMatchObject({ code: 'halted', status: 403 });
    await expect(run('garbage')).rejects.toMatchObject({ code: 'engine' });
    await expect(run('hang', {}, 300)).rejects.toMatchObject({ code: 'timeout' });
    expect(liveCount()).toBe(0);
  });

  it('registers the child so halt can kill it', async () => {
    const p = run('hang');
    for (let i = 0; i < 100 && liveCount() === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(liveCount()).toBe(1);
    expect(killAll()).toBe(1);
    await expect(p).rejects.toMatchObject({ code: 'killed' });
    expect(liveCount()).toBe(0);
  });

  it('runs a prompt larger than one argv entry (128 KiB): it goes on stdin, uncapped (D-317)', async () => {
    const e = createClaudeCliEngine({ proxyUrl: 'http://x', command: [process.execPath, FAKE_CLAUDE],
      extraEnv: { FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_RECORD: record } });
    await expect(e.run(spec({ input: { big: 'x'.repeat(300_000) } }), AUTH)).resolves.toMatchObject({ output: { text: 'hello' } });
    expect(lastRecord().stdinBytes).toBeGreaterThan(300_000);
  });

  it('parses the result shape observed live (2.1.332)', () => {
    const observed = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, num_turns: 2, stop_reason: 'tool_use',
      result: '{"kind":"request"}', structured_output: { kind: 'request' }, duration_ms: 1007, total_cost_usd: 0.0002929,
      usage: { input_tokens: 2, cache_creation_input_tokens: 1156, cache_read_input_tokens: 0, output_tokens: 123,
        output_tokens_details: { thinking_tokens: 70 }, cache_creation: { ephemeral_1h_input_tokens: 1156, ephemeral_5m_input_tokens: 0 } },
      modelUsage: { 'claude-haiku-5-5': { inputTokens: 2 } } };
    const a = parseClaudeResult({ stdout: JSON.stringify(observed), stderr: '', code: 0, signal: null, timedOut: false }, 'm');
    expect(a).toMatchObject({ ok: true, value: { kind: 'request' }, usage: { model: 'claude-haiku-5-5', durationMs: 1007 } });
    expect(claudeArgs('m', 's', {})).not.toContain('--tools=');
  });

  it('a refused lane is `shed` (D-293): the proxy\'s refused-window answer, a 429, a usage limit; any other 402 is not (no spend cap, D-316)', () => {
    const out = (o: Record<string, unknown>) => ({ stdout: JSON.stringify({ type: 'result', is_error: true, subtype: 'success', ...o }),
      stderr: '', code: 1, signal: null, timedOut: false });
    const shedText = 'API Error: 402 {"type":"error","error":{"type":"sbrain_plan_shed","message":"sbrain: 5h at 96%"}}';
    expect(() => parseClaudeResult(out({ api_error_status: 402, result: shedText }), 'm')).toThrow(expect.objectContaining({ code: 'shed', status: 402 }));
    expect(() => parseClaudeResult(out({ api_error_status: 402, result: 'API Error: 402 {"error":{"type":"sbrain_spend_cap"}}' }), 'm'))
      .toThrow(expect.objectContaining({ code: 'upstream' })); // the proxy no longer sends it
    expect(() => parseClaudeResult(out({ api_error_status: 429, result: 'API Error: 429 rate_limit_error' }), 'm')).toThrow(expect.objectContaining({ code: 'shed' }));
    expect(() => parseClaudeResult(out({ api_error_status: null, result: 'Claude AI usage limit reached|1765000000' }), 'm'))
      .toThrow(expect.objectContaining({ code: 'shed' }));
    expect(() => parseClaudeResult(out({ api_error_status: 402, result: 'API Error: 402 {"error":{"type":"billing_error"}}' }), 'm'))
      .toThrow(expect.objectContaining({ code: 'upstream', status: 402 }));
    expect(() => parseClaudeResult(out({ api_error_status: 403, result: 'sbrain: halted' }), 'm')).toThrow(expect.objectContaining({ code: 'halted' }));
    expect(isStop(new StepError('shed', 'x'))).toBe(false);
    expect(new StepError('exhausted', 'x', null, new Date(5)).until?.getTime()).toBe(5);
  });
});

describe('gemini engine', () => {
  let server: Server;
  let base = '';
  const seen: { url: string; headers: Record<string, unknown>; body: Record<string, unknown> }[] = [];
  let answers: { status: number; body: unknown }[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', headers: { ...req.headers }, body: JSON.parse(Buffer.concat(chunks).toString()) });
        const a = answers.shift() ?? { status: 500, body: {} };
        if (a.status === 0) return; // a hang: never answer, so the engine's timeout fires
        res.writeHead(a.status, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  const HANG = { status: 0, body: null };

  const answer = (text: string, finishReason = 'STOP') => ({ status: 200, body: {
    candidates: [{ content: { role: 'model', parts: [{ text: 'thinking…', thought: true }, { text }] }, finishReason }],
    usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 40, thoughtsTokenCount: 25, totalTokenCount: 365 }, modelVersion: 'gemini-3.5-flash' } });

  it('posts generateContent to the proxy with the session header and a JSON schema, never a key', async () => {
    seen.length = 0;
    answers = [answer('{"text":"Yes, by Friday."}')];
    const r = await createGeminiEngine({ proxyUrl: `${base}/` }).run(spec({ route: 'writer' }), AUTH);
    expect(r.output.text).toBe('Yes, by Friday.');
    expect(r.usage).toMatchObject({ provider: 'google', model: 'gemini-3.5-flash', inputTokens: 300, outputTokens: 40, thinkingTokens: 25, attempts: 1 });
    expect(seen[0]?.url).toBe('/google/v1beta/models/gemini-4-hydrogen:generateContent'); // the route's primary (D-311)
    expect(seen[0]?.headers['x-sbrain-session']).toBe(AUTH.sessionToken);
    expect(seen[0]?.headers['x-goog-api-key']).toBeUndefined();
    expect(seen[0]?.body).toMatchObject({ systemInstruction: { parts: [{ text: 'Be brief.' }] },
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: outputJsonSchema(TextOut) } });
  });

  it('retries a truncated or non-JSON answer once; relays refusals as upstream errors', async () => {
    answers = [answer('{"text":"cut', 'MAX_TOKENS'), answer('{"text":"ok"}')];
    const r = await createGeminiEngine({ proxyUrl: base }).run(spec({ route: 'writer' }), AUTH);
    expect(r.usage?.attempts).toBe(2);
    answers = [{ status: 402, body: { type: 'error', error: { type: 'billing_error' } } }];
    await expect(createGeminiEngine({ proxyUrl: base }).run(spec({ route: 'writer' }), AUTH))
      .rejects.toMatchObject({ code: 'upstream', status: 402, message: expect.stringContaining('billing_error') });
    await expect(createGeminiEngine({ proxyUrl: base }).run(spec({ route: 'qreader' }), AUTH)).rejects.toMatchObject({ code: 'engine' });
  });

  it('runs the pick\'s model (auth.target) and calls the proxy\'s refusal `shed` (D-293)', async () => {
    seen.length = 0;
    answers = [answer('{"text":"ok"}')];
    await createGeminiEngine({ proxyUrl: base }).run(spec({ route: 'writer' }), { ...AUTH, lane: 'gemini-api',
      target: { provider: 'google', model: 'gemini-4-carbon', thinking: 'low' } });
    expect(seen[0]?.url).toBe('/google/v1beta/models/gemini-4-carbon:generateContent');
    answers = [{ status: 402, body: { type: 'error', error: { type: 'sbrain_plan_shed', message: 'sbrain: refused' } } }];
    await expect(createGeminiEngine({ proxyUrl: base }).run(spec({ route: 'writer' }), AUTH)).rejects.toMatchObject({ code: 'shed', status: 402 });
  });

  it('retries a transient Google error once, and tells the proxy halt apart from Google being overloaded', async () => {
    const e = createGeminiEngine({ proxyUrl: base, transientRetryMs: 0 });
    seen.length = 0;
    answers = [{ status: 503, body: { error: { code: 503, status: 'UNAVAILABLE' } } }, answer('{"text":"ok"}')];
    expect((await e.run(spec({ route: 'writer' }), AUTH)).output.text).toBe('ok');
    // The Writer's route has no retry model (D-311): the same model again, after the pause.
    expect(seen.map((s) => s.url)).toEqual(['/google/v1beta/models/gemini-4-hydrogen:generateContent',
      '/google/v1beta/models/gemini-4-hydrogen:generateContent']);
    // A route with a retry model retries on it (no pause).
    const withRetry = createGeminiEngine({ proxyUrl: base, transientRetryMs: 60_000,
      routes: { writer: { provider: 'google', model: 'gemini-x', retry: 'gemini-y' } } });
    seen.length = 0;
    answers = [{ status: 503, body: { error: { code: 503, status: 'UNAVAILABLE' } } }, answer('{"text":"ok"}')];
    expect((await withRetry.run(spec({ route: 'writer' }), AUTH)).output.text).toBe('ok');
    expect(seen.map((s) => s.url)).toEqual(['/google/v1beta/models/gemini-x:generateContent', '/google/v1beta/models/gemini-y:generateContent']);
    const noFallback = createGeminiEngine({ proxyUrl: base, transientRetryMs: 0, routes: { writer: { provider: 'google', model: 'gemini-x' } } });
    seen.length = 0;
    answers = [{ status: 500, body: { error: { status: 'INTERNAL' } } }, answer('{"text":"ok"}')];
    expect((await noFallback.run(spec({ route: 'writer' }), AUTH)).output.text).toBe('ok');
    expect(seen.map((s) => s.url)).toEqual(['/google/v1beta/models/gemini-x:generateContent', '/google/v1beta/models/gemini-x:generateContent']);
    // A 429 twice (Google's rate or quota) is the lane refusing: `shed`, so a picked Writer falls over to Opus (D-293 (3)).
    answers = [{ status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED' } } }, { status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED' } } }];
    await expect(e.run(spec({ route: 'writer' }), AUTH)).rejects.toMatchObject({ code: 'shed', status: 429,
      message: expect.stringContaining('RESOURCE_EXHAUSTED') });
    // A 429 then another failure keeps that failure's code.
    answers = [{ status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED' } } }, { status: 500, body: { error: { status: 'INTERNAL' } } }];
    await expect(e.run(spec({ route: 'writer' }), AUTH)).rejects.toMatchObject({ code: 'upstream', status: 500 });
    answers = [{ status: 403, body: { type: 'error', error: { type: 'permission_error', message: 'sbrain: halted' } } }];
    seen.length = 0;
    await expect(e.run(spec({ route: 'writer' }), AUTH)).rejects.toMatchObject({ code: 'halted' });
    expect(seen).toHaveLength(1); // a halt is not retried
    expect(isStop(new StepError('halted', 'x'))).toBe(true);
    expect(isStop(new StepError('upstream', 'x', 503))).toBe(false);
  });
  it('times out once with no retry model (the Writer, D-311), and retries a timeout on the retry model when there is one', async () => {
    // The Writer's route: a timeout is not retried (no 2 s pause, no second 45 s wait); runStep falls over to Opus.
    const e = createGeminiEngine({ proxyUrl: base, idleMs: 50, transientRetryMs: 60_000 });
    seen.length = 0;
    answers = [HANG, answer('{"text":"never asked"}')];
    await expect(e.run(spec({ route: 'writer' }), AUTH)).rejects.toMatchObject({ code: 'timeout', message: 'gemini: timed out' });
    expect(seen.map((s) => s.url)).toEqual(['/google/v1beta/models/gemini-4-hydrogen:generateContent']);
    // A route with a retry model: the timeout is retried on it, with no pause, and its answer is returned.
    const withRetry = createGeminiEngine({ proxyUrl: base, idleMs: 50, transientRetryMs: 60_000,
      routes: { writer: { provider: 'google', model: 'gemini-x', retry: 'gemini-y' } } });
    seen.length = 0;
    answers = [HANG, answer('{"text":"from the retry"}')];
    expect((await withRetry.run(spec({ route: 'writer' }), AUTH)).output.text).toBe('from the retry');
    expect(seen.map((s) => s.url)).toEqual(['/google/v1beta/models/gemini-x:generateContent', '/google/v1beta/models/gemini-y:generateContent']);
    // Both timing out is a timeout, after exactly two requests.
    seen.length = 0;
    answers = [HANG, HANG];
    await expect(withRetry.run(spec({ route: 'writer' }), AUTH)).rejects.toMatchObject({ code: 'timeout' });
    expect(seen).toHaveLength(2);
    answers = [];
  });
});

describe('cassette engine', () => {
  const dir = join(tmp, 'cassettes');

  it('keys on route, system, input and schema, and is stable', () => {
    const k = stepKey(spec() as StepSpec<unknown>);
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(stepKey(spec({ input: { x: 1 } }) as StepSpec<unknown>)).toBe(k);
    expect(stepKey(spec({ input: { x: 2 } }) as StepSpec<unknown>)).not.toBe(k);
    expect(stepKey(spec({ system: 'Be long.' }) as StepSpec<unknown>)).not.toBe(k);
    expect(stepKey(spec({ route: 'cos' }) as StepSpec<unknown>)).not.toBe(k);
    expect(stepKey({ ...spec(), output: z.object({ text: z.string().max(5) }) } as StepSpec<unknown>)).not.toBe(k);
    expect(stepKey(spec({ input: { b: 1, a: undefined, d: new Date(0) } }) as StepSpec<unknown>))
      .toBe(stepKey(spec({ input: { d: '1970-01-01T00:00:00.000Z', b: 1 } }) as StepSpec<unknown>));
  });

  it('records through the inner engine, replays the recording, and fails closed on a miss', async () => {
    const inner = createFakeEngine({ qreader: () => ({ text: 'recorded' }) });
    const rec = createCassetteEngine({ dir, mode: 'record', inner, now: () => new Date(0) });
    expect((await rec.run(spec(), AUTH)).output.text).toBe('recorded');
    expect(readdirSync(dir)).toEqual([`writer-${stepKey(spec() as StepSpec<unknown>)}.json`]);

    const replay = createCassetteEngine({ dir, mode: 'replay' });
    expect((await replay.run(spec(), AUTH)).output.text).toBe('recorded');
    await expect(replay.run(spec({ input: { x: 3 } }), AUTH)).rejects.toMatchObject({ code: 'cassette_miss' });
    await expect(replay.run({ ...spec(), output: z.object({ text: z.literal('other') }) }, AUTH)).rejects.toBeInstanceOf(StepError);

    const update = createCassetteEngine({ dir, mode: 'update', inner });
    expect((await update.run(spec(), AUTH)).output.text).toBe('recorded');
    expect(inner.calls).toHaveLength(1); // hit: replayed, the inner engine is not called
    await update.run(spec({ input: { x: 4 } }), AUTH);
    expect(inner.calls).toHaveLength(2); // miss: recorded
    expect(readdirSync(dir)).toHaveLength(2);

    const file = join(dir, `writer-${stepKey(spec() as StepSpec<unknown>)}.json`);
    writeFileSync(file, readFileSync(file, 'utf8').replace('"recorded"', '""'));
    await expect(replay.run(spec(), AUTH)).rejects.toMatchObject({ code: 'invalid_output' });
  });

  it('stableIds: a recording made with one set of UUIDs replays with another, ids mapped back (D-152)', async () => {
    const sdir = join(tmp, 'cassettes-stable');
    const ids = (a: string, b: string) => ({ project: a, people: [b, a], note: `about ${b}` });
    const out = z.object({ project: z.string(), who: z.array(z.string()) });
    const stable = (input: unknown) => ({ ...spec({ input }), output: out });
    const A1 = '11111111-1111-4111-8111-111111111111';
    const B1 = '22222222-2222-4222-8222-222222222222';
    const A2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const B2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const inner = createFakeEngine({ qreader: (input) => {
      const i = input as { project: string; people: string[] };
      return { project: i.project, who: [...i.people, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'] };
    } });
    const rec = createCassetteEngine({ dir: sdir, mode: 'record', inner, stableIds: true });
    await rec.run(stable(ids(A1, B1)), AUTH);
    const [file] = readdirSync(sdir);
    const saved = readFileSync(join(sdir, file ?? ''), 'utf8');
    expect(saved).not.toContain(A1);
    expect(saved).toContain('"uuid:1"');

    const replay = createCassetteEngine({ dir: sdir, mode: 'replay', stableIds: true });
    const r = await replay.run(stable(ids(A2, B2)), AUTH);
    expect(r.output).toEqual({ project: A2, who: [B2, A2, 'uuid:3'] }); // an id the input never had stays a placeholder
    await expect(replay.run(stable(ids(B2, A2)), AUTH)).resolves.toBeDefined(); // same shape, same order of first use
    await expect(replay.run(stable({ project: A2, people: [A2], note: 'x' }), AUTH)).rejects.toMatchObject({ code: 'cassette_miss' });
    // Without stableIds the same input keys differently (ids are part of the key).
    await expect(createCassetteEngine({ dir: sdir, mode: 'replay' }).run(stable(ids(A1, B1)), AUTH)).rejects.toMatchObject({ code: 'cassette_miss' });
  });
});


const THREAD: ThreadMessage[] = [{ eventId: 'e1', author: 'Alex', direction: 'in', occurredAt: '2026-12-01T09:02:00.000Z',
  text: 'Could we support the new scheduling strategy by Friday? Need it for the demo.' }];
const SPEC: ContentSpec = {
  v: 1, recipient: 'alex', lang: 'en', register: 'pro',
  facts: ['feasible', 'about one day of work', 'no perf benchmark yet'],
  commitments: [{ what: 'support the new scheduling strategy', due_text: 'by Friday', use_ask_deadline: true }],
  plain_draft: 'Yes, we can support the new scheduling strategy by Friday. It is about a day of work.',
};
const W = (text: string) => ({ v: 1, text });

describe('draftMessage: Writer, draft check, one retry, CoS fallback (§15.1 step 7)', () => {
  const req: DraftRequest = { spec: SPEC, thread: THREAD, system: 'w' };

  it('keeps a clean Writer draft, and gives the Writer the spec, the style and the thread', async () => {
    const e = createFakeEngine({ writer: () => W("Yes, I'll have the new scheduling strategy ready for the demo by Friday.") });
    const r = await draftMessage(e, { ...req, recipient: { name: 'Alex' }, style: { hints: ['No sign-off.'], exemplars: [] } }, AUTH);
    expect(r).toMatchObject({ source: 'writer', ok: true, flags: [], writerFlags: [] });
    expect(e.calls).toHaveLength(1);
    expect(e.calls[0]?.input).toEqual({ spec: SPEC, recipient: { name: 'Alex' }, style: { hints: ['No sign-off.'], exemplars: [] },
      thread: THREAD, feedback: null });
  });

  it('scripted variant: the Writer adds "I\'ll also update the docs" twice → CoS plain draft', async () => {
    const e = createFakeEngine({ writer: () => W("Yes, I'll support the new scheduling strategy by Friday, and I'll also update the docs.") });
    const r = await draftMessage(e, req, AUTH);
    expect(r).toMatchObject({ source: 'cos_fallback', ok: true, text: SPEC.plain_draft });
    expect(r.writerFlags).toHaveLength(2);
    expect(r.writerFlags[0]?.[0]?.unmapped).toEqual(['update', 'doc']);
    expect((e.calls[1]?.input as { feedback: string }).feedback).toMatch(/update the docs/);
  });

  it('sends a wrong weekday back (observed live: "Thu 4 Dec" for a Friday deadline)', async () => {
    const e = createFakeEngine({ writer: (input) => W((input as { feedback: string | null }).feedback
      ? "I'll support the new scheduling strategy by Friday."
      : "I'll support the new scheduling strategy by Thu 4 Dec.") });
    const r = await draftMessage(e, req, AUTH);
    expect(r).toMatchObject({ source: 'writer', ok: true });
    expect((e.calls[1]?.input as { feedback: string }).feedback).toMatch(/day that is not in the spec or the thread \("thu"\)/);
  });

  it('falls back on a Writer failure, reports a fallback that fails too, and propagates a halt', async () => {
    const broken = createFakeEngine({ writer: () => ({ wrong: 1 }) });
    const r = await draftMessage(broken, req, AUTH);
    expect(r).toMatchObject({ source: 'cos_fallback', ok: true });
    expect(r.writerError).toMatch(/^invalid_output/);

    const bad = await draftMessage(broken, { ...req, spec: { ...SPEC, plain_draft: 'Yes, and I will also rewrite the scheduler in Rust by Monday.' } }, AUTH);
    expect(bad).toMatchObject({ source: 'cos_fallback', ok: false });
    expect(bad.flags[0]?.unmapped).toEqual(expect.arrayContaining(['rewrite', 'rust']));
    expect(bad.flags.some((f) => f.scope === 'monday')).toBe(true);

    const overloaded = { name: 'o', run: () => Promise.reject(new StepError('upstream', 'gemini: HTTP 503 UNAVAILABLE', 503)) };
    expect(await draftMessage(overloaded, req, AUTH)).toMatchObject({ source: 'cos_fallback', ok: true, writerError: expect.stringMatching(/UNAVAILABLE/) });
    const halted = { name: 'h', run: () => Promise.reject(new StepError('halted', 'gemini: halted', 403)) };
    await expect(draftMessage(halted, req, AUTH)).rejects.toMatchObject({ code: 'halted' });
    const miss = { name: 'm', run: () => Promise.reject(new StepError('cassette_miss', 'no cassette')) };
    await expect(draftMessage(miss, req, AUTH)).rejects.toMatchObject({ code: 'cassette_miss' });
  });
});

describe('orch ports on the step engines (src/runner/ports.ts)', () => {
  const ORCH_AUTH = { sessionId: 's1', sessionToken: AUTH.sessionToken };
  const COS = {
    v: 1, decision: 'propose', what: 'Alex asks for the new strategy by Friday', why: 'Lead: feasible, ~1d', recommend: 'Approve the reply',
    content_spec: SPEC, issue: null,
  };

  it('passes the pick\'s lane and model to the engine and reports each call\'s usage to the run (D-293)', async () => {
    const seen: unknown[] = [];
    const usage: unknown[] = [];
    const e = { name: 'spy', async run<O>(sp: StepSpec<O>, au: unknown) {
      seen.push(au);
      return { output: sp.output.parse(READING), usage: { provider: 'anthropic' as const, model: 'claude-opus-5-5', attempts: 1, inputTokens: 10,
        outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, thinkingTokens: 0, durationMs: 1 } };
    } };
    await createStepPorts(e).qreader.classify(EVENT, CANDIDATES, { ...ORCH_AUTH, lane: 'claude-b',
      target: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' }, onUsage: (u) => usage.push(u) });
    expect(seen).toEqual([{ sessionToken: AUTH.sessionToken, lane: 'claude-b', target: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' } }]);
    expect(usage).toMatchObject([{ model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 5 }]);
  });

  it('QReader and CosStep run their step with the session token and return the validated output', async () => {
    const e = createFakeEngine({ qreader: () => READING, cos: () => COS });
    const ports = createStepPorts(e);
    expect(await ports.qreader.classify(EVENT, CANDIDATES, ORCH_AUTH)).toEqual(READING);
    expect(e.calls[0]?.input).toEqual({ event: EVENT, candidates: CANDIDATES });
    const input = {
      caseId: 'c1', revision: 0, domain: 'synthetic', project: null, sender: { personId: 'alex', name: 'Alex', status: 'active', stakeholder: true },
      ask: { text: 'support it', quote: 'Could we support it by Friday?', dueText: 'by Friday' }, deadline: '2026-12-04T17:00:00.000Z',
      now: 'Tue 2026-12-01 10:02 Europe/Paris', deadlineUnparsed: null, respondBy: null, thread: THREAD, consult: { status: 'timed_out' as const }, recheck: null, githubRepo: null,
    };
    expect(CosCaseOutput.parse(await ports.cos.caseStep(input, ORCH_AUTH))).toEqual(COS);
    expect(e.calls[1]?.input).toEqual(input);
    const badProject = createStepPorts(createFakeEngine({ qreader: () => ({ ...READING, project: 'elsewhere' }) }));
    await expect(badProject.qreader.classify(EVENT, CANDIDATES, ORCH_AUTH)).rejects.toMatchObject({ code: 'invalid_output' });
  });

  it('WriterStep returns {v, text}; a draft flagged twice throws draft_rejected once per case revision', async () => {
    const good = createStepPorts(createFakeEngine({ writer: () => W('Yes, we will support the new scheduling strategy by Friday.') }),
      { style: (s) => ({ hints: [`lang ${s.lang}`], exemplars: [] }) });
    expect(await good.writer.draft({ caseId: 'c1', revision: 0, spec: SPEC, thread: THREAD }, ORCH_AUTH))
      .toEqual(W('Yes, we will support the new scheduling strategy by Friday.'));

    const e = createFakeEngine({ writer: () => W("Sure, by Friday, and I'll also update the docs.") });
    const ports = createStepPorts(e);
    const input = { caseId: 'c2', revision: 1, spec: SPEC, thread: THREAD };
    await expect(ports.writer.draft(input, ORCH_AUTH)).rejects.toMatchObject({ code: 'draft_rejected' });
    expect(e.calls).toHaveLength(2); // the Writer and its one retry with feedback
    // orch's second try (WRITER_TRIES = 2) fails at once: no extra model calls before the CoS plain draft.
    await expect(ports.writer.draft(input, ORCH_AUTH)).rejects.toMatchObject({ code: 'draft_rejected' });
    expect(e.calls).toHaveLength(2);
    await expect(ports.writer.draft({ ...input, revision: 2 }, ORCH_AUTH)).rejects.toMatchObject({ code: 'draft_rejected' });
    expect(e.calls).toHaveLength(4); // a new revision gets its own tries
  });

  it('WriterStep lets engine errors through without remembering them (orch retries those)', async () => {
    let n = 0;
    const flaky = { name: 'f', run: async () => {
      if (n++ === 0) throw new StepError('upstream', 'gemini: HTTP 503 UNAVAILABLE', 503);
      return { output: W('Yes, we will support the new scheduling strategy by Friday.') };
    } } as unknown as Parameters<typeof createStepPorts>[0];
    const ports = createStepPorts(flaky);
    const input = { caseId: 'c3', revision: 0, spec: SPEC, thread: THREAD };
    await expect(ports.writer.draft(input, ORCH_AUTH)).rejects.toMatchObject({ code: 'upstream', status: 503 });
    expect((await ports.writer.draft(input, ORCH_AUTH)).text).toMatch(/by Friday/);
  });
});
