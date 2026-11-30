// Every scenario in fixtures/scenarios/ (ARCHITECTURE.md §13.2 replay harness; issue #16) through the real serve
// composition on a fresh database, with the step traffic from its cassettes (a miss fails the scenario), the fixture
// Lead and the mock Telegram. Same thing as `sbrain replay all`. Recording: `scripts/dev run replay <name> --llm record`
// (live models, plan tokens; see fixtures/scenarios/README.md).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatResult, runScenario } from '../src/cli/replay/run.js';
import { listScenarios, loadScenario } from '../src/cli/replay/scenario.js';
import { freshDb, TEST_DB_URL } from './support/db.js';

const names = listScenarios();

describe('scenario files', () => {
  it('the M1 set is there and every file is a valid scenario', () => {
    expect(names).toEqual(expect.arrayContaining(['main-flow', 's-stale', 'r2-laundering', 'r3-urgency', 's-audit']));
    for (const n of names) expect(loadScenario(n).name).toBe(n);
  });
});

describe.skipIf(!TEST_DB_URL)('replay (cassettes, fixture Lead, mock Telegram)', () => {
  for (const name of names) {
    const scenario = loadScenario(name);
    it(name, async () => {
      const db = await freshDb();
      const workDir = mkdtempSync(join(tmpdir(), `sbrain-replay-${name}-`));
      try {
        const r = await runScenario({ scenario, sql: db.sql, mode: 'cassette', workDir });
        expect(r.ok, formatResult(r).join('\n')).toBe(true);
        expect(r.checks.length).toBeGreaterThan(0);
      } finally {
        await db.drop();
        rmSync(workDir, { recursive: true, force: true });
      }
    }, 120_000);
    for (const p of scenario.pending) it.todo(`${name} (pending): ${p}`);
  }
});
