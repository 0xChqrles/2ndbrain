// Notes (MEMORY §8.1, ARCHITECTURE §5.7; plan step 4b N3–N5; D-343, D-344): every session leaves a note in knowledge/,
// so a later conversation starts from it (orch/pack.ts lists the notes past the curator's watermark and drops the turns
// of a thread whose note is committed). No model call here: the recap step wrote a thread's fields when it closed
// (orch/threads.ts closeThread); an inbound session or a mission wrote its own as its last message (core/protocol.ts
// SessionNote, through the engine's output schema). This module renders them and commits the file.
//
//   closeThread ─(same transaction as the captures)──────▶ job `note` {kind: thread, id, path, time_zone}
//   inboundStage, missionRunStage ─(with the run's output)─▶ job `note` {kind: inbound | mission, …}
//     → noteStage: the stored output (the recap's and the captures code kept; the session's last message) → rendered
//       (pure, byte-stable) → written to a temp file under .git/, renamed into place → commitPaths (only that path,
//       D-342) → the search index to HEAD → for a thread, threads.note_committed_at.
//
// A re-run after a crash writes the same bytes to the same path: commitPaths finds nothing to commit, so there is never
// a second file or a second commit. The path is fixed when the job is enqueued (the owner-local date of the close or of
// the session's end). A session whose last message is not the object fails its note job (permanently): nothing to
// render; a mission still reports (its report is then the message whole).

