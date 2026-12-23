// D-392. One opt-in historical synthesis followed by a review of each completed
// local month. Consumption and the progress marker are in the same Git merge.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Db, Sql } from '../core/db.js';
import { JOURNAL } from './day.js';
import { correctionGuidance, memoryLanguage, privateMatters } from './memory-language.js';
import { DeferJobError, enqueue } from './jobs.js';
import { gitOrThrow, readBlobs } from './knowledge.js';
import { idsOf, ReportError, type ReportProblem } from './reports.js';

export const INITIAL_KEY = 'retrospective:initial';
export type ReviewKind = 'initial' | 'monthly';
export interface Review { kind: ReviewKind; period: string; date: string; journals: string[] }

export async function reviewStatus(sql: Db) {
  const [job] = await sql<{ status: string; kind: string; date: string; total: number; read: number }[]>`
    SELECT status, payload->>'retrospective' AS kind, payload->>'date' AS date,
      (SELECT count(*)::int FROM event_stages WHERE stage='retrospective_input') AS total,
      (SELECT count(*)::int FROM event_stages WHERE stage='retrospective_read') AS read
    FROM jobs WHERE task='curator' AND payload ? 'retrospective' ORDER BY id DESC LIMIT 1`;
  return job;
}

export async function awaitingInitial(sql: Db) {
  const [j] = await sql`SELECT status FROM jobs WHERE job_key=${INITIAL_KEY} ORDER BY id DESC LIMIT 1`;
  return !!j && j['status'] !== 'done';
}

/** Revisit only pre-synthesis reads and already-routed conversations that never
 * had a historical pass. New imports keep their original jobs, asks and provenance. */
