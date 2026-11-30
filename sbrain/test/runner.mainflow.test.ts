// The M0 main flow's three steps on recorded traffic (ROADMAP.md §15.1 steps 3, 6, 7; D-74): Alex's message →
// qreader → cos.case (with the Lead's reply) → Writer + draft check. CI replays the cassettes in
// fixtures/synthetic/cassettes/steps/; a miss fails closed.
//
// Recording (live, a few Haiku/Sonnet calls and one or two Gemini calls), from the repo root in a Node 24 container
// with the Claude CLI available and Postgres reachable:
//   SBRAIN_RECORD_CASSETTES=1 SBRAIN_TEST_DATABASE_URL=… SBRAIN_CLAUDE_BIN=… CLAUDE_CODE_OAUTH_TOKEN=… \
//   GEMINI_API_KEY=… pnpm --filter sbrain exec vitest run test/runner.mainflow.test.ts
// It starts the real metering proxy on a fresh database, opens a gate session, records every step through the
// proxy and prints the per-step usage and the ledger rows (no content).

import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import { openSession } from '../src/gate/gateway.js';
import { createMeteringProxy } from '../src/llmproxy/proxy.js';
import { pgMeterStore } from '../src/llmproxy/store.js';
import { createCassetteEngine } from '../src/runner/cassette.js';
import type { StepAuth, StepEngine } from '../src/runner/engine.js';
import { liveEngine } from '../src/runner/main.js';
import { cosCaseStep, type CosCaseInput } from '../src/runner/steps/cos.js';
import { qreaderStep, quoteCheck, type QReadInput } from '../src/runner/steps/qreader.js';
import { draftMessage, type StyleHints } from '../src/runner/steps/writer.js';
import { freshDb, type FreshDb } from './support/db.js';

const FIXTURES = new URL('../../fixtures/synthetic/', import.meta.url);
const CASSETTES = fileURLToPath(new URL('cassettes/steps/', FIXTURES));
const INPUTS = JSON.parse(readFileSync(new URL('steps/main-flow.json', FIXTURES), 'utf8')) as { qreader: QReadInput; cos: CosCaseInput; style: StyleHints };
/** `1`: re-record every step. `update`: record only the steps with no cassette (e.g. after a charter edit). */
const RECORD_MODE = process.env['SBRAIN_RECORD_CASSETTES'];
const RECORD = RECORD_MODE === '1' || RECORD_MODE === 'update';

/** The chain orch runs (§15.1): each step's input is built from the previous step's output. */
async function mainFlow(engine: StepEngine, auth: StepAuth) {
  const q = await engine.run(qreaderStep(INPUTS.qreader), auth);
  const ask = q.output.asks[0];
  const cosInput: CosCaseInput = { ...INPUTS.cos, case: { ...INPUTS.cos.case, ask: ask?.text ?? '', due_text: ask?.due_text ?? null } };
  const cos = await engine.run(cosCaseStep(cosInput), auth);
  const draft = await draftMessage(engine, {
    spec: cos.output.content_spec, plainDraft: cos.output.plain_draft, style: INPUTS.style,
    threadExcerpt: [{ sender: INPUTS.qreader.event.sender, text: INPUTS.qreader.event.text }],
  }, auth);
  return { q, cos, draft };
}

describe('main flow steps (cassettes)', () => {
  let engine: StepEngine;
  let auth: StepAuth = { sessionToken: 'replay' };
  let db: FreshDb | null = null;
  let stop: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    if (!RECORD) {
      engine = createCassetteEngine({ dir: CASSETTES, mode: 'replay' });
      return;
    }
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
    const s = await openSession(db.sql, { registry: m0Registry(), timeZone: 'UTC' },
      { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 900, budgetTokens: 2_000_000, priority: 'event' });
    auth = { sessionToken: s.token };
    const key = process.env['GEMINI_API_KEY'];
    const proxy = createMeteringProxy({ store: pgMeterStore(db.sql), ...(key ? { google: { apiKey: key } } : {}) });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    stop = () => new Promise((r) => proxy.close(() => r()));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    engine = createCassetteEngine({ dir: CASSETTES, mode: RECORD_MODE === 'update' ? 'update' : 'record',
      inner: liveEngine({ ...process.env, SBRAIN_LLMPROXY_URL: proxyUrl }) });
  }, 30_000);

  afterAll(async () => {
    await stop?.();
    await db?.drop();
  });

  it('reads the ask, specs the answer from the Lead reply and drafts it within the spec', async () => {
    const { q, cos, draft } = await mainFlow(engine, auth);

    expect(q.output.kind).toBe('request');
    expect(q.output.topic).toBe('technical');
    expect(q.output.asks).toHaveLength(1);
    expect(q.output.asks[0]?.due_text).toMatch(/friday/i);
    expect(quoteCheck(q.output, INPUTS.qreader.event.text).dropped).toBe(0);

    const spec = cos.output.content_spec;
    expect(spec).toMatchObject({ recipient: 'alex', channel: 'runtime', thread_key: 'sim:runtime:alex-1', lang: 'en' });
    expect(spec.commitments).toHaveLength(1);
    expect(spec.commitments[0]?.due).toBe('2026-12-04');
    expect(cos.output.issue).not.toBeNull();

    expect(draft.ok).toBe(true);
    expect(draft.flags).toEqual([]);

    if (RECORD && db) {
      const ledger = await db.sql`SELECT provider, model, tokens, usage, incomplete, status FROM ledger ORDER BY id`;
      console.log(JSON.stringify({
        qreader: { output: q.output, usage: q.usage }, cos: { output: cos.output, usage: cos.usage },
        draft: { ...draft }, ledger,
      }, null, 2));
    }
  }, 600_000);
});
