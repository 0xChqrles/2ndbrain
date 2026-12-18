// The reports a curator session writes for code to file (sleep, the retrospective, relationships; D-442). Code reads
// each one without throwing and lists every problem in plain words. The session gets the list back in a turn of its
// own to correct those reports, as long as the count goes down. Whatever is still wrong is settled per entry by code
// and listed under "To check". A problem names a file, an entry and a field, never memory text (an entry left out is
// not quoted: what failed validation is never committed), so it can also be stored and logged as counts.
import { z } from 'zod';

export interface ReportProblem {
  /** The report, relative to the worktree (`.sleep-2026-12-09.json`). */
  file: string;
  /** What the report is for, in the "To check" line ("the sleep report of 2026-12-09"). */
  label: string;
  /** 1-based, null for the report as a whole. */
  entry: number | null;
  /** What is wrong, for the session. */
  problem: string;
  /** What code does with it if it stays, for "To check". */
  settled: string;
}

/** A failure whose message names only files, entries and fields, never memory text: runs.error keeps it whole. */
export class ReportError extends Error {
  override name = 'ReportError';
}

const uuid = z.uuid();
const isId = (x: unknown): x is string => typeof x === 'string' && uuid.safeParse(x).success;

/**
 * The ids of a list, or of one id where a list goes (unambiguous: not a problem), lower case, each once; `other`: how
 * many items were not ids. Absent or null: none.
 */
export function idsOf(v: unknown): { ids: string[]; other: number } {
  if (v === null || v === undefined) return { ids: [], other: 0 };
  const items = Array.isArray(v) ? v : [v];
  const ids = items.filter(isId).map((x) => x.toLowerCase());
  return { ids: [...new Set(ids)], other: items.length - items.filter(isId).length };
}

/** The follow-up turn: only these reports, corrected in place. */
export function repairPrompt(problems: readonly ReportProblem[]): string {
  return [
    `Code checked the reports you wrote and found ${problems.length} problem${problems.length === 1 ? '' : 's'}.`,
    'Correct only these reports, in place and in the same format. Change nothing else. An entry you cannot support',
    'with ids of its input: remove it.',
    ...problems.map((p) => `- ${p.file}${p.entry === null ? '' : `, entry ${p.entry}`}: ${p.problem}.`),
  ].join('\n');
}

/** One dated "To check" line per report: each problem left and what code did with it. */
export function problemLines(problems: readonly ReportProblem[], date: string): string[] {
  const by = new Map<string, ReportProblem[]>();
  for (const p of problems) by.set(p.label, [...(by.get(p.label) ?? []), p]);
  return [...by].map(([label, ps]) => `- ${date}: code settled ${label}: ${ps.map((p) =>
    `${p.entry === null ? '' : `entry ${p.entry}: `}${p.problem} (${p.settled})`).join('; ')}.`);
}

/** A ZodError's issues by field: a path segment that is not a plain field name (a key of the input) reads `?`. */
export function zodIssues(e: z.ZodError): string {
  return e.issues.map((i) => `${i.path.map((p) => typeof p === 'number' ? String(p)
    : typeof p === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(p) ? p : '?').join('.') || 'value'}: `
    + (i.code === 'unrecognized_keys' ? 'unrecognized key' : i.message)).join(', ');
}

/**
 * What runs.error keeps of a failure (D-442): the whole message of a ReportError, a ZodError's issues by field (no
 * value of the input), else only the error's name, since another message may quote memory text.
 */
export function failureReason(err: unknown): string {
  if (err instanceof ReportError) return `${err.name}: ${err.message}`.slice(0, 500);
  if (err instanceof z.ZodError) return `ZodError: ${zodIssues(err)}`.slice(0, 500);
  return err instanceof Error ? err.name : 'Error';
}
