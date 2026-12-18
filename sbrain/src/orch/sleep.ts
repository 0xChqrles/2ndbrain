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
import { idsOf, ReportError, zodIssues, type ReportProblem } from './reports.js';

export interface SleepDay {
  day: string;
  hash: string;
  rows: Experience[];
}

const journal = (day: string) => `journal/${day.slice(0, 4)}/${day}.md`;
const report = (day: string) => `.sleep-${day}.json`;
const input = (day: string) => `.sbrain/sleep/${day}.jsonl`;
const WATERMARKS = '.sbrain/watermarks.json';
const KINDS = ['observation', 'situation', 'pattern', 'summary'] as const;
const blank = (v: unknown): v is null | undefined | '' => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
/** D-422: what kind of statement this is, for the dated view (gate/state.ts). `against` is read on its own (idsOf). */
const stateSchema = z.object({
  nature: z.enum(NATURES),
  subject: z.string().trim().min(1),
  by: z.string().trim().min(1).nullish(),
  about: z.string().trim().min(1).nullish(),
  waits: z.string().trim().min(1).nullish(),
});

interface Entry {
  kind: typeof KINDS[number];
  text: string;
  through: string | null;
  evidence: string[];
  closes: string[];
  state: (z.infer<typeof stateSchema> & { against: string[] }) | null;
}

/** On the cited line itself: forget redacts by line, so the mark goes with the text it qualifies. */
function stateSuffix(s: Entry['state']): string {
  if (!s) return '';
  const mark: StateMark = { nature: s.nature, subject: s.subject, ...(s.by ? { by: s.by } : {}), ...(s.about ? { about: s.about } : {}),
    ...(s.waits ? { waits: s.waits } : {}), ...(s.against.length ? { against: s.against } : {}) };
  return ` · state ${JSON.stringify(mark)}`;
}

/**
 * A day's report read without throwing (D-442): the entries code can file, settled, and every problem in plain words.
 * An entry that is not an object, has no known kind, no text or no evidence id of the day's input is left out; ids of
 * evidence outside the day's input are dropped; `closes` and `state.against` keep their ids, which may name earlier
 * days (a situation is closed by its first evidence id); `through: "open"` makes a non-situation the situation it asks
 * to be (the only kind that stays open and can be closed); a `through` before the day, or not a date, is the archive
 * it amounts to (visibility starts the day after); an unreadable state is left out of its entry. `entries` is null when
 * the day cannot be filed: not a JSON array, or no summary for a day with records.
 */
