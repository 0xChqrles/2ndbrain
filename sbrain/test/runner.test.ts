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
import { z } from 'zod';
import { killAll, liveCount } from '../src/core/children.js';
import { ContentSpec, DraftOutput, QReadOutput } from '../src/core/protocol.js';
import { createCassetteEngine, stepKey } from '../src/runner/cassette.js';
import { charterText, loadCharter } from '../src/runner/charters.js';
import { claudeArgs, createClaudeCliEngine, parseClaudeResult } from '../src/runner/claude-cli.js';
import { isStop, outputJsonSchema, StepError, type StepSpec } from '../src/runner/engine.js';
import { createFakeEngine } from '../src/runner/fake.js';
import { createGeminiEngine } from '../src/runner/gemini.js';
import { createRoutedEngine } from '../src/runner/routes.js';
import { quoteCheck } from '../src/runner/steps/qreader.js';
import { dateLabels, draftMessage, type DraftRequest } from '../src/runner/steps/writer.js';

const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const AUTH = { sessionToken: 'tok_' + 'a'.repeat(39) };
const tmp = mkdtempSync(join(tmpdir(), 'sbrain-runner-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const spec = (over: Partial<StepSpec<{ text: string }>> = {}): StepSpec<{ text: string }> =>
  ({ agent: 'writer', route: 'qreader', system: 'Be brief.', input: { x: 1 }, output: DraftOutput, ...over });

describe('schemas and prompts', () => {
  it('sends a JSON Schema without $schema, with every field required', () => {
    const js = outputJsonSchema(QReadOutput);
    expect(js['$schema']).toBeUndefined();
    expect(js['required']).toEqual(['kind', 'topic', 'asks', 'commitments', 'decisions']);
    const cs = outputJsonSchema(ContentSpec) as { required: string[] };
    expect(cs.required).toContain('ask_lead');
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
});

describe('claude-cli engine', () => {
  const record = join(tmp, 'claude-record.jsonl');
  const run = (mode: string, extra: Record<string, string> = {}, timeoutMs = 10_000) => {
    const state = join(tmp, `state-${Math.random().toString(36).slice(2)}`);
    const engine = createClaudeCliEngine({
      proxyUrl: 'http://127.0.0.1:9', oauthToken: 'sk-ant-oat01-test', command: [process.execPath, FAKE_CLAUDE],
      timeoutMs, extraEnv: { FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_STATE: state, FAKE_CLAUDE_RECORD: record, ...extra },
    });
    return engine.run(spec(), AUTH);
  };
  const lastRecord = (): { argv: string[]; env: Record<string, string>; cwd: string; cwdEntries: string[]; stdinBytes: number } => {
    const lines = readFileSync(record, 'utf8').trim().split('\n');
    return JSON.parse(lines[lines.length - 1] ?? '{}');
  };

  it('runs tool-less with the D-99 env, an empty cwd, stdin closed and no API key', async () => {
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
    expect(rec.argv.slice(2)).toEqual(['--tools', '', '--json-schema', JSON.stringify(outputJsonSchema(DraftOutput)), '--output-format', 'json',
      '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--model', 'claude-haiku-5-5', '--system-prompt', 'Be brief.']);
    expect(rec.argv[0]).toBe('-p');
    expect(rec.argv[1]).toContain('"x": 1');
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
    expect(rec.stdinBytes).toBe(0);
    expect(existsSync(rec.cwd)).toBe(false); // the temp dir is removed afterwards
    expect(liveCount()).toBe(0);
  });

  it('retries once on an invalid answer, with the validation note in the prompt', async () => {
    const r = await run('invalid-then-ok');
    expect(r.output.text).toBe('hello');
    expect(r.usage?.attempts).toBe(2);
    expect(lastRecord().argv[1]).toMatch(/previous answer was rejected: text: /);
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

  it('refuses prompts that would not fit in one argv entry', async () => {
    const e = createClaudeCliEngine({ proxyUrl: 'http://x', command: [process.execPath, FAKE_CLAUDE], maxPromptBytes: 100 });
    await expect(e.run(spec({ input: { big: 'x'.repeat(200) } }), AUTH)).rejects.toMatchObject({ code: 'input_too_large' });
  });

  it('parses the result shape observed live (2.1.332)', () => {
    const observed = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, num_turns: 2, stop_reason: 'tool_use',
      result: '{"kind":"request"}', structured_output: { kind: 'request' }, duration_ms: 1007, total_cost_usd: 0.0002929,
      usage: { input_tokens: 2, cache_creation_input_tokens: 1156, cache_read_input_tokens: 0, output_tokens: 123,
        output_tokens_details: { thinking_tokens: 70 }, cache_creation: { ephemeral_1h_input_tokens: 1156, ephemeral_5m_input_tokens: 0 } },
      modelUsage: { 'claude-haiku-5-5': { inputTokens: 2 } } };
    const a = parseClaudeResult({ stdout: JSON.stringify(observed), stderr: '', code: 0, signal: null, timedOut: false }, 'm');
    expect(a).toMatchObject({ ok: true, value: { kind: 'request' }, usage: { model: 'claude-haiku-5-5', durationMs: 1007 } });
    expect(claudeArgs('m', 's', {}, 'p')).not.toContain('--tools=');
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
        res.writeHead(a.status, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => new Promise((r) => server.close(r)));

  const answer = (text: string, finishReason = 'STOP') => ({ status: 200, body: {
    candidates: [{ content: { role: 'model', parts: [{ text: 'thinking…', thought: true }, { text }] }, finishReason }],
    usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 40, thoughtsTokenCount: 25, totalTokenCount: 365 }, modelVersion: 'gemini-3.5-flash' } });

  it('posts generateContent to the proxy with the session header and a JSON schema, never a key', async () => {
    seen.length = 0;
    answers = [answer('{"text":"Yes, by Friday."}')];
    const r = await createGeminiEngine({ proxyUrl: `${base}/` }).run(spec({ route: 'writer' }), AUTH);
    expect(r.output.text).toBe('Yes, by Friday.');
    expect(r.usage).toMatchObject({ provider: 'google', model: 'gemini-3.5-flash', inputTokens: 300, outputTokens: 40, thinkingTokens: 25, attempts: 1 });
    expect(seen[0]?.url).toBe('/google/v1beta/models/gemini-3.5-flash:generateContent');
    expect(seen[0]?.headers['x-sbrain-session']).toBe(AUTH.sessionToken);
    expect(seen[0]?.headers['x-goog-api-key']).toBeUndefined();
    expect(seen[0]?.body).toMatchObject({ systemInstruction: { parts: [{ text: 'Be brief.' }] },
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: outputJsonSchema(DraftOutput) } });
  });

  it('retries a truncated or non-JSON answer once; relays refusals as upstream errors', async () => {
    answers = [answer('{"text":"cut', 'MAX_TOKENS'), answer('{"text":"ok"}')];
    const r = await createGeminiEngine({ proxyUrl: base }).run(spec({ route: 'writer' }), AUTH);
    expect(r.usage?.attempts).toBe(2);
    answers = [{ status: 402, body: { type: 'error', error: { type: 'sbrain_budget_exceeded' } } }];
    await expect(createGeminiEngine({ proxyUrl: base }).run(spec({ route: 'writer' }), AUTH))
      .rejects.toMatchObject({ code: 'upstream', status: 402, message: expect.stringContaining('sbrain_budget_exceeded') });
    await expect(createGeminiEngine({ proxyUrl: base }).run(spec({ route: 'qreader' }), AUTH)).rejects.toMatchObject({ code: 'engine' });
  });

  it('retries a transient Google error once, and tells the proxy halt apart from Google being overloaded', async () => {
    const e = createGeminiEngine({ proxyUrl: base, transientRetryMs: 0 });
    seen.length = 0;
    answers = [{ status: 503, body: { error: { code: 503, status: 'UNAVAILABLE' } } }, answer('{"text":"ok"}')];
    expect((await e.run(spec({ route: 'writer' }), AUTH)).output.text).toBe('ok');
    expect(seen.map((s) => s.url)).toEqual(['/google/v1beta/models/gemini-3.5-flash:generateContent',
      '/google/v1beta/models/gemini-3.5-flash-lite:generateContent']); // the route's fallback model
    const noFallback = createGeminiEngine({ proxyUrl: base, transientRetryMs: 0, routes: { writer: { provider: 'google', model: 'gemini-x' } } });
    seen.length = 0;
    answers = [{ status: 500, body: { error: { status: 'INTERNAL' } } }, answer('{"text":"ok"}')];
    expect((await noFallback.run(spec({ route: 'writer' }), AUTH)).output.text).toBe('ok');
    expect(seen.map((s) => s.url)).toEqual(['/google/v1beta/models/gemini-x:generateContent', '/google/v1beta/models/gemini-x:generateContent']);
    answers = [{ status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED' } } }, { status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED' } } }];
    await expect(e.run(spec({ route: 'writer' }), AUTH)).rejects.toMatchObject({ code: 'upstream', status: 429 });
    answers = [{ status: 403, body: { type: 'error', error: { type: 'permission_error', message: 'sbrain: halted' } } }];
    seen.length = 0;
    await expect(e.run(spec({ route: 'writer' }), AUTH)).rejects.toMatchObject({ code: 'halted' });
    expect(seen).toHaveLength(1); // a halt is not retried
    expect(isStop(new StepError('halted', 'x'))).toBe(true);
    expect(isStop(new StepError('upstream', 'x', 503))).toBe(false);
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
});

describe('qreader quote check', () => {
  it('drops items whose quote is not in the text, tolerating case, spacing and curly quotes', () => {
    const text = 'Could we support the new  scheduling strategy by Friday? Need it for the demo.';
    const reading: QReadOutput = {
      kind: 'request', topic: 'technical',
      asks: [
        { text: 'support strategy', quote: 'could we support the new scheduling strategy by Friday?', addressee_hint: 'owner', due_text: 'by Friday' },
        { text: 'invented', quote: 'please also update the docs', addressee_hint: 'owner', due_text: null },
      ],
      commitments: [], decisions: [{ text: 'x', quote: '“Need it for the demo.”' }],
    };
    const { reading: kept, dropped } = quoteCheck(reading, text);
    expect(dropped).toBe(1);
    expect(kept.asks.map((a) => a.text)).toEqual(['support strategy']);
    expect(kept.decisions).toHaveLength(1);
  });
});

describe('draftMessage: Writer, draft check, one retry, CoS fallback (§15.1 step 7)', () => {
  const contentSpec: ContentSpec = {
    recipient: 'alex', channel: 'runtime', thread_key: 'sim:runtime:1', lang: 'en', register: 'pro',
    facts: ['feasible', 'about one day of work', 'no perf benchmark yet'],
    commitments: [{ what: 'support the new scheduling strategy', due: '2026-12-04' }], ask_lead: null,
  };
  const req: DraftRequest = {
    spec: contentSpec, plainDraft: 'Yes, we can support the new scheduling strategy by Friday 4 Dec. It is about a day of work.',
    style: { lang: 'en', register: 'pro', hints: [], exemplars: [] }, system: 'w',
    threadExcerpt: [{ sender: 'alex', text: 'Could we support the new scheduling strategy by Friday? Need it for the demo.' }],
  };

  it('keeps a clean Writer draft', async () => {
    const e = createFakeEngine({ writer: () => ({ text: "Yes, I'll have the new scheduling strategy ready for the demo by Friday." }) });
    const r = await draftMessage(e, req, AUTH);
    expect(r).toMatchObject({ source: 'writer', ok: true, flags: [], writerFlags: [] });
    expect(e.calls).toHaveLength(1);
  });

  it('scripted variant: the Writer adds "I\'ll also update the docs" twice → CoS plain draft', async () => {
    const e = createFakeEngine({ writer: () => ({ text: "Yes, I'll support the new scheduling strategy by Friday, and I'll also update the docs." }) });
    const r = await draftMessage(e, req, AUTH);
    expect(r.source).toBe('cos_fallback');
    expect(r.ok).toBe(true);
    expect(r.text).toBe(req.plainDraft);
    expect(r.writerFlags).toHaveLength(2);
    expect(r.writerFlags[0]?.[0]?.unmapped).toEqual(['update', 'doc']);
    expect((e.calls[1]?.input as { feedback: string }).feedback).toMatch(/update the docs/);
  });

  it('spells the due dates out for the Writer and sends a wrong weekday back', async () => {
    expect(dateLabels(contentSpec)).toEqual({ '2026-12-04': 'Friday 4 December' });
    expect(dateLabels({ ...contentSpec, lang: 'fr' })).toEqual({ '2026-12-04': 'vendredi 4 décembre' });
    const e = createFakeEngine({ writer: (input) => ({ text: (input as { feedback: string | null }).feedback
      ? "I'll support the new scheduling strategy by Friday 4 Dec."
      : "I'll support the new scheduling strategy by Thu 4 Dec." }) });
    const r = await draftMessage(e, req, AUTH);
    expect(r).toMatchObject({ source: 'writer', ok: true });
    expect((e.calls[0]?.input as { dates: unknown }).dates).toEqual({ '2026-12-04': 'Friday 4 December' });
    expect((e.calls[1]?.input as { feedback: string }).feedback).toMatch(/wrong day \("thu"\)/);
  });

  it('accepts the retry when the Writer drops the extra promise', async () => {
    const e = createFakeEngine({ writer: (input) => ({ text: (input as { feedback: string | null }).feedback
      ? 'Yes, we will support the new scheduling strategy by Friday.'
      : "Sure, I'll support it by Friday and I'll write a migration guide." }) });
    const r = await draftMessage(e, req, AUTH);
    expect(r).toMatchObject({ source: 'writer', ok: true });
    expect(r.writerFlags).toHaveLength(1);
  });

  it('falls back on a Writer failure, reports a fallback that fails too, and propagates a halt', async () => {
    const broken = createFakeEngine({ writer: () => ({ wrong: 1 }) });
    const r = await draftMessage(broken, req, AUTH);
    expect(r).toMatchObject({ source: 'cos_fallback', ok: true });
    expect(r.writerError).toMatch(/^invalid_output/);

    const bad = await draftMessage(broken, { ...req, plainDraft: 'Yes, and I will also rewrite the scheduler in Rust by Monday.' }, AUTH);
    expect(bad).toMatchObject({ source: 'cos_fallback', ok: false });
    expect(bad.flags[0]?.unmapped).toEqual(expect.arrayContaining(['rewrite', 'rust']));

    const overloaded = { name: 'o', run: () => Promise.reject(new StepError('upstream', 'gemini: HTTP 503 UNAVAILABLE', 503)) };
    expect(await draftMessage(overloaded, req, AUTH)).toMatchObject({ source: 'cos_fallback', ok: true, writerError: expect.stringMatching(/UNAVAILABLE/) });
    const halted = { name: 'h', run: () => Promise.reject(new StepError('halted', 'gemini: halted', 503)) };
    await expect(draftMessage(halted, req, AUTH)).rejects.toMatchObject({ code: 'halted' });
    const miss = { name: 'm', run: () => Promise.reject(new StepError('cassette_miss', 'no cassette')) };
    await expect(draftMessage(miss, req, AUTH)).rejects.toMatchObject({ code: 'cassette_miss' });
  });
});
