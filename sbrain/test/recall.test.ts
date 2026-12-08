// Recall on every turn (plan step 4b commit 12, P9; D-341): before each owner message orch runs memory_search on it and
// puts the hits the thread has not seen into the user turn as a `<recalled>` block, after the live tail and before the
// message. Turn 5 of a main thread that turns to a project gets that project's hits (acceptance 9); a hit shown on an
// earlier turn is not shown again; a hit the frozen pack holds is never shown; nothing to recall means no block. End to
// end through serve's owner-turn port and a stand-in Claude CLI. Runs only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { planACredentials } from '../src/core/lanes.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { withLiveTail } from '../src/harness/prompt.js';
import { reindex } from '../src/orch/knowledge.js';
import { leadTurnStage, openAppThread, postOwnerMessage } from '../src/orch/ownerturn.js';
import { renderRecalled } from '../src/orch/recall.js';
import { appendMessage, openThread } from '../src/orch/threads.js';
import { createOwnerTurnPort } from '../src/serve/ownerturn.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));
const DAY = 24 * 3_600_000;

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8' }).trim();
}
function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

describe('the <recalled> block', () => {
  it('comes after the live tail and before the message; none without hits', () => {
    expect(withLiveTail('<live>\nmode\n</live>', 'The owner now says:\n\nhi', '<recalled>\nx\n</recalled>'))
      .toBe('<live>\nmode\n</live>\n\n<recalled>\nx\n</recalled>\n\nThe owner now says:\n\nhi');
    expect(withLiveTail('', 'hi', '<recalled>\nx\n</recalled>')).toBe('<recalled>\nx\n</recalled>\n\nhi');
    expect(withLiveTail('<live>\nmode\n</live>', 'hi')).toBe('<live>\nmode\n</live>\n\nhi');
    expect(renderRecalled([])).toBe('');
    expect(renderRecalled([{ type: 'file', id: 'projects/a/PROJECT.md#2', occurred_at: '2026-12-01T10:00:00Z', source: 'knowledge',
      thread_key: null, author: null, snippet: '## Decisions\n\n- a  b' }]))
      .toContain('- [file projects/a/PROJECT.md#2] 2026-12-01: ## Decisions - a b');
  });
});