export function readSleepReport({ day, rows }: SleepDay, data: unknown): { entries: Entry[] | null; problems: ReportProblem[] } {
  const file = report(day);
  const label = `the sleep report of ${day}`;
  const problems: ReportProblem[] = [];
  const note = (entry: number | null, problem: string, settled: string): void => { problems.push({ file, label, entry, problem, settled }); };
  if (!Array.isArray(data)) {
    note(null, 'the report is not a JSON array of entries', 'the day was not filed; it waits for the next night');
    return { entries: null, problems };
  }
  const known = new Map(rows.map((r) => [r.id.toLowerCase(), r.id]));
  const entries: Entry[] = [];
  data.forEach((raw: unknown, i) => {
    const n = i + 1;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return note(n, 'the entry is not an object', 'left out');
    const o = raw as Record<string, unknown>;
    if (!KINDS.includes(o['kind'] as Entry['kind'])) return note(n, 'kind is missing or not one of summary, observation, situation, pattern', 'left out');
    let kind = o['kind'] as Entry['kind'];
    if (typeof o['text'] !== 'string' || o['text'].trim() === '') return note(n, 'text is missing or empty', 'left out');
    let text = o['text'].replace(/\s+/g, ' ').trim();
    const ev = idsOf(o['evidence']);
    const unknown = ev.ids.filter((id) => !known.has(id));
    const evidence = ev.ids.flatMap((id) => known.get(id) ?? []);
    if (ev.other > 0) note(n, 'evidence holds something other than ids', evidence.length ? 'only its ids were kept' : 'left out');
    if (unknown.length) note(n, `evidence ${unknown.join(' ')} ${unknown.length === 1 ? 'is not an id' : 'are not ids'} of this day's input`,
      evidence.length ? 'dropped' : 'left out');
    if (!evidence.length) {
      if (ev.other === 0 && !unknown.length) note(n, 'evidence is empty', 'left out');
      return;
    }
    let through: string | null = null;
    const t = o['through'];
    if (kind !== 'summary' && !blank(t)) { // a summary is visible through the next day, whatever it says
      if (t === 'open') {
        if (kind !== 'situation') {
          note(n, `through is "open" on ${kind === 'observation' ? 'an' : 'a'} ${kind}: only a situation stays open`, 'filed as a situation, open until an entry closes it');
          if (kind === 'pattern') text = `[unverified] ${text}`;
          kind = 'situation';
        }
        through = 'open';
      } else if (typeof t === 'string' && z.iso.date().safeParse(t).success) {
        if (t < day) note(n, `through ${t} is before the day`, 'archived');
        else through = t;
      } else note(n, 'through is not a date (YYYY-MM-DD), "open" or null', 'archived');
    }
    const cl = idsOf(o['closes']);
    if (cl.other > 0) note(n, 'closes holds something other than ids', cl.ids.length ? 'only its ids were kept' : 'left out of the entry');
    let state: Entry['state'] = null;
    if (!blank(o['state'])) {
      const s = o['state'];
      const fields = s !== null && typeof s === 'object' && !Array.isArray(s) ? Object.fromEntries(Object.entries(s)
        .filter(([, v]) => !blank(v))) as Record<string, unknown> : s;
      const parsed = stateSchema.safeParse(fields);
      if (!parsed.success) note(n, `state is not readable (${zodIssues(parsed.error)})`, 'filed without its state');
      else {
        const ag = idsOf((fields as Record<string, unknown>)['against']);
        if (ag.other > 0) note(n, 'state.against holds something other than ids', ag.ids.length ? 'only its ids were kept' : 'left out of the state');
        state = { ...parsed.data, against: ag.ids };
      }
    }
    entries.push({ kind, text, through, evidence, closes: cl.ids, state });
  });
  if (rows.length && !entries.some((e) => e.kind === 'summary')) {
    note(null, 'no summary entry with evidence of the day is left', 'the day was not filed; it waits for the next night');
    return { entries: null, problems };
  }
  return { entries, problems };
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

/** The days a night could not file (D-442), as the root's watermark names them (`unfiled`). */
export function unfiledDays(json: string | undefined): string[] {
  try {
    const v = (JSON.parse(json ?? '{}') as { root?: { unfiled?: unknown } } | null)?.root?.unfiled;
    return Array.isArray(v) ? v.filter((d): d is string => typeof d === 'string' && z.iso.date().safeParse(d).success) : [];
  } catch {
    return [];
  }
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
  // A day an earlier night could not file is taken again, however long ago its records arrived (D-442).
  const unfiled = unfiledDays((await readBlobs(dir, rev, [WATERMARKS])).get(WATERMARKS));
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
      UNION ALL SELECT d::date FROM unnest(${[...redacted, ...unfiled]}::text[]) AS d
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

/** A day's report file as readSleepReport reads it; a missing or unparseable file is a problem of its own. */
function readFile(wt: string, d: SleepDay): ReturnType<typeof readSleepReport> {
  const file = report(d.day);
  const fail = (problem: string) => ({ entries: null, problems: [{ file, label: `the sleep report of ${d.day}`, entry: null, problem,
    settled: 'the day was not filed; it waits for the next night' }] });
  let text: string;
  try {
    text = readFileSync(join(wt, file), 'utf8');
  } catch {
    return fail('the report is missing');
  }
  try {
    return readSleepReport(d, JSON.parse(text));
  } catch {
    return fail('the report is not valid JSON');
  }
}

/** Every problem of the days' reports, nothing written (D-442). */
export function sleepProblems(wt: string, days: readonly SleepDay[]): ReportProblem[] {
  return days.flatMap((d) => readFile(wt, d).problems);
}

/** A day's journal page from its report, settled (readSleepReport); a day that cannot be filed throws its problems. */
export function renderJournal(d: SleepDay, data: unknown): string {
  const { entries, problems } = readSleepReport(d, data);
  if (!entries) throw new ReportError(`sleep: ${d.day}: ${problems.filter((p) => p.entry === null).map((p) => p.problem).join('; ')}`);
  return renderEntries(d, entries);
}

function renderEntries({ day, hash }: SleepDay, entries: readonly Entry[]): string {
  const lines = [`# ${day}`, `<!-- sleep ${hash} -->`];
  for (const e of entries) {
    const through = e.kind === 'summary' ? shiftDay(day, 1) : e.through;
    lines.push('', `## ${e.kind} through ${through ?? 'archive'}`,
      `- ${e.kind === 'pattern' ? '[unverified] ' : ''}${e.text} · evidence ${e.evidence.join(' ')}`
        + (e.closes.length ? ` · closes ${e.closes.join(' ')}` : '') + stateSuffix(e.state));
  }
  return lines.join('\n') + '\n';
}

/**
 * Files each day whose report can be filed, settled per entry (D-442), and removes every report and input. A day that
 * cannot be filed keeps its journal page as it was and is returned in `unfiled`: the root's watermark names it, so the
 * next night takes it again (pendingSleep). `problems`: what code settled, for "To check".
 */
export function fileSleep(wt: string, days: readonly SleepDay[]): { filed: string[]; unfiled: string[]; problems: ReportProblem[] } {
  const out = { filed: [] as string[], unfiled: [] as string[], problems: [] as ReportProblem[] };
  for (const d of days) {
    const r = readFile(wt, d);
    out.problems.push(...r.problems);
    if (r.entries) {
      const path = join(wt, journal(d.day));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, renderEntries(d, r.entries));
      out.filed.push(d.day);
    } else out.unfiled.push(d.day);
    rmSync(join(wt, report(d.day)), { force: true });
    rmSync(join(wt, input(d.day)), { force: true });
  }
  return out;
}
