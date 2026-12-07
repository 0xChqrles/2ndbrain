// serve stops with exit 78 on a models.yaml that does not load or lacks a route the code runs (D-285, D-286), also in
// the deployed layout where SBRAIN_SYSTEM_DIR is the repo's own system dir: importing the step engines must not read
// the repo's file at module load (the route table is read lazily), so the guarded load is the first to see it.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const noRepoFile = async (orig: () => Promise<unknown>): Promise<unknown> => ({
  ...(await orig() as object),
  defaultModels: () => {
    throw new Error('the repo models.yaml was read at module load');
  },
});

describe('models.yaml at boot', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../src/runner/models.js');
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('importing the routed step engines reads no route table', async () => {
    vi.resetModules();
    vi.doMock('../src/runner/models.js', noRepoFile);
    await expect(import('../src/runner/routes.js')).resolves.toBeDefined();
    await expect(import('../src/runner/claude-cli.js')).resolves.toBeDefined();
    await expect(import('../src/runner/gemini.js')).resolves.toBeDefined();
    await expect(import('../src/serve.js')).resolves.toBeDefined();
  });

  it('serve exits 78 on a bad file and on a file without a route the code runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-serve-models-'));
    try {
      vi.resetModules();
      vi.doMock('../src/runner/models.js', noRepoFile);
      vi.stubEnv('SBRAIN_SYSTEM_DIR', dir);
      vi.stubEnv('SBRAIN_ENV', 'dev');
      const { main } = await import('../src/serve.js');
      const lines: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        lines.push(String(chunk));
        return true;
      });
      writeFileSync(join(dir, 'models.yaml'), 'routes:\n  lead: {primary: anthropic/claude-opus-5-5, ladder: [claude-plans]}\n');
      expect(await main([])).toBe(78);
      expect(lines.join('')).toMatch(/models\.yaml: route lead: .*explicit effort/);
      lines.length = 0;
      writeFileSync(join(dir, 'models.yaml'), 'routes:\n  lead: {primary: anthropic/claude-opus-5-5, effort: medium, ladder: [claude-plans]}\n');
      expect(await main([])).toBe(78);
      expect(lines.join('')).toMatch(/models\.yaml: no route lead_thorough.*no route qreader/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
