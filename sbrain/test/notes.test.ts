// A closed thread leaves a note (plan step 4b commit 14, N3, N4; D-343): the `note` job renders the recap's fields and
// the captures code kept, writes `notes/<owner-local date>/thread-<id>.md` (a Project Lead's under `projects/<slug>/`)
// and commits only it. Two threads closed together give two files and two commits (acceptance 12, note half); the next
// pack lists the note and no longer carries the thread's turns (acceptance 6); the note is byte-stable, and a re-run
// writes the same bytes and commits nothing. Live database, a real knowledge repository.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseSessionNote, type RecapOutput, type SessionNote } from '../src/core/protocol.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { drainJobs } from '../src/orch/jobs.js';
import { notePath as pathOf, noteStage, renderNote, renderSessionNote, threadNotePath, type NoteJob } from '../src/orch/notes.js';
import { buildPack, buildLeadPack } from '../src/orch/pack.js';
import type { RecapInput } from '../src/orch/ports.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { appendMessage, closeThread, enqueueThreadClose, openThread } from '../src/orch/threads.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const TZ = 'Europe/Paris';

const OUTPUT: RecapOutput = {
  v: 2, captures: [], summary: 'The owner and the agent planned the week.',
  follow_ups: [{ text: 'Send the weekly numbers', due_text: 'Friday' }, { text: 'Check the venue', due_text: null }],
  learned_about_owner: ['Prefers mornings for calls.'],
  learned_about_people: [{ who: 'Alex', text: 'Leads the scheduling work.' }],
};

describe('renderNote (pure)', () => {
  it('is byte-stable, and lays out the summary, decisions, open loops and what was learned', () => {
    const input = { id: '0193a5c4-0000-7000-8000-000000000001', agent: 'pl:runtime', project: 'runtime', surface: 'telegram',
      openedAt: new Date('2026-03-02T09:00:00Z'), closedAt: new Date('2026-03-02T10:30:00Z'), turns: 4, timeZone: TZ,
      kept: [{ id: 'c1', kind: 'decision', text: 'Keep EDF\nnon-preemptive' }, { id: 'c2', kind: 'question', text: 'Benchmark first?' },
        { id: 'c3', kind: 'directive', text: 'Never merge on Fridays' }],
      output: OUTPUT };
    const text = renderNote(input);
    expect(renderNote(input)).toBe(text);
    expect(text).toBe([
      '# Conversation with pl:runtime (runtime), Mon 2026-03-02 10:00 Europe/Paris to Mon 2026-03-02 11:30 Europe/Paris',
      '',
      'thread: 0193a5c4-0000-7000-8000-000000000001 · surface: telegram · turns: 4',
      '',
      '## Summary', '', 'The owner and the agent planned the week.',
      '',
      '## Decisions', '', '- Keep EDF non-preemptive [claim:c1]',
      '',
      '## Open loops', '', '- Question: Benchmark first? [claim:c2]', '- Follow-up: Send the weekly numbers (due: Friday)',
      '- Follow-up: Check the venue',
      '',
      '## Also captured', '', '- Directive: Never merge on Fridays [claim:c3]',
      '',
      '## Learned about the owner', '', '- Prefers mornings for calls.',
      '',
      '## Learned about people', '', '- Alex: Leads the scheduling work.',
      '',
    ].join('\n'));
    // Nothing to say: the header alone.
    expect(renderNote({ ...input, kept: [], output: { ...OUTPUT, summary: '', follow_ups: [], learned_about_owner: [],
      learned_about_people: [] } }).split('\n').filter((l) => l.startsWith('## '))).toEqual([]);
  });
});

