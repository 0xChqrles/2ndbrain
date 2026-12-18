// Sleep runs inside the existing root curator's crash-recoverable Git merge (D-388).
// Only derived, cited entries go into knowledge/. The input files live in its disposable worktree.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { Db } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import { NATURES, type StateMark } from '../gate/state.js';
import { experiences, JOURNAL, localDate, shiftDay, type Experience } from './day.js';
import { git, gitOrThrow, readBlobs } from './knowledge.js';
import { watermark } from './pack.js';

export interface SleepDay {
  day: string;
  hash: string;
  rows: Experience[];
}

const journal = (day: string) => `journal/${day.slice(0, 4)}/${day}.md`;
const report = (day: string) => `.sleep-${day}.json`;
const input = (day: string) => `.sbrain/sleep/${day}.jsonl`;
const WATERMARKS = '.sbrain/watermarks.json';
const entry = z.object({
  kind: z.enum(['observation', 'situation', 'pattern', 'summary']),
  text: z.string().trim().min(1),
  through: z.union([z.iso.date(), z.literal('open')]).nullable(),
  evidence: z.array(z.uuid()).min(1),
  closes: z.array(z.uuid()).default([]),
  /** D-422: what kind of statement this is, for the dated view (gate/state.ts). */
  state: z.object({
    nature: z.enum(NATURES),
    subject: z.string().trim().min(1),
    by: z.string().trim().min(1).nullish(),
    about: z.string().trim().min(1).nullish(),
    waits: z.string().trim().min(1).nullish(),
    // A session sometimes writes one id, or a sentence, where the list of ids goes: the ids are kept, anything else is
    // left out, and the night is filed (a whole sleep was lost to one such field on 2026-12-18).
    against: z.preprocess((v) => (v === null || v === undefined ? [] : Array.isArray(v) ? v : [v])
      .filter((x: unknown) => typeof x === 'string' && z.uuid().safeParse(x).success), z.array(z.uuid())).default([]),
  }).nullish(),
});

/** On the cited line itself: forget redacts by line, so the mark goes with the text it qualifies. */
function stateSuffix(s: z.infer<typeof entry>['state']): string {
  if (!s) return '';
  const mark: StateMark = { nature: s.nature, subject: s.subject, ...(s.by ? { by: s.by } : {}), ...(s.about ? { about: s.about } : {}),
    ...(s.waits ? { waits: s.waits } : {}), ...(s.against.length ? { against: s.against } : {}) };
  return ` · state ${JSON.stringify(mark)}`;
}

/**
 * The owner-local day of the root's last merge (its watermark commit's date), null without one or when git no longer
 * knows the commit: before the first journal, the days since then were never slept on (D-433).
 */
async function lastRootMerge(dir: string, rev: string, zone: string): Promise<string | null> {
  const wm = watermark((await readBlobs(dir, rev, [WATERMARKS])).get(WATERMARKS), 'root');
  const at = wm === null ? '' : (await git(dir, ['log', '-1', '--format=%cI', wm]))?.toString('utf8').trim() ?? '';
  const d = new Date(at);
  return at !== '' && Number.isFinite(d.getTime()) ? localDate(d, zone) : null;
}

/** Start with yesterday. After that, also catch up missed nights and revisit late arrivals.
 * Only changed days enter a model session. Local midnight can be 23 or 25 hours apart. */
export async function pendingSleep(sql: Db, dir: string, rev: string, night: string, zone: string,
  scheduled = night): Promise<SleepDay[]> {
  // Before the first journal exists, a postponed job is one record of the first due day, the root's last merge the
  // other (D-433): a first job that dead-lettered, or a night that never ran, then loses no day to the next night's job.
  const yesterday = shiftDay(scheduled < night ? scheduled : night, -1);
  const paths = (await gitOrThrow(dir, ['ls-tree', '-r', '-z', '--name-only', rev, '--', 'journal/'], 'list journal'))
    .toString().split('\0').filter((p) => JOURNAL.test(p)).sort();
  const last = paths.at(-1);
  const merged = last ? null : await lastRootMerge(dir, rev, zone);
  const since = last ? JOURNAL.exec(last)?.[1] ?? yesterday : merged !== null && merged < yesterday ? merged : yesterday;
  // Forget redacted a page's lines: what else that day held is read again without the erased records (D-422).
  const redacted = [...await readBlobs(dir, rev, paths)].flatMap(([p, body]) => /^(?:- )?\[forgotten\]$/m.test(body) ? [JOURNAL.exec(p)![1]!] : []);
  const dates = await sql<{ day: string }[]>`
    SELECT DISTINCT to_char(d, 'YYYY-MM-DD') AS day FROM (
      SELECT (e.occurred_at AT TIME ZONE ${zone})::date d FROM events e
      JOIN event_stages r ON r.event_id=e.id AND r.stage='route'
      JOIN sources s ON s.id=e.source_id
      WHERE e.occurred_at >= s.activated_at AND
        (e.occurred_at >= (${since}::date::timestamp AT TIME ZONE ${zone})
         OR (${!!last} AND r.at >= (${since}::date::timestamp AT TIME ZONE ${zone})))
        AND (r.result->>'next' <> 'absorb' OR s.connector='bear')
      UNION ALL SELECT (at AT TIME ZONE ${zone})::date FROM messages
        WHERE at >= (${since}::date::timestamp AT TIME ZONE ${zone})
      UNION ALL SELECT d::date FROM unnest(${redacted}::text[]) AS d
    ) candidates WHERE d < ${night}::date ORDER BY day`;
  const prior = await readBlobs(dir, rev, dates.map(({ day }) => journal(day)));
  const days: SleepDay[] = [];
  for (const { day } of dates) {
    const rows = await experiences(sql, day, zone, { ownerDialogue: true });
    const old = prior.get(journal(day));
    if (!rows.length && !old) continue;
    const hash = sha256(JSON.stringify([zone, rows])).toString('hex');
    if (!old?.includes(`<!-- sleep ${hash} -->`)) days.push({ day, hash, rows });
  }
  return days;
}