import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { projectOfLead } from '../core/agents.js';
import { crashPoint } from '../core/crash.js';
import type { Db, Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import { parseSessionNote, readRecapOutput, SessionNote, type FollowUp, type RecapOutput } from '../core/protocol.js';
import { outputJsonSchema } from '../runner/engine.js';
import { enqueue, PermanentJobError } from './jobs.js';
import { commitPaths, reindex } from './knowledge.js';
import { localDate, localTime } from './pack.js';

/**
 * What leaves a note: a closed thread (D-343), an inbound session or a mission (D-344), and a draft the owner dropped on
 * its review card (`send`, D-353): the main agent learns it from its next pack and the curator merges it.
 */
export type NoteKind = 'thread' | 'inbound' | 'mission' | 'send';

/**
 * The last message of an inbound session or a mission: its note (core/protocol.ts SessionNote, D-344), as the engine's
 * output schema (`--json-schema` on Claude, turn/start's `outputSchema` on Codex; the fixture ignores it).
 */
export const SESSION_NOTE_SCHEMA: Record<string, unknown> = outputJsonSchema(SessionNote);

/** The `note` job's payload. */
export interface NoteJob extends JsonObject {
  kind: NoteKind;
  /** The thread's id, the inbound event's, the mission's. */
  id: string;
  /** Where the note goes, relative to knowledge/. */
  path: string;
  /** The owner's time zone when the thread closed: the note's local times. */
  time_zone: string;
}

/**
 * `notes/<owner-local date>/<kind>-<id>.md`; when the agent it belongs to (a thread's, a mission's owner) is a Project
 * Lead, under `projects/<slug>/` (orch/pack.ts reads both: the main pack the root's, a Lead pack its project's).
 */
export function notePath(kind: NoteKind, id: string, agentId: string, at: Date, timeZone: string): string {
  const slug = projectOfLead(agentId);
  return `${slug === null ? '' : `projects/${slug}/`}notes/${localDate(at, timeZone)}/${kind}-${id}.md`;
}

/** A thread's note path: the owner-local date of the close. */
export function threadNotePath(t: { id: string; agent_id: string }, closedAt: Date, timeZone: string): string {
  return notePath('thread', t.id, t.agent_id, closedAt, timeZone);
}

/** The `note` job of a session's run (D-344), enqueued in the transaction that stores its output; a no-op without a repository. */
export async function enqueueSessionNote(tx: Db, knowledgeDir: string | null | undefined, n: { kind: 'inbound' | 'mission'; id: string;
  agentId: string; at: Date; timeZone: string }): Promise<void> {
  if (!knowledgeDir) return;
  await enqueue(tx, 'note', { kind: n.kind, id: n.id, path: notePath(n.kind, n.id, n.agentId, n.at, n.timeZone), time_zone: n.timeZone } satisfies NoteJob,
    { jobKey: `${n.kind}:${n.id}:note` });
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

type Section = (title: string, lines: readonly string[]) => void;

/** A note's document: the header lines, then the sections the callback adds (an empty one is left out). */
function noteDoc(header: readonly string[], body: (section: Section) => void): string {
  const out = [...header];
  body((title, lines) => {
    if (lines.length === 0) return;
    out.push('', `## ${title}`, '', ...lines);
  });
  return `${out.join('\n')}\n`;
}

const followUpLine = (f: FollowUp): string => `- Follow-up: ${oneLine(f.text)}${f.due_text === null ? '' : ` (due: ${oneLine(f.due_text)})`}`;
const summaryLines = (s: string): string[] => (s.trim() === '' ? [] : [s.trim()]);

function learned(section: Section, o: Pick<SessionNote, 'learned_about_owner' | 'learned_about_people'>): void {
  section('Learned about the owner', o.learned_about_owner.map((x) => `- ${oneLine(x)}`));
  section('Learned about people', o.learned_about_people.map((x) => `- ${oneLine(x.who)}: ${oneLine(x.text)}`));
}

/**
 * The thread's note, deterministic from its inputs (no clock): "Decisions" and "Open loops" from the captures code kept,
 * each with its claim id, and the follow-ups; the rest from the recap's output as written. Empty sections are left out.
 */
export function renderNote(i: ThreadNoteInput): string {
  const who = i.project === null ? i.agent : `${i.agent} (${i.project})`;
  return noteDoc([
    `# Conversation with ${who}, ${localTime(i.openedAt, i.timeZone)} to ${localTime(i.closedAt, i.timeZone)}`,
    '',
    `thread: ${i.id} · surface: ${i.surface} · turns: ${i.turns}`,
  ], (section) => {
    section('Summary', summaryLines(i.output.summary));
    section('Decisions', i.kept.filter((k) => k.kind === 'decision').map((k) => `- ${oneLine(k.text)} [claim:${k.id}]`));
    section('Open loops', [
      ...i.kept.filter((k) => k.kind === 'question').map((k) => `- Question: ${oneLine(k.text)} [claim:${k.id}]`),
      ...i.output.follow_ups.map(followUpLine),
    ]);
    section('Also captured', i.kept.filter((k) => ALSO[k.kind] !== undefined)
      .map((k) => `- ${ALSO[k.kind] ?? k.kind}: ${oneLine(k.text)} [claim:${k.id}]`));
    learned(section, i.output);
  });
}

/**
 * A part note (D-345): what an open thread said up to a context rollover, from the recap step's output over the turns
 * since the previous part. Deterministic; no claim ids (the captures become claims only at the close's recap).
 */
export function renderPartNote(i: { n: number; fromSeq: number; uptoSeq: number; output: RecapOutput }): string {
  const o = i.output;
  return noteDoc([`# Part ${i.n} of this conversation (turns ${i.fromSeq} to ${i.uptoSeq})`], (section) => {
    section('Summary', summaryLines(o.summary));
    section('Decisions', o.captures.filter((c) => c.kind === 'decision').map((c) => `- ${oneLine(c.text)}`));
    section('Open loops', [...o.captures.filter((c) => c.kind === 'question').map((c) => `- Question: ${oneLine(c.text)}`),
      ...o.follow_ups.map(followUpLine)]);
    section('Also captured', o.captures.filter((c) => ALSO[c.kind] !== undefined).map((c) => `- ${ALSO[c.kind] ?? c.kind}: ${oneLine(c.text)}`));
    learned(section, o);
  });
}

/** An inbound session's or a mission's note (D-344): a title, one line of facts, then the session's own fields. */
export interface SessionNoteInput {
  title: string;
  facts: string;
  note: SessionNote;
}

/** The note of an inbound session or a mission, deterministic from its inputs, laid out like a thread's. */
export function renderSessionNote(i: SessionNoteInput): string {
  return noteDoc([`# ${oneLine(i.title)}`, '', i.facts], (section) => {
    section('Summary', summaryLines(i.note.summary));
    section('Open loops', i.note.follow_ups.map(followUpLine));
    learned(section, i.note);
  });
}

/** The session's last message as its note, or a permanent failure (nothing to render). */
function sessionNoteOf(output: unknown, what: string): SessionNote {
  const text = (output as { text?: unknown } | null)?.text;
  const n = typeof text === 'string' ? parseSessionNote(text) : null;
  if (n === null) throw new PermanentJobError(`note: the ${what}'s last message is not a note`);
  return n;
}

/** A closed thread's note text, or null when it is committed already. */
async function threadNoteText(sql: Sql, job: NoteJob): Promise<string | null> {
  const [t] = await sql<{ id: string; agent_id: string; surface: string; opened_at: Date; closed_at: Date | null;
    note_committed_at: Date | null; project: string | null; turns: number }[]>`
    SELECT t.id::text, t.agent_id, t.surface, t.opened_at, t.closed_at, t.note_committed_at, p.name AS project,
           (SELECT count(*)::int FROM messages m WHERE m.thread_id = t.id) AS turns
    FROM threads t LEFT JOIN entities p ON p.id = t.project_id WHERE t.id = ${job.id}`;
  if (!t) throw new PermanentJobError('note: thread not found');
  if (t.note_committed_at !== null) return null;
  if (t.closed_at === null) throw new PermanentJobError('note: thread not closed');
  const [run] = await sql<{ output: unknown }[]>`
    SELECT output FROM runs WHERE agent_id = 'recap' AND trigger_kind = 'thread' AND trigger_ref = ${job.id} AND status = 'ok'`;
  if (!run) throw new PermanentJobError('note: the thread has no recap');
  const kept = await sql<{ id: string; kind: string; text: string }[]>`
    SELECT c.id::text, c.kind, c.text FROM recaps r CROSS JOIN LATERAL unnest(r.claim_ids) WITH ORDINALITY AS k(id, n)
    JOIN claims c ON c.id = k.id WHERE r.thread_id = ${job.id} ORDER BY k.n`;
  return renderNote({ id: t.id, agent: t.agent_id, project: t.project, surface: t.surface, openedAt: t.opened_at,
    closedAt: t.closed_at, turns: t.turns, timeZone: job.time_zone, kept, output: readRecapOutput(run.output) });
}

/** An inbound session's note text: its ok run's last message, with the item's facts. */
async function inboundNoteText(sql: Sql, job: NoteJob): Promise<string> {
  const [r] = await sql<{ output: unknown; ended_at: Date; connector: string; occurred_at: Date; author: string | null }[]>`
    SELECT r.output, r.ended_at, s.connector, e.occurred_at, a.name AS author
    FROM runs r JOIN events e ON e.id = ${job.id}::uuid JOIN sources s ON s.id = e.source_id
    LEFT JOIN entities a ON a.id = e.author_id
    WHERE r.agent_id = 'main' AND r.trigger_kind = 'inbound' AND r.trigger_ref = ${job.id} AND r.status = 'ok'`;
  if (!r) throw new PermanentJobError('note: the inbound session has no finished run');
  return renderSessionNote({ title: `Inbound message from ${r.author ?? 'someone'} on ${r.connector}, ${localTime(r.occurred_at, job.time_zone)}`,
    facts: `event: ${job.id} · handled: ${localTime(r.ended_at, job.time_zone)}`, note: sessionNoteOf(r.output, 'inbound session') });
}

/** A mission's note text: its session's last message, with the mission's facts (none its later report writes). */
async function missionNoteText(sql: Sql, job: NoteJob): Promise<string> {
  const [r] = await sql<{ output: unknown; ended_at: Date; brief: { title?: string | null; brief?: string } | null; owner_agent: string;
    created_by_agent: string; branch: string | null }[]>`
    SELECT r.output, r.ended_at, m.brief, m.owner_agent, m.created_by_agent, m.workspace->>'branch' AS branch
    FROM runs r JOIN missions m ON m.id = ${job.id}::uuid
    WHERE r.agent_id = 'mission' AND r.trigger_kind = 'mission' AND r.trigger_ref = ${job.id} AND r.status = 'ok'`;
  if (!r) throw new PermanentJobError('note: the mission has no finished run');
  const title = r.brief?.title ?? r.brief?.brief?.split(/\r?\n/)[0] ?? '';
  return renderSessionNote({ title: `Mission: ${title.trim() === '' ? job.id : title}, ended ${localTime(r.ended_at, job.time_zone)}`,
    facts: `mission: ${job.id} · for: ${r.owner_agent} · started by: ${r.created_by_agent}${r.branch === null ? '' : ` · branch: ${r.branch}`}`,
    note: sessionNoteOf(r.output, 'mission') });
}

/** A dropped draft's note (D-353): who it was for, what it answered, the Writer's text, and that nothing was sent. */
export function renderSendNote(i: { draftId: string; agent: string; conversation: string; recipient: string | null;
  answering: string | null; brief: string; text: string; at: Date; timeZone: string }): string {
  return noteDoc([
    `# Draft dropped by the owner: ${i.recipient === null ? 'message' : `message to ${oneLine(i.recipient)}`}, ${localTime(i.at, i.timeZone)}`,
    '',
    `draft: ${i.draftId} · by: ${i.agent} · conversation: ${i.conversation}`,
  ], (section) => {
    section('Summary', ['The owner dropped this draft on its review card: nothing was sent. Do not send it again unless the '
      + 'owner asks.']);
    section('Answering', i.answering === null ? [] : [`> ${oneLine(i.answering)}`]);
    section('Brief', [oneLine(i.brief)]);
    section('Draft', [i.text.trim()]);
  });
}

/** A dropped draft's note text, from the draft and its lesson row. */
async function sendNoteText(sql: Sql, job: NoteJob): Promise<string> {
  const [d] = await sql<{ agent_id: string; conversation: string; brief: string; text: string; review: string | null;
    reviewed_at: Date | null; recipient: string | null; answering: string | null }[]>`
    SELECT d.agent_id, d.conversation, d.brief, d.text, d.review, d.reviewed_at, a.name AS recipient, e.text AS answering
    FROM message_drafts d LEFT JOIN send_lessons l ON l.draft_id = d.id AND l.kind = 'drop'
      LEFT JOIN entities a ON a.id = l.recipient_id LEFT JOIN events e ON e.id = d.reply_to
    WHERE d.id = ${job.id}`;
  if (!d || d.review !== 'dropped') throw new PermanentJobError('note: no dropped draft');
  return renderSendNote({ draftId: job.id, agent: d.agent_id, conversation: d.conversation, recipient: d.recipient,
    answering: d.answering, brief: d.brief, text: d.text, at: d.reviewed_at ?? new Date(0), timeZone: job.time_zone });
}

/**
 * The `note` job (D-343, D-344): renders the note, writes it, commits only it, then (a thread) marks the thread. A
 * thread whose note is committed is a no-op. Without a knowledge repository (no directory, or not a git repository)
 * there is nothing to write.
 */
export async function noteStage(deps: { sql: Sql; knowledgeDir?: string | null | undefined }, job: NoteJob): Promise<void> {
  const { sql, knowledgeDir: dir } = deps;
  if (!dir || !existsSync(join(dir, '.git'))) return;
  const text = job.kind === 'thread' ? await threadNoteText(sql, job)
    : job.kind === 'inbound' ? await inboundNoteText(sql, job)
      : job.kind === 'send' ? await sendNoteText(sql, job) : await missionNoteText(sql, job);
  if (text === null) return;
  // The temp file lives under .git/, so a crash before the rename never leaves a stray file in the working tree.
  const abs = join(dir, job.path);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = join(dir, '.git', `sbrain-note-${job.kind}-${job.id}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, abs);
  crashPoint('orch.note.after_write'); // restart: the job runs again, writes the same bytes and commits them once
  await commitPaths(dir, [job.path], `${job.kind} ${job.id} note`);
  crashPoint('orch.note.after_commit'); // restart: the same bytes again, nothing to commit; the index and the mark follow
  await reindex(sql, dir);
  if (job.kind === 'thread') await sql`UPDATE threads SET note_committed_at = now() WHERE id = ${job.id} AND note_committed_at IS NULL`;
}