export async function scheduleRetrospective(sql: Sql, date: string, dryRun = false) {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${INITIAL_KEY}))`;
    const [existing] = await tx`SELECT status FROM jobs WHERE job_key=${INITIAL_KEY} ORDER BY id DESC LIMIT 1`;
    if (existing && existing['status'] !== 'failed') return { status: String(existing['status']), revisit: 0, sources: 0 };
    const plan = await tx<{ source: string; events: string[] }[]>`
      SELECT e.source_id AS source, array_agg(e.id::text) AS events
      FROM events e JOIN sources s ON s.id=e.source_id
      JOIN event_stages r ON r.event_id=e.id AND r.stage='route'
      JOIN event_stages n ON n.event_id=e.id AND n.stage='normalize'
      LEFT JOIN event_stages a ON a.event_id=e.id AND a.stage='absorb'
      WHERE e.erased_at IS NULL AND e.text IS NOT NULL AND e.text <> ''
        AND ((r.result->>'next'='absorb' AND a.result->>'run' IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM runs u WHERE u.trigger_kind='absorb'
                AND u.trigger_ref::text=a.result->>'run' AND u.context_manifest->>'synthesis'='true'))
          OR r.result->>'next' IN ('qread','edited','owner_outbound','own_echo','calendar'))
        AND (s.connector <> 'bear' OR coalesce(n.result->'document'->>'location','') <> 'trash')
        AND NOT EXISTS (SELECT 1 FROM events v WHERE v.source_id=e.source_id AND v.object_key=e.object_key
          AND v.object_version>e.object_version)
        AND NOT EXISTS (SELECT 1 FROM event_stages x WHERE x.event_id=e.id AND x.stage='retrospective_read')
      GROUP BY e.source_id`;
    if (!dryRun) {
      for (const { source, events } of plan) {
        await tx`INSERT INTO event_stages(event_id,stage)
                 SELECT unnest(${events}::uuid[]),'retrospective_input' ON CONFLICT DO NOTHING`;
        await enqueue(tx, 'absorb', { source, all: true, revisit: true }, { jobKey: 'absorb:' + source + ':revisit' });
      }
      await enqueue(tx, 'curator', { root: 'root', date, retrospective: 'initial' }, { jobKey: INITIAL_KEY });
    }
    return { status: dryRun ? 'planned' : 'queued', sources: plan.length,
      revisit: plan.reduce((n, r) => n + r.events.length, 0) };
  });
}

/** Check coverage as well as jobs. A failed import or missing worker must never
 * turn into a successful review of half the archive. */
export async function waitForHistory(sql: Db) {
  const [work] = await sql`SELECT 1 FROM jobs WHERE task IN ('import','absorb')
    AND status IN ('queued','running') LIMIT 1`;
  if (work) throw new DeferJobError('retrospective: waiting for imports and extraction', 30_000);
  const [missing] = await sql`SELECT 1 FROM events e
    JOIN event_stages r ON r.event_id=e.id AND r.stage IN ('route','retrospective_input')
    WHERE e.erased_at IS NULL AND (
      (r.stage='retrospective_input' AND NOT EXISTS
        (SELECT 1 FROM event_stages a WHERE a.event_id=e.id AND a.stage='retrospective_read'))
      OR (r.stage='route' AND r.result->>'next'='absorb' AND NOT EXISTS
        (SELECT 1 FROM event_stages a WHERE a.event_id=e.id AND a.stage='absorb')))
    LIMIT 1`;
  const [failed] = await sql`SELECT 1 FROM jobs j WHERE j.task IN ('import','absorb') AND j.status='failed'
    AND NOT EXISTS (SELECT 1 FROM jobs k WHERE k.job_key=j.job_key AND k.id>j.id AND k.status='done') LIMIT 1`;
  if (failed || missing) throw new DeferJobError('retrospective: history incomplete, inspect absorb status', 60_000);
}

const markSchema = z.object({ period: z.string(), date: z.iso.date() });
export async function lastReview(dir: string, rev: string) {
  const file = '.sbrain/watermarks.json';
  const json = (await readBlobs(dir, rev, [file])).get(file) ?? '{}';
  return markSchema.safeParse(JSON.parse(json)?.retrospective).data;
}

export function nextMonth(last: { period: string; date: string }, today: string): string | null {
  const period = last.period === 'initial' ? last.date.slice(0, 7) : last.period;
  if (period >= today.slice(0, 7)) return null;
  if (last.period === 'initial') return period;
  const d = new Date(period + '-01T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + 1);
  const next = d.toISOString().slice(0, 7);
  return next < today.slice(0, 7) ? next : null;
}

export async function planReview(dir: string, rev: string, kind: ReviewKind, date: string, today: string): Promise<Review | null> {
  const last = await lastReview(dir, rev);
  const period = kind === 'initial' ? 'initial' : date.slice(0, 7);
  if (kind === 'initial' ? !!last : !last || nextMonth(last, today) !== period) return null;
  const files = await gitOrThrow(dir, ['ls-tree', '-r', '-z', '--name-only', rev, '--', 'journal/'], 'list review journals');
  const journals = files.toString().split('\0').filter((path) => {
    const day = JOURNAL.exec(path)?.[1];
    return !!day && day < today && (kind === 'initial' || day.startsWith(period));
  }).sort();
  return { kind, period, date: today, journals };
}

export function reviewPrompt(review: Review) {
  return [
    review.kind === 'initial' ? 'Initial retrospective across the entire imported history.' : 'Monthly retrospective for ' + review.period + '.',
    memoryLanguage, privateMatters, correctionGuidance,
    'Read the grouped candidates, the source notes in .sbrain/review.json, existing profiles and owner corrections.',
    'Read the listed journals and prior retrospectives. Use memory_get on event ids to resolve important ambiguity.',
    'Compare earlier and later evidence about decisions, changing priorities, relationships, projects and recurring habits.',
    'Pay special attention to ChatGPT. Separate the account holder from guests, questions from convictions, and AI suggestions from decisions.',
    'Check surprising patterns against independent sources. Distinguish abandoned plans from active ones. Avoid personality diagnoses.',
    'Update the appropriate standing files. Keep identity concise, merge supported cross-app relationships and preserve corrections.',
    'Write .retrospective.json as an object with a findings array. Each finding has text, evidence (original event or message UUIDs)',
    'and inferred (boolean). Report what changed, when and how it should change future assistance. Empty findings are valid if nothing is supported.',
    'Code archives this report. Send nothing, create no tasks and leave the historical journals intact.',
  ].join('\n');
}

export async function prepareReview(sql: Db, wt: string, review: Review) {
  const sources = await sql`SELECT s.id, s.connector, s.note, count(*)::int AS records,
    min(e.occurred_at) AS earliest, max(e.occurred_at) AS latest FROM events e JOIN sources s ON s.id=e.source_id
    WHERE e.erased_at IS NULL GROUP BY s.id ORDER BY s.id`;
  const dialogues = review.kind === 'initial' ? await sql`SELECT id, at, author, text FROM messages ORDER BY at,id` : [];
  writeFileSync(join(wt, '.sbrain/review.json'), JSON.stringify({ ...review, sources, dialogues }, null, 2));
}

const REVIEW_FILE = '.retrospective.json';
const REVIEW_LABEL = 'the retrospective report';

/**
 * The retrospective's report read without throwing (D-442): the findings code can file and every problem. A finding
 * with no text is left out; evidence that is not an event or message sbrain holds (unerased) is dropped (a finding left
 * with none is left out); `inferred` that is not a boolean reads as true ([unverified]). `findings` is null when the
 * report is missing, unparseable or not an object with a findings array: the review cannot be filed.
 */
export async function readReview(sql: Db, wt: string): Promise<{ findings: { text: string; evidence: string[]; inferred: boolean }[] | null;
  problems: ReportProblem[] }> {
  const problems: ReportProblem[] = [];
  const note = (entry: number | null, problem: string, settled: string): void => {
    problems.push({ file: REVIEW_FILE, label: REVIEW_LABEL, entry, problem, settled });
  };
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(join(wt, REVIEW_FILE), 'utf8'));
  } catch (e) {
    note(null, (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'the report is missing' : 'the report is not valid JSON', 'the review was not filed');
    return { findings: null, problems };
  }
  const raw = data !== null && typeof data === 'object' ? (data as { findings?: unknown }).findings : undefined;
  if (!Array.isArray(raw)) {
    note(null, 'the report is not an object with a findings array', 'the review was not filed');
    return { findings: null, problems };
  }
  const all = [...new Set(raw.flatMap((f: unknown) => f !== null && typeof f === 'object' ? idsOf((f as { evidence?: unknown }).evidence).ids : []))];
  const known = new Set(all.length === 0 ? [] : (await sql<{ id: string }[]>`
    SELECT id::text FROM events WHERE id=ANY(${all}::uuid[]) AND erased_at IS NULL
    UNION SELECT id::text FROM messages WHERE id=ANY(${all}::uuid[])`).map((r) => r.id.toLowerCase()));
  const findings: { text: string; evidence: string[]; inferred: boolean }[] = [];
  raw.forEach((f: unknown, i) => {
    const n = i + 1;
    if (f === null || typeof f !== 'object' || Array.isArray(f)) return note(n, 'the finding is not an object', 'left out');
    const o = f as Record<string, unknown>;
    if (typeof o['text'] !== 'string' || o['text'].trim() === '') return note(n, 'text is missing or empty', 'left out');
    const ev = idsOf(o['evidence']);
    const evidence = ev.ids.filter((id) => known.has(id));
    const unknown = ev.ids.filter((id) => !known.has(id));
    if (ev.other > 0) note(n, 'evidence holds something other than ids', evidence.length ? 'only its ids were kept' : 'left out');
    if (unknown.length) note(n, `evidence ${unknown.join(' ')} ${unknown.length === 1 ? 'is not the id of a record' : 'are not ids of records'}`
      + ' sbrain holds (unknown or erased)', evidence.length ? 'dropped' : 'left out');
    if (!evidence.length) {
      if (ev.other === 0 && !unknown.length) note(n, 'evidence is empty', 'left out');
      return;
    }
    if (typeof o['inferred'] !== 'boolean') note(n, 'inferred is not true or false', 'filed as inferred ([unverified])');
    findings.push({ text: o['text'].replace(/\s+/g, ' ').trim(), evidence, inferred: o['inferred'] !== false });
  });
  return { findings, problems };
}

/** Files the review's findings, settled per finding; what code settled is returned for "To check". */
export async function finishReview(sql: Db, wt: string, review: Review): Promise<ReportProblem[]> {
  const { findings, problems } = await readReview(sql, wt);
  if (!findings) throw new ReportError(`retrospective: ${problems.map((p) => p.problem).join('; ')}`);
  const lines = ['# Rétrospective · ' + review.period, 'Bilan du ' + review.date];
  for (const f of findings) {
    lines.push('- ' + (f.inferred ? '[unverified] ' : '') + f.text + ' · evidence ' + f.evidence.join(' '));
  }
  if (!findings.length) lines.push('Aucun élément nouveau suffisamment étayé.');
  const folder = join(wt, 'archive/retrospectives');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, review.period + '.md'), lines.join('\n\n') + '\n');
  rmSync(join(wt, REVIEW_FILE));
  rmSync(join(wt, '.sbrain/review.json'));
  return problems;
}