export function sleepPrompt(days: readonly SleepDay[]): string {
  if (!days.length) return '';
  return [
    '', 'Sleep. Before filing durable knowledge, reconstruct these local days across sources, in order.',
    ...days.map(({ day, rows }) => `- Read ${input(day)} (${rows.length} records). Write ${report(day)}.`),
    'Each input is chronological JSON Lines. Inspect related notes, prior journal entries and open situations.',
    'Use the records as evidence. Separate plans from outcomes, reconcile corrections and keep uncertainties explicit.',
    'Each report must be a JSON array. Include a summary and separate entries for details worth recalling.',
    'Each entry has kind (summary, observation, situation or pattern), text, evidence (a list of input ids),',
    'through (inclusive local YYYY-MM-DD, null for immediate archive, or "open" for an unresolved situation),',
    'and optional closes (first evidence ids of prior situations). Give each situation its own first evidence id.',
    'Keep summaries useful tomorrow. Give transient details their own dates. Keep unresolved obligations in standing memory.',
    'Record a decision, a promise or an open point as its own entry with state: {nature, subject, by, about, waits, against}.',
    'nature: request, preference, decision, completed (it happened), report (someone else says so), inference, question,',
    'condition, alternative or followup (a promise to come back). subject: the profile, project or topic path when there is',
    'one, else a short stable title. by: who said or did it. about: who it concerns, if someone else. waits: what would',
    'settle, lift or trigger it, in full. against: evidence that says otherwise, when the conflict is not resolved.',
    'An invitation is a request until it is answered. Agreeing to attend is a decision, not attendance. A condition and the',
    'promise attached to it are two entries. Silence settles nothing: only a record that answers an entry closes it. A reply',
    'that changes a plan closes the earlier entry, also when the reply is short and the earlier entry was repeated often.',
    'Check recurring patterns across days. Label inferences [unverified] and distinguish them from observed facts.',
    'File relevant reports about someone under that person. Preserve who reported it, the date and uncertainty.',
    'Promote durable facts with evidence into the relevant person, project, topic or owner file. Leave incidental details in the journal.',
    'When a situation ends, use its first evidence id in closes. Preserve past observations. Reconcile any earlier version of this day.',
    'Only use ids from the corresponding day for evidence. An empty day takes []. Code files the journal. Send nothing.',
  ].join('\n');
}

export function prepareSleep(wt: string, days: readonly SleepDay[]): void {
  for (const { day, rows } of days) {
    const path = join(wt, input(day));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
}

export function renderJournal({ day, rows, hash }: SleepDay, reportData: unknown): string {
  const entries = z.array(entry).parse(reportData);
  const ids = new Set(rows.map((r) => r.id));
  if (rows.length && !entries.some((e) => e.kind === 'summary')) throw new Error(`sleep: missing summary for ${day}`);
  const lines = [`# ${day}`, `<!-- sleep ${hash} -->`];
  for (const e of entries) {
    if (e.evidence.some((id) => !ids.has(id))) throw new Error(`sleep: unknown evidence for ${day}`);
    if (e.through === 'open' && e.kind !== 'situation') throw new Error(`sleep: only situations can stay open for ${day}`);
    if (e.through && e.through < day) throw new Error(`sleep: invalid duration for ${day}`);
    const through = e.kind === 'summary' ? shiftDay(day, 1) : e.through;
    const text = e.text.replace(/\s+/g, ' ');
    lines.push('', `## ${e.kind} through ${through ?? 'archive'}`,
      `- ${e.kind === 'pattern' ? '[unverified] ' : ''}${text} · evidence ${e.evidence.join(' ')}`
        + (e.closes.length ? ` · closes ${e.closes.join(' ')}` : '') + stateSuffix(e.state));
  }
  return lines.join('\n') + '\n';
}

export function fileSleep(wt: string, days: readonly SleepDay[]): void {
  for (const d of days) {
    const out = join(wt, report(d.day));
    const text = renderJournal(d, JSON.parse(readFileSync(out, 'utf8')));
    const path = join(wt, journal(d.day));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    rmSync(out);
    rmSync(join(wt, input(d.day)));
  }
}