describe('session notes (pure, D-344)', () => {
  const NOTE: SessionNote = { report: 'Replied to Alex.', summary: 'Alex asked for the numbers; sent them.',
    follow_ups: [{ text: 'Check Alex read them', due_text: 'Monday' }], learned_about_owner: [],
    learned_about_people: [{ who: 'Alex', text: 'Wants numbers weekly.' }] };

  it('a last message is the note when it is the object, also wrapped in prose; otherwise none', () => {
    expect(parseSessionNote(JSON.stringify(NOTE))).toEqual(NOTE);
    expect(parseSessionNote(`Done.\n\`\`\`json\n${JSON.stringify(NOTE)}\n\`\`\``)).toEqual(NOTE);
    expect(parseSessionNote('Replied to Alex.')).toBeNull();
    expect(parseSessionNote(JSON.stringify({ report: 'x' }))).toBeNull();
  });

  it('is byte-stable, laid out like a thread note; the path follows the kind and the owning Lead', () => {
    const input = { title: 'Inbound message from Alex on slack, Mon 2026-03-02 10:00 Europe/Paris',
      facts: 'event: e1 · handled: Mon 2026-03-02 10:05 Europe/Paris', note: NOTE };
    expect(renderSessionNote(input)).toBe([
      '# Inbound message from Alex on slack, Mon 2026-03-02 10:00 Europe/Paris', '',
      'event: e1 · handled: Mon 2026-03-02 10:05 Europe/Paris', '',
      '## Summary', '', 'Alex asked for the numbers; sent them.', '',
      '## Open loops', '', '- Follow-up: Check Alex read them (due: Monday)', '',
      '## Learned about people', '', '- Alex: Wants numbers weekly.', '',
    ].join('\n'));
    const at = new Date('2026-03-02T23:30:00Z'); // the next day in Paris
    expect(pathOf('inbound', 'e1', 'main', at, TZ)).toBe('notes/2026-03-03/inbound-e1.md');
    expect(pathOf('mission', 'm1', 'pl:acme-api', at, TZ)).toBe('projects/acme-api/notes/2026-03-03/mission-m1.md');
  });
});

