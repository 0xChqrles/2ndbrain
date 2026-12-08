// Notes (MEMORY §8.1, ARCHITECTURE §5.7; plan step 4b N3, N4; D-343): a closed thread leaves a note in knowledge/, so
// a thread opened on a later day starts from it (orch/pack.ts lists the notes past the curator's watermark and drops
// the turns of a thread whose note is committed). No model call here: the recap step wrote the fields when the thread
// closed (orch/threads.ts closeThread); this module renders them and commits the file.
//
//   closeThread ─(same transaction as the captures)─▶ job `note` {kind, id, path, time_zone}
//     → noteStage: the recap's stored output and the captures code kept → renderNote (pure, byte-stable)
//       → written to a temp file under .git/, renamed into place → commitPaths (only that path, D-342)
//       → the search index to HEAD → threads.note_committed_at.
//
// A re-run after a crash writes the same bytes to the same path: commitPaths finds nothing to commit, so there is never
// a second file or a second commit. The path is fixed when the job is enqueued (the owner-local date of the close).

import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { projectOfLead } from '../core/agents.js';
import { crashPoint } from '../core/crash.js';
import type { Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import { readRecapOutput, type RecapOutput } from '../core/protocol.js';
import { PermanentJobError } from './jobs.js';
import { commitPaths, reindex } from './knowledge.js';
import { localDate, localTime } from './pack.js';

/** The `note` job's payload. */
export interface NoteJob extends JsonObject {
  kind: 'thread';
  /** The thread's id. */
  id: string;
  /** Where the note goes, relative to knowledge/. */
  path: string;
  /** The owner's time zone when the thread closed: the note's local times. */
  time_zone: string;
}

/** `notes/<owner-local date of the close>/thread-<id>.md`; a Project Lead's under `projects/<slug>/` (orch/pack.ts reads both). */
export function threadNotePath(t: { id: string; agent_id: string }, closedAt: Date, timeZone: string): string {
  const slug = projectOfLead(t.agent_id);
  return `${slug === null ? '' : `projects/${slug}/`}notes/${localDate(closedAt, timeZone)}/thread-${t.id}.md`;
}

export interface ThreadNoteInput {
  id: string;
  agent: string;
  project: string | null;
  surface: string;
  openedAt: Date;
  closedAt: Date;
  turns: number;
  timeZone: string;
  /** The captures code kept (quotes checked), as stored claims, in the recap's order. */
  kept: readonly { id: string; kind: string; text: string }[];
  output: RecapOutput;
}

const ALSO: Readonly<Record<string, string>> = { preference: 'Preference', assumption: 'Assumption', correction: 'Correction',
  directive: 'Directive' };

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * The thread's note, deterministic from its inputs (no clock): "Decisions" and "Open loops" from the captures code kept,
 * each with its claim id, and the follow-ups; the rest from the recap's output as written. Empty sections are left out.
 */
export function renderNote(i: ThreadNoteInput): string {
  const who = i.project === null ? i.agent : `${i.agent} (${i.project})`;
  const out: string[] = [
    `# Conversation with ${who}, ${localTime(i.openedAt, i.timeZone)} to ${localTime(i.closedAt, i.timeZone)}`,
    '',
    `thread: ${i.id} · surface: ${i.surface} · turns: ${i.turns}`,
  ];
  const section = (title: string, lines: readonly string[]): void => {
    if (lines.length === 0) return;
    out.push('', `## ${title}`, '', ...lines);
  };
  const summary = i.output.summary.trim();
  section('Summary', summary === '' ? [] : [summary]);
  section('Decisions', i.kept.filter((k) => k.kind === 'decision').map((k) => `- ${oneLine(k.text)} [claim:${k.id}]`));
  section('Open loops', [
    ...i.kept.filter((k) => k.kind === 'question').map((k) => `- Question: ${oneLine(k.text)} [claim:${k.id}]`),
    ...i.output.follow_ups.map((f) => `- Follow-up: ${oneLine(f.text)}${f.due_text === null ? '' : ` (due: ${oneLine(f.due_text)})`}`),
  ]);
  section('Also captured', i.kept.filter((k) => ALSO[k.kind] !== undefined)
    .map((k) => `- ${ALSO[k.kind] ?? k.kind}: ${oneLine(k.text)} [claim:${k.id}]`));
  section('Learned about the owner', i.output.learned_about_owner.map((x) => `- ${oneLine(x)}`));
  section('Learned about people', i.output.learned_about_people.map((x) => `- ${oneLine(x.who)}: ${oneLine(x.text)}`));
  return `${out.join('\n')}\n`;
}

/**
 * The `note` job (D-343): renders the thread's note, writes it, commits only it, then marks the thread. A thread whose
 * note is committed is a no-op. Without a knowledge repository (no directory, or not a git repository) there is nothing
 * to write.
 */
export async function noteStage(deps: { sql: Sql; knowledgeDir?: string | null | undefined }, job: NoteJob): Promise<void> {
  const { sql, knowledgeDir: dir } = deps;
  if (!dir || !existsSync(join(dir, '.git'))) return;
  const [t] = await sql<{ id: string; agent_id: string; surface: string; opened_at: Date; closed_at: Date | null;
    note_committed_at: Date | null; project: string | null; turns: number }[]>`
    SELECT t.id::text, t.agent_id, t.surface, t.opened_at, t.closed_at, t.note_committed_at, p.name AS project,
           (SELECT count(*)::int FROM messages m WHERE m.thread_id = t.id) AS turns
    FROM threads t LEFT JOIN entities p ON p.id = t.project_id WHERE t.id = ${job.id}`;
  if (!t) throw new PermanentJobError('note: thread not found');
  if (t.note_committed_at !== null) return;
  if (t.closed_at === null) throw new PermanentJobError('note: thread not closed');
  const [run] = await sql<{ output: unknown }[]>`
    SELECT output FROM runs WHERE agent_id = 'recap' AND trigger_kind = 'thread' AND trigger_ref = ${job.id} AND status = 'ok'`;
  if (!run) throw new PermanentJobError('note: the thread has no recap');
  const kept = await sql<{ id: string; kind: string; text: string }[]>`
    SELECT c.id::text, c.kind, c.text FROM recaps r CROSS JOIN LATERAL unnest(r.claim_ids) WITH ORDINALITY AS k(id, n)
    JOIN claims c ON c.id = k.id WHERE r.thread_id = ${job.id} ORDER BY k.n`;
  const text = renderNote({ id: t.id, agent: t.agent_id, project: t.project, surface: t.surface, openedAt: t.opened_at,
    closedAt: t.closed_at, turns: t.turns, timeZone: job.time_zone, kept, output: readRecapOutput(run.output) });
  // The temp file lives under .git/, so a crash before the rename never leaves a stray file in the working tree.
  const abs = join(dir, job.path);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = join(dir, '.git', `sbrain-note-${t.id}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, abs);
  crashPoint('orch.note.after_write'); // restart: the job runs again, writes the same bytes and commits them once
  await commitPaths(dir, [job.path], `thread ${t.id} note`);
  crashPoint('orch.note.after_commit'); // restart: the same bytes again, nothing to commit; the index and the mark follow
  await reindex(sql, dir);
  await sql`UPDATE threads SET note_committed_at = now() WHERE id = ${t.id} AND note_committed_at IS NULL`;
}
