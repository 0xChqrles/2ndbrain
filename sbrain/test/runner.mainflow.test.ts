// The M0 main flow's three steps on recorded traffic (ROADMAP.md §15.1 steps 3, 6, 7; D-74), called through the
// same ports orch uses (src/orch/ports.ts, implemented by src/runner/ports.ts): Alex's message → QReader.classify →
// CosStep.caseStep (with the Lead's reply) → WriterStep.draft. CI replays the cassettes in
// fixtures/synthetic/cassettes/steps/; a miss fails closed.
//
// Recording (live: one Haiku, one Sonnet and one or two Gemini calls), from the repo root in a Node 24 container
// with the Claude CLI available and Postgres reachable:
//   SBRAIN_RECORD_CASSETTES=1|update SBRAIN_TEST_DATABASE_URL=… SBRAIN_CLAUDE_BIN=… CLAUDE_CODE_OAUTH_TOKEN=… \
//   GEMINI_API_KEY=… pnpm --filter sbrain exec vitest run test/runner.mainflow.test.ts
// It starts the real metering proxy on a fresh database, opens a gate session, records every step through the
// proxy and prints the outputs, the per-step usage and the ledger rows. `update` records only missing cassettes.

import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import { openSession } from '../src/gate/gateway.js';
import { createMeteringProxy } from '../src/llmproxy/proxy.js';
import { pgMeterStore } from '../src/llmproxy/store.js';
import type { CosCaseInput, QReadCandidates, QReadEvent, StepAuth } from '../src/orch/ports.js';
import { createCassetteEngine } from '../src/runner/cassette.js';
import type { StepEngine } from '../src/runner/engine.js';
import { liveEngine } from '../src/runner/main.js';
import { createStepPorts } from '../src/runner/ports.js';
import { checkDraft, type StyleHints } from '../src/runner/steps/writer.js';
import { freshDb, type FreshDb } from './support/db.js';

const FIXTURES = new URL('../../fixtures/synthetic/', import.meta.url);
const CASSETTES = fileURLToPath(new URL('cassettes/steps/', FIXTURES));
const INPUTS = JSON.parse(readFileSync(new URL('steps/main-flow.json', FIXTURES), 'utf8')) as
  { candidates: QReadCandidates; event: QReadEvent; cos: CosCaseInput; style: StyleHints };
/** `1`: re-record every step. `update`: record only the steps with no cassette (e.g. after a charter edit). */
const RECORD_MODE = process.env['SBRAIN_RECORD_CASSETTES'];
const RECORD = RECORD_MODE === '1' || RECORD_MODE === 'update';

describe('main flow steps through the orch ports (cassettes)', () => {
  let engine: StepEngine;
  let auth: StepAuth = { sessionId: 'replay', sessionToken: 'replay' };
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
    auth = { sessionId: s.id, sessionToken: s.token };
    const key = process.env['GEMINI_API_KEY'];
    const proxy = createMeteringProxy({ store: pgMeterStore(db.sql), ...(key ? { google: { apiKey: key } } : {}) });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    stop = () => new Promise((r) => proxy.close(() => r()));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    engine = createCassetteEngine({ dir: CASSETTES, mode: RECORD_MODE === 'update' ? 'update' : 'record',
      inner: await liveEngine({ ...process.env, SBRAIN_LLMPROXY_URL: proxyUrl }) });
  }, 30_000);

  afterAll(async () => {
    await stop?.();
    await db?.drop();
  });

  it('reads the ask, specs the answer from the Lead reply and drafts it within the spec', async () => {
    const steps = createStepPorts(engine, { style: () => INPUTS.style });

    const q = await steps.qreader.classify(INPUTS.event, INPUTS.candidates, auth);
    expect(q).toMatchObject({ v: 1, kind: 'request', topic: 'technical', project: 'runtime' });
    expect(q.asks).toHaveLength(1);
    const ask = q.asks[0];
    expect(ask?.due_text).toMatch(/friday/i);
    expect(INPUTS.event.text).toContain(ask?.quote ?? '\0');

    const cos = await steps.cos.caseStep({ ...INPUTS.cos, ask: { text: ask?.text ?? '', quote: ask?.quote ?? '', dueText: ask?.due_text ?? null } }, auth);
    expect(cos).toMatchObject({ v: 1, decision: 'propose' });
    const spec = cos.content_spec;
    expect(spec).toMatchObject({ v: 1, recipient: 'alex', lang: 'en' });
    expect(spec.commitments).toHaveLength(1);
    expect(spec.commitments[0]?.use_ask_deadline).toBe(true);
    expect(cos.issue).not.toBeNull();
    expect(checkDraft(spec.plain_draft, spec, INPUTS.cos.thread)).toEqual([]);

    const draft = await steps.writer.draft({ caseId: INPUTS.cos.caseId, revision: 0, spec, thread: INPUTS.cos.thread,
      recipient: { name: INPUTS.cos.sender.name } }, auth);
    expect(draft.text).not.toMatch(/\b(needs?|asks?|wants?|tell|let) Alex\b|\bAlex (needs|should|wants|has|is|asked|to confirm)\b/i);
    expect(draft.v).toBe(1);
    expect(checkDraft(draft.text, spec, INPUTS.cos.thread)).toEqual([]);

    if (RECORD && db) {
      const ledger = await db.sql`SELECT provider, model, tokens, usage, incomplete, status FROM ledger ORDER BY id`;
      console.log(JSON.stringify({ qreader: q, cos, draft, ledger }, null, 2));
    }
  }, 600_000);
});