describe.skipIf(!TEST_DB_URL)('recall on every turn (live database)', () => {
  let db: FreshDb;
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-recall-test-')));
  const dir = join(scratch, 'knowledge');

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('main', 'main', 'agent', ${db.sql.json({ workdir: 'knowledge', default_mode: 'quick' })}, ${'0'.repeat(64)})
      ON CONFLICT (id) DO NOTHING`;
    expect(ensureKnowledgeRepo(dir, { projects: ['acme-api'] }).error).toBeNull();
    put(dir, 'MEMORY.md', '# Memory\n\n## Now\n\n- acme-api comes first this month\n');
    put(dir, 'projects/acme-api/PROJECT.md', '# acme-api\n\nThe acme-api billing service.\n\n## Now\n\n- acme-api rate limiter rollout\n\n'
      + '## Decisions\n\n- acme-api moves to Postgres 18 in January\n');
    put(dir, 'topics/zebra.md', '# zebra\n\nThe zebrafish tank needs a new filter.\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'memory');
    await reindex(db.sql, dir);
    // Two earlier conversations, closed days ago: the older one's turns are searchable only (not in the pack), the last
    // one closed is in the pack (orch/pack.ts P4), so its turns are never recalled.
    const old = await openThread(db.sql, { agentId: 'main', surface: 'chat', mode: 'quick', domain: 'synthetic', projectId: null,
      openedAt: new Date(Date.now() - 10 * DAY) });
    await appendMessage(db.sql, old, { author: 'owner', text: 'The acme-api invoices must carry the VAT number.', at: new Date(Date.now() - 10 * DAY) });
    await db.sql`UPDATE threads SET closed_at = ${new Date(Date.now() - 10 * DAY)} WHERE id = ${old}`;
    const last = await openThread(db.sql, { agentId: 'main', surface: 'chat', mode: 'quick', domain: 'synthetic', projectId: null,
      openedAt: new Date(Date.now() - 5 * DAY) });
    await appendMessage(db.sql, last, { author: 'owner', text: 'Remind me that acme-api needs a status page.', at: new Date(Date.now() - 5 * DAY) });
    await db.sql`UPDATE threads SET closed_at = ${new Date(Date.now() - 5 * DAY)} WHERE id = ${last}`;
  });
  afterAll(async () => {
    rmSync(scratch, { recursive: true, force: true });
    await db.drop();
  });

  it('turn 5 that turns to acme-api gets its hits (acceptance 9); never again on a later turn; never what the pack holds', async () => {
    const log = join(scratch, 'claude-starts.jsonl');
    const js = join(scratch, 'claude-recall.cjs');
    writeFileSync(js, `
      const fs = require('node:fs');
      let input = '';
      process.stdin.on('data', (c) => { input += c; });
      process.stdin.on('end', () => {
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ input }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Noted.' }) + '\\n');
      });`);
    const bin = join(scratch, 'claude-recall');
    writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`);
    chmodSync(bin, 0o755);
    const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
    const port = createOwnerTurnPort({ sql: db.sql, engine: { kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:1',
      credentials: planACredentials('sk-ant-oat01-fake-test-token'), claudeBin: bin }, mcpUrl: 'http://127.0.0.1:1/mcp',
    mirrorsDir: join(scratch, 'mirrors'), worktreesDir: join(scratch, 'worktrees'), knowledgeDir: dir, dataDir: join(scratch, 'data'),
    systemDir: SYSTEM_DIR });
    const opened = await openAppThread(db.sql, gate, { agentId: 'main', mode: 'quick' });
    if (!opened.ok) throw new Error(opened.reason);
    const turns = ['Xyzzyq.', 'zebrafish', 'Plugh.', 'zebrafish', 'acme-api', 'acme-api'];
    for (const text of turns) {
      const m = await postOwnerMessage(db.sql, opened.threadId, { text, now: new Date() });
      if (!m.ok) throw new Error(m.reason);
      await leadTurnStage({ sql: db.sql, gate, ownerTurn: port, knowledgeDir: dir }, opened.threadId, m.messageId);
      await db.sql`UPDATE jobs SET status = 'done' WHERE task = 'lead.turn'`;
    }
    const inputs = readFileSync(log, 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { input: string }).input);
    const recalled = (await db.sql<{ recalled: string[] }[]>`
      SELECT context_manifest->'recalled' AS recalled FROM runs WHERE trigger_kind = 'message' AND agent_id = 'main'
      ORDER BY started_at`).map((r) => r.recalled);
    expect(inputs).toHaveLength(turns.length);
    expect(recalled).toHaveLength(turns.length);
    const [packItems] = await db.sql<{ items: string[] }[]>`SELECT pack_items AS items FROM threads WHERE id = ${opened.threadId}`;
    const [oldMsg] = await db.sql<{ id: string }[]>`SELECT id::text FROM messages WHERE text LIKE 'The acme-api invoices%'`;
    const [lastMsg] = await db.sql<{ id: string }[]>`SELECT id::text FROM messages WHERE text LIKE 'Remind me that acme-api%'`;

    // Nothing to recall: no block, an empty list in the manifest.
    expect(inputs[0]).not.toContain('<recalled>');
    expect(recalled[0]).toEqual([]);
    // Turn 2 recalls the zebra topic; turn 4 asks the same and gets nothing new.
    expect(recalled[1]).toContain('topics/zebra.md#0');
    expect(inputs[1]).toContain('[file topics/zebra.md#0]');
    expect(recalled[3]).not.toContain('topics/zebra.md#0');
    expect(inputs[3]).not.toContain('<recalled>');
    // Turn 5 turns to acme-api: the project's file sections and the older conversation's words, without /new.
    const five = recalled[4] ?? [];
    expect(five).toContain('projects/acme-api/PROJECT.md#0');
    expect(five).toContain('projects/acme-api/PROJECT.md#2');
    expect(five).toContain(oldMsg?.id);
    // The pack holds MEMORY.md, the project's `## Now` and the last closed conversation: none of them is recalled.
    expect(packItems?.items).toEqual(expect.arrayContaining(['MEMORY.md', 'projects/acme-api/PROJECT.md#1', lastMsg?.id]));
    expect(five.some((id) => id.startsWith('MEMORY.md'))).toBe(false);
    expect(five).not.toContain('projects/acme-api/PROJECT.md#1');
    expect(five).not.toContain(lastMsg?.id);
    // The thread's own turns are never recalled.
    const own = (await db.sql<{ id: string }[]>`SELECT id::text FROM messages WHERE thread_id = ${opened.threadId}`).map((r) => r.id);
    expect(recalled.flat().some((id) => own.includes(id))).toBe(false);
    // The block: after the live tail, before the owner's message.
    const input = inputs[4] ?? '';
    expect(input.startsWith('<live>\n')).toBe(true);
    expect(input.indexOf('</live>')).toBeLessThan(input.indexOf('<recalled>'));
    expect(input.indexOf('</recalled>')).toBeLessThan(input.indexOf('The owner now says:'));
    // Turn 6 asks the same: none of turn 5's hits again.
    expect((recalled[5] ?? []).some((id) => five.includes(id))).toBe(false);
  });
});