describe.skipIf(!TEST_DB_URL)('thread notes (live database, knowledge repository)', () => {
  let db: FreshDb;
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-notes-test-')));
  const dir = join(scratch, 'knowledge');
  const gate: GateDeps = { registry: m0Registry(), timeZone: TZ };
  let deps: OrchDeps;
  let projectId = '';
  const git = (...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('main', 'main', 'agent', '{}', ${'0'.repeat(64)}), ('pl:runtime', 'project_lead', 'agent', '{}', ${'0'.repeat(64)}),
      ('recap', 'recap', 'step', '{}', ${'0'.repeat(64)}) ON CONFLICT (id) DO NOTHING`;
    const [p] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('project', 'runtime') RETURNING id`;
    projectId = p?.id ?? '';
    expect(ensureKnowledgeRepo(dir, { projects: ['runtime'] }).error).toBeNull();
    deps = { sql: db.sql, gate, now: () => new Date(), knowledgeDir: dir, steps: {
      qreader: { classify: async () => { throw new Error('unused'); } },
      writer: { draft: async () => { throw new Error('unused'); } },
      notifier: { deliver: async () => ({ status: 'sent' }) },
      recap: { capture: async (i: RecapInput) => ({ ...OUTPUT, summary: `About: ${i.turns[0]?.text ?? ''}`,
        captures: [{ kind: 'decision', text: 'Plan the week on Mondays', quotes: [{ seq: 1, quote: 'plan the week' }] }] }) },
    } };
  });
  afterAll(async () => {
    await db.drop();
    rmSync(scratch, { recursive: true, force: true });
  });

  const chat = async (agentId: string, text: string, project: string | null = null): Promise<string> => {
    const t = await openThread(db.sql, { agentId, surface: 'app', mode: 'quick', domain: 'synthetic', projectId: project });
    await appendMessage(db.sql, t, { author: 'owner', text });
    await appendMessage(db.sql, t, { author: 'agent', text: 'Noted.' });
    return t;
  };
  const notePath = async (id: string): Promise<string> => {
    const [t] = await db.sql<{ agent_id: string; closed_at: Date }[]>`SELECT agent_id, closed_at FROM threads WHERE id = ${id}`;
    return threadNotePath({ id, agent_id: t?.agent_id ?? '' }, t?.closed_at ?? new Date(), TZ);
  };
  const commitsOf = (path: string): string[] => git('log', '--format=%s', '--', path).split('\n').filter((l) => l !== '');

  it('two threads closed together: two notes, two commits, no lock error; the next pack lists the notes, not the turns', async () => {
    const a = await chat('main', 'Let us plan the week, starting with the venue.');
    const b = await chat('main', 'Also plan the week for the trip.');
    await enqueueThreadClose(db.sql, a);
    await enqueueThreadClose(db.sql, b);
    // The closes run one by one; their note jobs run at once, as the commit worker runs them.
    const close = pipelineHandlers(deps)['thread.close'];
    if (!close) throw new Error('no thread.close handler');
    await drainJobs(db.sql, { handlers: { 'thread.close': close } });
    const jobs = await db.sql<{ payload: NoteJob }[]>`SELECT payload FROM jobs WHERE task = 'note' AND status = 'queued' ORDER BY id`;
    expect(jobs.map((j) => j.payload.id).sort()).toEqual([a, b].sort());
    await Promise.all(jobs.map((j) => noteStage(deps, j.payload)));
    await drainJobs(db.sql, { handlers: pipelineHandlers(deps) }); // the jobs themselves: no-ops now
    expect(await db.sql`SELECT task, last_error FROM jobs WHERE status <> 'done'`).toEqual([]);

    for (const [id, text] of [[a, 'Let us plan the week, starting with the venue.'], [b, 'Also plan the week for the trip.']] as const) {
      const path = await notePath(id);
      expect(path).toMatch(new RegExp(`^notes/\\d{4}-\\d{2}-\\d{2}/thread-${id}\\.md$`));
      expect(commitsOf(path)).toEqual([`thread ${id} note`]);
      const note = git('show', `HEAD:${path}`);
      expect(note).toContain(`## Summary\n\nAbout: ${text}`);
      expect(note).toMatch(/## Decisions\n\n- Plan the week on Mondays \[claim:[0-9a-f-]{36}\]/);
      expect(note).toContain('- Follow-up: Send the weekly numbers (due: Friday)');
    }
    expect(git('status', '--porcelain')).toBe('');
    expect(existsSync(join(dir, '.git', 'index.lock'))).toBe(false);
    expect(readdirSync(join(dir, '.git')).filter((f) => f.startsWith('sbrain-note-'))).toEqual([]);
    expect((await db.sql`SELECT 1 FROM threads WHERE id IN (${a}, ${b}) AND note_committed_at IS NOT NULL`).length).toBe(2);
    expect(await db.sql`SELECT head FROM knowledge_index`).toEqual([{ head: git('rev-parse', 'HEAD') }]);

    // The next main thread's pack: both notes (today's), none of the two threads' turns (acceptance 6).
    const pack = await buildPack({ sql: db.sql, knowledgeDir: dir, now: new Date(), timeZone: TZ }, { agentId: 'main' });
    expect(pack.items).toEqual(expect.arrayContaining([await notePath(a), await notePath(b)]));
    const turns = await db.sql<{ id: string }[]>`SELECT id::text FROM messages WHERE thread_id IN (${a}, ${b})`;
    for (const m of turns) expect(pack.items).not.toContain(m.id);
    expect(pack.text).not.toContain('<thread id=');
  });

  it("a re-run writes the same bytes and commits nothing; a Lead's note goes under its project and into its pack", async () => {
    const t = await chat('pl:runtime', 'We plan the week before the sprint.', projectId);
    await closeThread(deps, t);
    const [job] = await db.sql<{ payload: NoteJob }[]>`SELECT payload FROM jobs WHERE task = 'note' AND payload->>'id' = ${t}`;
    if (!job) throw new Error('no note job');
    expect(job.payload.path).toMatch(new RegExp(`^projects/runtime/notes/\\d{4}-\\d{2}-\\d{2}/thread-${t}\\.md$`));
    await noteStage(deps, job.payload);
    const first = readFileSync(join(dir, job.payload.path), 'utf8');
    const head = git('rev-parse', 'HEAD');
    // As after a crash between the commit and the mark: the job runs again.
    await db.sql`UPDATE threads SET note_committed_at = NULL WHERE id = ${t}`;
    await noteStage(deps, job.payload);
    expect(readFileSync(join(dir, job.payload.path), 'utf8')).toBe(first);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(commitsOf(job.payload.path)).toHaveLength(1);
    // A second close enqueues no second note: the note is committed.
    await closeThread(deps, t);
    expect((await db.sql`SELECT 1 FROM jobs WHERE task = 'note' AND payload->>'id' = ${t}`).length).toBe(1);

    const pack = await buildLeadPack({ sql: db.sql, knowledgeDir: dir, now: new Date(), timeZone: TZ },
      { agentId: 'pl:runtime', slug: 'runtime', projectId });
    expect(pack.items).toContain(job.payload.path);
    expect(pack.text).not.toContain('<thread id=');
  });
});
