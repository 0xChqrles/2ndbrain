// The knowledge curator (MEMORY.md §8.5; ORGANIZATION §4.2; plan step 4b C1–C4; D-346): each owner-local night, one
// agent session per root of knowledge/ (the root, each project) that has notes past its watermark merges them into the
// memory files (MEMORY.md or PROJECT.md, people/, topics/, USER.md, STYLE.md) with small edits, in a git worktree of
// its own. Code commits, merges and moves the watermark; the session only edits files. The root's run also gets the
// owner's own messages of the day and the day's lessons of the owner's draft reviews (send_lessons, D-353: Writer draft
// vs the owner's text, Redo feedback, Drops) to refine STYLE.md and the people/ files.
//
//   curatorTick     orch's timer (serve: every minute): from `curator_time` (default 03:30 owner-local) for
//                   CURATOR_WINDOW_MS, one `curator` job per root with a note past its watermark (the root also for an
//                   item in inbox/ or days awaiting sleep, D-357, D-388), once per night (`curator:<root>:<date>`); a root with nothing new gets no job
//   curatorStage    the job: notes, inbox and sleep at HEAD (the base). The session (agent
//                   `curator`, trigger a UUID of `<root>@<base>`) runs in `<dataDir>/curator/<root>` on branch `curator/<root>`,
//                   made fresh at the base. After it, code puts SOUL.md and .sbrain/ back as they were, measures the
//                   edits (C4: the tool names and `git diff --numstat` go into the run's manifest; a file that lost most
//                   of its lines is listed under "To check"), and commits the worktree. Then, one commit at a time with
//                   the commit queue: the main checkout's pending edits are committed (shell edits, N2), the branch is
//                   merged and the watermark (`.sbrain/watermarks.json`, the base) is written into the merge commit
//                   (C1), so it never passes an unmerged note. A conflict aborts the merge and the run is made again
//                   once on the new HEAD; a second conflict leaves the watermark, the notes wait for the next night and
//                   a line goes under "To check" (C3)
//   long lists      before the session each citation list of more than 5 ids reads as a short reference, and every list
//                   is whole again before anything parses evidence or commits (compactWorktree, expandWorktree; a
//                   reference a report took in its text, expandStrays; D-436)
//   reports         the sleep, retrospective and relationships reports are read without throwing; their problems go back
//                   to the same session (resumed) while a turn lowers their count, then code settles the rest per entry,
//                   under "To check"; a day it cannot file waits for the next night in the root's watermark (D-442)
//   mergeWorktree   the merge, shared with the absorb pass (orch/absorb.ts, D-349), which names its own crash point
//   inbox/          the owner's drop folder (D-357): the root's run files each item into the memory files and deletes it
//                   (README.md stays, put back by code). The owner's own content (inbox items, the files the owner's
//                   commits changed since the watermark, listed in the prompt) is the owner's word: confirmed, reshaped
//                   at most, never reverted or "corrected".
//
// Crashes and halts (C2): a run that did not finish is dropped with its worktree and made again from the watermark (its
// effects are confined to the worktree). A run that finished has its edits committed on its branch: a restart before the
// merge merges that branch (the run's stored tip), and a restart after it finds no note past the new watermark.

import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { crashPoint, type CrashPoint } from '../core/crash.js';
import { compactTree, expandStray, expandTree, holdsKey, mayHoldRef, type LostRef, type Refs } from '../core/evidence.js';
import type { Db, Sql } from '../core/db.js';
import { sha256, type JsonObject } from '../core/hash.js';
import { uuidOf } from '../gate/drafts.js';
import { isHalted } from '../gate/gateway.js';
import { EXPORT_CONNECTORS } from '../gate/sources.js';
import { isClaudeLane } from '../core/lanes.js';
import { SESSION_IDLE_MS } from '../harness/driver.js';
import { awaitingInitial, finishReview, lastReview, nextMonth, planReview, prepareReview, readReview, reviewPrompt, waitForHistory,
  type Review, type ReviewKind } from './retrospective.js';
import { readPairs } from './relationships.js';
import { problemLines, repairPrompt, type ReportProblem } from './reports.js';
import { memoryLanguage, privateMatters } from './memory-language.js';
import { neonReview } from './neon-review.js';
import { prepareSynthesis, finishSynthesis, pendingObservations, synthesisPrompt } from './synthesis.js';
import { fileSleep, pendingSleep, prepareSleep, sleepProblems, sleepPrompt, type SleepDay } from './sleep.js';
import { localParts, zonedTime } from './deadline.js';
import { DeferJobError, enqueue, PermanentJobError } from './jobs.js';
import { abortStaleMerge, COMMIT_IDENTITY, commitPaths, git, gitOrThrow, gitRun, indexable, lockError, readBlobs, reindex, serialized,
  withToCheck } from './knowledge.js';
import { ownerConversationDomain } from './ownerturn.js';
import { localDate, localTime, noteRe, watermark } from './pack.js';
import type { AgentRunPort } from './ports.js';
import { loadOwnerSettings, runStep, type OrchDeps, type StepPick } from './support.js';

/** The curator's agent (system/agents/curator.md). */
export const CURATOR_AGENT = 'curator';
/** Its route: Opus at high effort (system/models.yaml). */
export const CURATOR_PICK = { route: 'curator' } as const satisfies StepPick;
export const DEFAULT_CURATOR_TIME = '03:30';
/** How long after `curator_time` the tick still starts a night's run [ASSUMPTION: two hours, so it stays a night job]. */
export const CURATOR_WINDOW_MS = 2 * 3_600_000;
const WATERMARKS = '.sbrain/watermarks.json';
const SHA_RE = /^[0-9a-f]{40,64}$/;
const ROOT_RE = /^(?:root|projects\/[a-z0-9][a-z0-9_-]{0,31})$/;
const PROJECT_INDEX_RE = /^projects\/([a-z0-9][a-z0-9_-]{0,31})\/PROJECT\.md$/;
/** The owner's drop folder (D-357) and its README, which stays. */
const INBOX = 'inbox/';
const INBOX_README = 'inbox/README.md';
/** The owner's clarifications of the memory, committed by sbrain on the owner's word: the owner's content (D-357). */
const OWNER_NOTE_RE = /^archive\/owner-[^/]+\.md$/;
/** The author email of every commit sbrain and its agents make; any other author is the owner (D-357). */
const SBRAIN_EMAIL = 'sbrain@localhost';
/** A file with at least this many lines at the base that lost more than half of them was rewritten (C4) [ASSUMPTION]. */
const REWRITE_MIN_LINES = 10;

/** A root of knowledge/: `root` (MEMORY.md and the root notes) or `projects/<slug>`. */
export function isCuratorRoot(s: string): boolean {
  return ROOT_RE.test(s);
}

const scopeOf = (root: string): string => (root === 'root' ? '' : `${root}/`);
/** The root's index: MEMORY.md, or the project's PROJECT.md. */
export const indexOf = (root: string): string => (root === 'root' ? 'MEMORY.md' : `${root}/PROJECT.md`);
const nameOf = (root: string): string => root.replaceAll('/', '-');
/** The curator's branch for a root. */
export const branchOf = (root: string): string => `curator/${nameOf(root)}`;

export async function revParse(dir: string, rev: string): Promise<string | null> {
  const out = (await git(dir, ['rev-parse', '--verify', '-q', `${rev}^{commit}`]))?.toString('utf8').trim() ?? '';
  return SHA_RE.test(out) ? out : null;
}

const list = (b: Buffer | null): string[] => (b === null ? [] : b.toString('utf8').split('\0').filter((p) => p !== ''));

/** The root's notes at `rev` that are past its watermark there (all of them without one), sorted; and the watermark. */
export async function pendingNotes(dir: string, rev: string, root: string): Promise<{ watermark: string | null; notes: string[] }> {
  const scope = scopeOf(root);
  const wm = watermark((await readBlobs(dir, rev, [WATERMARKS])).get(WATERMARKS), root);
  const re = noteRe(scope);
  const notes = list(await git(dir, ['ls-tree', '-r', '-z', '--name-only', rev, '--', `${scope}notes/`])).filter((p) => re.test(p));
  // A watermark git no longer knows: every note is past it (as orch/pack.ts reads it).
  const merged = new Set(wm === null ? [] : list(await git(dir, ['ls-tree', '-r', '-z', '--name-only', wm, '--', `${scope}notes/`])));
  return { watermark: wm, notes: notes.filter((p) => !merged.has(p)).sort() };
}

/** The items in inbox/ at `rev` (README.md aside), sorted (D-357). */
export async function inboxItems(dir: string, rev: string): Promise<string[]> {
  return list(await git(dir, ['ls-tree', '-r', '-z', '--name-only', rev, '--', INBOX])).filter((p) => p !== INBOX_README).sort();
}

/**
 * The files under the root's scope that the owner's own commits (any author but sbrain) changed between the watermark and
 * `rev`, sorted; none without a watermark (D-357).
 */
export async function ownerEdits(dir: string, watermark: string | null, rev: string, root: string): Promise<string[]> {
  if (watermark === null) return [];
  const out = await git(dir, ['-c', 'core.quotePath=false', 'log', '--no-merges', '--format=%x1e%ae', '--name-only', `${watermark}..${rev}`,
    '--', root === 'root' ? '.' : `${root}/`]);
  if (out === null) return [];
  const files = new Set<string>();
  for (const rec of out.toString('utf8').split('\x1e')) {
    const [email = '', ...paths] = rec.split('\n');
    if (email.trim() === '' || email.trim().toLowerCase() === SBRAIN_EMAIL) continue;
    for (const p of paths) if (p.trim() !== '' && !p.startsWith('.sbrain/')) files.add(p);
  }
  return [...files].sort();
}

/** The owner's clarifications at `rev` (`archive/owner-*.md`), sorted: corrections filed under sbrain's own identity. */
export async function ownerClarifications(dir: string, rev: string): Promise<string[]> {
  return list(await git(dir, ['ls-tree', '-z', '--name-only', rev, '--', 'archive/'])).filter((p) => OWNER_NOTE_RE.test(p)).sort();
}

/** The roots at `rev`: the root, then every project with a PROJECT.md. */
async function rootsAt(dir: string, rev: string): Promise<string[]> {
  const projects = list(await git(dir, ['ls-tree', '-r', '-z', '--name-only', rev, '--', 'projects/']))
    .flatMap((p) => PROJECT_INDEX_RE.exec(p)?.[1] ?? []).sort();
  return ['root', ...projects.map((s) => `projects/${s}`)];
}

function timeOf(v: unknown): { h: number; m: number } {
  const m = typeof v === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v) : null;
  return m ? { h: Number(m[1]), m: Number(m[2]) } : { h: 3, m: 30 };
}

/** The `curator` job's payload: the root and the owner-local date of the night. */
export interface CuratorJob extends JsonObject {
  root: string;
  retrospective?: ReviewKind;
  date: string;
}

/**
 * orch's timer (see the header): the jobs of tonight's runs, once per root and night with pending work.
 * Returns the roots it enqueued.
 */
export async function curatorTick(deps: Pick<OrchDeps, 'sql' | 'gate' | 'now' | 'knowledgeDir'>): Promise<string[]> {
  const dir = deps.knowledgeDir;
  if (!dir || !existsSync(join(dir, '.git'))) return [];
  const now = deps.now();
  const timeZone = (await loadOwnerSettings(deps.sql, deps)).timeZone;
  const [setting] = await deps.sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'curator_time'`;
  const t = timeOf(setting?.value);
  const l = localParts(now, timeZone);
  const at = zonedTime({ y: l.y, m: l.m, d: l.d }, t.h, t.m, timeZone).getTime();
  if (now.getTime() < at || now.getTime() >= at + CURATOR_WINDOW_MS) return [];
  const head = await revParse(dir, 'HEAD');
  if (head === null) return [];
  const date = localDate(now, timeZone);
  const out: string[] = [];
  for (const root of await rootsAt(dir, head)) {
    const key = `curator:${root}:${date}`;
    const [seen] = await deps.sql`SELECT 1 FROM jobs WHERE task = 'curator' AND job_key = ${key} LIMIT 1`;
    if (seen) continue;
    // A postponed root job will include the missed nights. Never share its worktree with a second job. A retrospective
    // has a worktree and branch of its own (workspace 'retrospective') and merges one at a time with sleep: a queued one,
    // deferring for its lane, never holds the night's sleep back (D-433).
    const [pending] = await deps.sql`SELECT 1 FROM jobs WHERE task='curator' AND payload->>'root'=${root}
      AND NOT (payload ? 'retrospective') AND status IN ('queued','running') LIMIT 1`;
    if (pending) continue;
    if ((await pendingNotes(dir, head, root)).notes.length === 0 && (root !== 'root' ||
      ((await inboxItems(dir, head)).length === 0 && !(await pendingObservations(dir, head)).length && (await pendingSleep(deps.sql, dir, head, date, timeZone)).length === 0))) continue;
    if (await enqueue(deps.sql, 'curator', { root, date } satisfies CuratorJob, { jobKey: key })) out.push(root);
  }
  // Nightly sleep gets first use of the root. A missed month is caught up in order.
  const last = await lastReview(dir, head);
  const period = last && nextMonth(last, date);
  if (period) {
    const [busy] = await deps.sql`SELECT 1 FROM jobs WHERE task='curator' AND payload->>'root'='root'
      AND status IN ('queued','running') LIMIT 1`;
    const key = 'retrospective:' + period;
    const [attempted] = await deps.sql`SELECT 1 FROM jobs WHERE job_key=${key} AND status='failed'
      AND payload->>'scheduled'=${date} LIMIT 1`;
    if (!busy && !attempted && await enqueue(deps.sql, 'curator',
      { root: 'root', date: period + '-01', retrospective: 'monthly', scheduled: date }, { jobKey: key })) out.push('root');
  }
  return out;
}

/** What `sbrain absorb sleep` did: queued a root job, moved the queued one to now, or found one running. */
export interface SleepNow { status: 'queued' | 'advanced' | 'running'; key: string }

/**
 * `sbrain absorb sleep` (D-433): the root's sleep now, not at tonight's curator_time. Only a job is written: serve's
 * runner claims it like the night's, so it is safe while serve runs. A root job already pending (a postponed night) is
 * the catch-up: its run_at moves to now, never a second job on its worktree. Otherwise `curator:root:<today>` is
 * queued; it files every day before today, and tonight's tick, finding the key, adds none.
 */
export async function sleepNow(sql: Sql, now: Date, timeZone: string): Promise<SleepNow> {
  return sql.begin(async (tx) => {
    // Two of these at once queue one job, not two.
    await tx`SELECT pg_advisory_xact_lock(hashtext('curator:root:now'))`;
    const [p] = await tx<{ id: string; status: string; key: string | null }[]>`
      SELECT id::text, status, job_key AS key FROM jobs WHERE task = 'curator' AND payload->>'root' = 'root'
        AND NOT (payload ? 'retrospective') AND status IN ('queued', 'running') ORDER BY id LIMIT 1 FOR UPDATE`;
    if (p?.status === 'running') return { status: 'running', key: p.key ?? p.id };
    if (p) {
      await tx`UPDATE jobs SET run_at = now() WHERE id = ${p.id} AND run_at > now()`;
      return { status: 'advanced', key: p.key ?? p.id };
    }
    const date = localDate(now, timeZone);
    const key = `curator:root:${date}`;
    if (await enqueue(tx, 'curator', { root: 'root', date } satisfies CuratorJob, { jobKey: key }) === null) {
      throw new Error(`curator: ${key} could not be queued`); // pending under that key, yet not found above: never
    }
    return { status: 'queued', key };
  });
}

// ─────────────────────────────── the prompt ───────────────────────────────

export interface SentMessage {
  at: Date;
  connector: string;
  conversation: string | null;
  text: string;
}

/** The owner's own messages of the last day (for STYLE.md), oldest first. */
async function ownerSent(sql: Db, now: Date): Promise<SentMessage[]> {
  return sql<SentMessage[]>`
    SELECT e.occurred_at AS at, s.connector, coalesce(ns.result->'conversation'->>'key', e.thread_key) AS conversation, e.text
    FROM events e JOIN sources s ON s.id = e.source_id
    LEFT JOIN event_stages ns ON ns.event_id = e.id AND ns.stage = 'normalize'
    WHERE e.direction = 'out' AND e.origin = 'owner' AND e.text IS NOT NULL AND e.erased_at IS NULL
      AND e.occurred_at > ${new Date(now.getTime() - 86_400_000)} AND e.occurred_at <= ${now}
      -- the owner's chats with an assistant, imported (D-362), are not how they write to people: the absorb pass reads them
      AND s.connector <> ALL(${[...EXPORT_CONNECTORS]}::text[])
    ORDER BY e.occurred_at, e.id`;
}

/** One lesson of the owner's review of a Writer draft (send mode review, D-353): an Edit, a Redo or a Drop. */
export interface SendLesson {
  at: Date;
  kind: 'edit' | 'redo' | 'drop';
  recipient: string | null;
  conversation: string;
  brief: string;
  draft: string;
  final: string | null;
  feedback: string | null;
}

/** The lessons of the last day (send_lessons), oldest first: what the owner changed in the Writer's drafts, and why. */
async function sendLessons(sql: Db, now: Date): Promise<SendLesson[]> {
  return sql<SendLesson[]>`
    SELECT l.at, l.kind, a.name AS recipient, l.conversation, l.brief, l.draft_text AS draft, l.final_text AS final, l.feedback
    FROM send_lessons l LEFT JOIN entities a ON a.id = l.recipient_id
    WHERE l.at > ${new Date(now.getTime() - 86_400_000)} AND l.at <= ${now}
    ORDER BY l.at, l.id`;
}

/** The session's first message (pure): the notes to merge, the owner's messages and draft reviews of the day for the root, the rules. */
export function curatorPrompt(i: { root: string; date: string; timeZone: string; base: string; watermark: string | null;
  notes: readonly string[]; sent: readonly SentMessage[]; lessons?: readonly SendLesson[]; inbox?: readonly string[];
  ownerEdits?: readonly string[]; clarifications?: readonly string[]; sleep?: boolean }): string {
  const lessons = i.lessons ?? [];
  const inbox = i.inbox ?? [];
  const owned = i.ownerEdits ?? [];
  const clarified = i.clarifications ?? [];
  const index = indexOf(i.root);
  const what = i.root === 'root' ? 'the root of knowledge/ (the main agent\'s memory)' : `the project ${i.root.slice('projects/'.length)} (${i.root}/)`;
  return [
    memoryLanguage,
    privateMatters,
    `Knowledge curator run for ${what}, night of ${i.date} (${i.timeZone}).`,
    `Base commit ${i.base}; the watermark was ${i.watermark ?? 'not set (every note is new)'}.`,
    '',
    ...(i.notes.length === 0 ? ['No note to merge this night.'] : [
      `Notes to merge, oldest first (${i.notes.length}), relative to this worktree:`,
      ...i.notes.map((n) => `- ${n}`)]),
    '',
    ...(inbox.length === 0 ? [] : [
      `The owner's inbox (${inbox.length}): material the owner dropped in inbox/ for you. File what each item says into the`,
      'right places (USER.md, MEMORY.md, STYLE.md, people/, topics/, projects/<slug>/, procedures/, research/), then delete',
      'the item with the shell (rm); keep inbox/README.md. An item you cannot file stays, with a dated line under',
      '"## To check" in MEMORY.md saying why.',
      ...inbox.map((n) => `- ${n}`),
      '']),
    ...(owned.length === 0 ? [] : [
      `Files the owner edited themselves since the last run (${owned.length}): the owner's word, as written.`,
      ...owned.map((n) => `- ${n}`),
      '']),
    ...(clarified.length === 0 ? [] : [
      `The owner's clarifications (${clarified.length}): corrections the owner gave, filed by sbrain. The owner's word, as written.`,
      ...clarified.map((n) => `- ${n}`),
      '']),
    'Rules:',
    `- Merge them into ${index}${i.root === 'root' ? ', people/, topics/ and USER.md' : `, ${i.root}/`}.`,
    '- Consolidate duplicates and rewrite disorganized files when it improves clarity. Preserve owner corrections and evidence.',
    `- Keep "## Now" in ${index} current; move fronts untouched for weeks to "## Dormant"; archive superseded facts with dates.`,
    `- A contradiction you cannot settle goes under "## To check" in ${index}, one dated line each (the owner sees it in the brief).`,
    '- Keep standing knowledge selective. Project runs write only project knowledge.',
    ...(i.root === 'root' ? [
      '- life/ holds what every new conversation about the owner starts from (about_owner): me.md (who they are, what is going on,',
      '  their people, their timeline), relations.md (their loves, who cares about them, fallings-out), portraits.md (what each',
      '  person is like), gouts.md (their tastes, from their own words only) and one page per year in detail. When life/me.md',
      '  exists: rewrite its part on the present from tonight\'s evidence (take out what is over, date it), and correct in all of',
      '  them what a newer message or the owner contradicts. Add to the others only what will still matter in a year. One line per',
      '  event, said once; no citation ids; as long as the depth is real, never padded. In portraits.md the reading',
      '  comes first: how close they really are, what is going on between them now, what has changed; one angry sentence or a joke',
      '  is not a relationship, and what the owner says of their own feelings is right. Keep the owner\'s headings and wording.'] : []),
    '- Never edit SOUL.md, .sbrain/ or the notes; do not commit.',
    '- What the owner wrote (an inbox item, a file the owner edited) is the owner\'s word: take it as confirmed. You may',
    '  reshape it into the memory format; never revert it, "correct" it or drop its substance. A note that contradicts',
    '  it loses; a line under "## To check" when it matters.',
    ...(i.root === 'root' ? [
      '',
      i.sleep ? 'For STYLE.md use the messages marked owner in the sleep inputs, excluding sbrain dialogues.' :
      i.sent.length === 0 ? 'The owner sent no message of their own in the last day: leave STYLE.md as it is.'
        : `The owner's own messages of the last day (${i.sent.length}), for STYLE.md (how they write, per person and per channel):`,
      ...(i.sent.length === 0 ? [] : ['```json', JSON.stringify(i.sent.map((m) => ({ at: localTime(m.at, i.timeZone), channel: m.connector,
        conversation: m.conversation, text: m.text })), null, 2), '```']),
      ...(lessons.length === 0 ? [] : [
        '',
        `The owner's reviews of the Writer's drafts in the last day (${lessons.length}): "edit" is the Writer's draft and what the`,
        'owner sent instead, "redo" what they asked to change, "drop" a draft they did not send at all. Refine STYLE.md (how the',
        'owner writes) and the recipient\'s people/ file (how they talk to that person) from them, with small edits.',
        '```json', JSON.stringify(lessons.map((l) => ({ at: localTime(l.at, i.timeZone), kind: l.kind, to: l.recipient,
          conversation: l.conversation, brief: l.brief, draft: l.draft, ...(l.final === null ? {} : { owner_sent: l.final }),
          ...(l.feedback === null ? {} : { feedback: l.feedback }) })), null, 2), '```',
      ]),
    ] : []),
  ].join('\n');
}

// ─────────────────────────────── the worktree ───────────────────────────────

/** `<dataDir>/curator/<root>`; without a data directory, `curator/<root>` next to knowledge/. */
function worktreeDir(deps: Pick<OrchDeps, 'dataDir'>, dir: string, root: string): string {
  return join(deps.dataDir ?? dirname(resolve(dir)), 'curator', nameOf(root));
}

/** The worktree and its branch, gone (whatever is left of them). */
export async function dropWorktree(dir: string, wt: string, branch: string): Promise<void> {
  await gitRun(dir, ['worktree', 'remove', '--force', '--force', wt]);
  rmSync(wt, { recursive: true, force: true });
  await gitRun(dir, ['worktree', 'prune']);
  await gitRun(dir, ['branch', '-D', '-q', branch]);
}

export interface NumstatRow {
  path: string;
  /** null for a binary file. */
  added: number | null;
  deleted: number | null;
}

/**
 * After the session (C3, C4): SOUL.md and .sbrain/ as they were at the base, every edit staged and measured, a file that
 * lost most of its lines listed under "To check", then one commit on the branch. Returns the commit and the measures.
 */
export async function commitWorktree(wt: string, c: { root: string; base: string; date: string; notes: number; message?: string })
  : Promise<{ tip: string; numstat: NumstatRow[]; rewritten: string[] }> {
  for (const p of ['SOUL.md', '.sbrain', INBOX_README]) {
    if ((await gitRun(wt, ['cat-file', '-e', `${c.base}:${p}`])).code === 0) await gitOrThrow(wt, ['checkout', c.base, '--', p], 'restore');
    else rmSync(join(wt, p), { recursive: true, force: true });
  }
  await gitRun(wt, ['clean', '-fdq', '--', '.sbrain']);
  const stage = async (): Promise<void> => { await gitOrThrow(wt, ['add', '-A'], 'add'); };
  await stage();
  const raw = (await gitOrThrow(wt, ['diff', '--cached', '--numstat', '--no-renames', '-z', c.base], 'diff')).toString('utf8');
  const numstat: NumstatRow[] = raw.split('\0').filter((r) => r !== '').map((r) => {
    const [a = '-', d = '-', ...path] = r.split('\t');
    return { path: path.join('\t'), added: a === '-' ? null : Number(a), deleted: d === '-' ? null : Number(d) };
  });
  const before = await readBlobs(wt, c.base, numstat.filter((n) => (n.deleted ?? 0) > 0).map((n) => n.path));
  const rewritten = numstat.filter((n) => {
    const lines = before.get(n.path)?.split('\n').filter((l, i, a) => i < a.length - 1 || l !== '').length ?? 0;
    return !n.path.startsWith(INBOX) && !n.path.startsWith('.observations/') && lines >= REWRITE_MIN_LINES && (n.deleted ?? 0) * 2 > lines; // a filed inbox item is deleted
  }).map((n) => n.path);
  if (rewritten.length > 0) {
    const index = join(wt, indexOf(c.root));
    const text = existsSync(index) ? readFileSync(index, 'utf8') : '';
    mkdirSync(dirname(index), { recursive: true });
    writeFileSync(index, withToCheck(text, rewritten.map((p) => {
      const n = numstat.find((x) => x.path === p);
      return `- ${c.date}: the curator rewrote ${p} (-${n?.deleted ?? 0}/+${n?.added ?? 0} lines); check it.`;
    })));
    await stage();
  }
  await gitOrThrow(wt, [...COMMIT_IDENTITY, 'commit', '-q', '--no-verify', '--allow-empty', '-m',
    c.message ?? `curator ${c.root}: ${c.notes} note${c.notes === 1 ? '' : 's'} at ${c.base.slice(0, 12)}`], 'commit');
  const tip = await revParse(wt, 'HEAD');
  if (tip === null) throw new Error('curator: the worktree has no commit');
  return { tip, numstat, rewritten };
}

// ─────────────────────────────── long citation lists (D-436) ───────────────────────────────

/** What compactWorktree changed in a worktree, held by orch (never in the worktree), for expandWorktree to undo. */
export interface WorktreeView {
  base: string;
  refs: Refs;
  /** The compacted files as the session got them, and as they were before, by path. */
  view: Map<string, string>;
  original: Map<string, string>;
  /** Whether the view was committed on the branch (so `git diff` shows the session only its own edits). */
  committed: boolean;
}

/** The worktree's text files outside dot directories (tracked or new), by path, read as UTF-8 when that is lossless. */
function textFiles(wt: string, paths: readonly string[], keep: (text: string) => boolean): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of paths) {
    const abs = join(wt, p);
    try {
      if (!lstatSync(abs).isFile()) continue; // a link or a directory is not memory text
    } catch {
      continue; // listed, then removed
    }
    const buf = readFileSync(abs);
    if (buf.includes(0)) continue;
    const text = buf.toString('utf8');
    if (keep(text) && Buffer.from(text).equals(buf)) out.set(p, text); // invalid UTF-8 would not round-trip
  }
  return out;
}

async function worktreePaths(wt: string): Promise<string[]> {
  return list(await gitOrThrow(wt, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], 'list')).filter(indexable);
}

/**
 * Before a session that edits the worktree (D-436): every citation list of more than SHORT_LIST ids becomes its first
 * id and a reference (`<uuid> (+412 #k7f3a9c01)`), so a line of hundreds of kilobytes is short enough to read and edit.
 * The view is committed on the branch, so `git diff` shows the session its own edits only; expandWorktree undoes both.
 */
export async function compactWorktree(wt: string, base: string): Promise<WorktreeView> {
  const files = textFiles(wt, await worktreePaths(wt), (t) => t.includes(' · evidence '));
  const { files: compacted, refs, repaired } = compactTree(files);
  const view = new Map<string, string>();
  const original = new Map<string, string>();
  for (const [p, text] of compacted) {
    if (text === files.get(p)) continue;
    view.set(p, text);
    if (!repaired.has(p)) original.set(p, files.get(p)!); // a pack's form repaired in the view stays repaired
    writeFileSync(join(wt, p), text);
  }
  let committed = false;
  if (view.size > 0) {
    await gitOrThrow(wt, ['add', '-A', '--', ...view.keys()], 'add');
    await gitOrThrow(wt, [...COMMIT_IDENTITY, 'commit', '-q', '--no-verify', '-m', 'evidence view (D-436): not merged'], 'commit');
    committed = true;
  }
  return { base, refs, view, original, committed };
}

/**
 * After the session, before anything parses evidence or measures the edits (D-436): the full lists back in every file,
 * the view's commit undone (the branch at the base again, the edits in the working tree). A file the session did not
 * touch comes back byte for byte. Returns the references that could not be resolved (their first id kept).
 */
export async function expandWorktree(wt: string, v: WorktreeView): Promise<LostRef[]> {
  const files = textFiles(wt, await worktreePaths(wt), mayHoldRef);
  for (const p of v.view.keys()) if (!files.has(p) && existsSync(join(wt, p))) files.set(p, readFileSync(join(wt, p), 'utf8'));
  const { files: expanded, lost } = expandTree(files, v.refs, v.view, v.original);
  for (const [p, text] of expanded) if (text !== files.get(p)) writeFileSync(join(wt, p), text);
  if (v.committed) await gitOrThrow(wt, ['reset', '-q', '--soft', v.base], 'reset');
  return lost;
}

/**
 * The last pass before the commit (D-436): a reference that reached a file after expandWorktree, through the text of a
 * sleep entry or a retrospective finding that code wrote into journal/ or archive/, is expanded or removed.
 */
export async function expandStrays(wt: string, v: WorktreeView): Promise<LostRef[]> {
  const files = textFiles(wt, await worktreePaths(wt), holdsKey);
  const { files: expanded, lost } = expandStray(files, v.refs);
  for (const [p, text] of expanded) if (text !== files.get(p)) writeFileSync(join(wt, p), text);
  return lost;
}

const LOST_WHAT: Record<LostRef['kind'], (first: string) => string> = {
  broken: (f) => `broke a citation list${f ? ` (kept its first id, ${f})` : ''}`,
  words: (f) => `put words inside a citation list${f ? ` (the one starting ${f})` : ''}, which were removed`,
  outside: (f) => `put a citation reference outside a citation list (the list starting ${f}, written out where it stood)`,
  dropped: (f) => `dropped a citation list from a statement that kept its first id, ${f}, which other lists hold too`,
};

/** The lines for "To check" of what expandWorktree could not undo losslessly, one per file, kind and first id. */
export function lostLines(lost: readonly LostRef[], date: string, base: string): string[] {
  const seen = new Set(lost.map((l) => `${l.path}\0${l.kind}\0${l.first ?? ''}`));
  return [...seen].sort().map((k) => {
    const [path = '', kind = 'broken', first = ''] = k.split('\0');
    return `- ${date}: the curator's edit of ${path} ${LOST_WHAT[kind as LostRef['kind']](first)}; the`
      + ` full list is in the files at ${base.slice(0, 12)}. Check it.`;
  });
}

/** Lines under "To check" in the root's index of a worktree. */
function addToCheck(wt: string, root: string, lines: readonly string[]): void {
  if (lines.length === 0) return;
  const index = join(wt, indexOf(root));
  mkdirSync(dirname(index), { recursive: true });
  writeFileSync(index, withToCheck(existsSync(index) ? readFileSync(index, 'utf8') : '', lines));
}

/** Commits whatever is pending in the main checkout (edits made through the shell, N2). Inside the commit lock. */
async function commitPending(dir: string, message: string): Promise<void> {
  await gitOrThrow(dir, ['add', '-A'], 'add');
  if ((await gitRun(dir, ['diff', '--cached', '--quiet'])).code === 0) return;
  await gitOrThrow(dir, [...COMMIT_IDENTITY, 'commit', '-q', '--no-verify', '-m', message], 'commit');
}

/** The crash points of a merge: the curator's (D-346), or the absorb pass's (after the merge only, D-349). */
const CURATOR_POINTS = { before: 'orch.curator.before_merge', after: 'orch.curator.after_merge' } as const;

/**
 * Merges `tip` into the main checkout (C1, C3), one commit at a time with the commit queue: the pending edits committed
 * first, then a `--no-ff` merge whose commit also writes the watermark `key` → `mark`. A conflict (or a merge git
 * refuses) is aborted: false. Shared with the absorb pass (orch/absorb.ts, D-349), which passes its own crash points.
 */
export async function mergeWorktree(dir: string, m: { tip: string; key: string; mark: JsonObject; message: string;
  points?: { before: CrashPoint | null; after: CrashPoint } }): Promise<boolean> {
  const points = m.points ?? CURATOR_POINTS;
  return serialized(dir, async () => {
    await abortStaleMerge(dir);
    await commitPending(dir, `${m.message}: pending edits`);
    if (points.before) crashPoint(points.before); // restart: the run is stored, its branch kept: the rerun merges it once
    const r = await gitRun(dir, [...COMMIT_IDENTITY, 'merge', '-q', '--no-ff', '--no-commit', m.tip]);
    if (r.code !== 0) {
      await abortStaleMerge(dir);
      if (lockError(r.err)) throw new DeferJobError('curator merge: the index is locked', 2_000);
      return false;
    }
    const path = join(dir, WATERMARKS);
    let marks: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) marks = parsed as Record<string, unknown>;
    } catch { /* missing or malformed: written anew */ }
    marks[m.key] = m.mark;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(Object.fromEntries(Object.entries(marks).sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`);
    await gitOrThrow(dir, ['add', '--', WATERMARKS], 'add');
    await gitOrThrow(dir, [...COMMIT_IDENTITY, 'commit', '-q', '--no-verify', '-m', m.message], 'commit');
    crashPoint(points.after); // restart: the watermark names the run (no note past it, the absorb run merged); the worktree is dropped
    return true;
  });
}

// ─────────────────────────────── the run ───────────────────────────────

const CuratorOutput = z.object({
  text: z.string(),
  tip: z.string().regex(SHA_RE),
  tools: z.record(z.string(), z.number()),
  numstat: z.array(z.object({ path: z.string(), added: z.number().nullable(), deleted: z.number().nullable() })),
  rewritten: z.array(z.string()),
  /** The days whose sleep could not be filed: the root's watermark names them for the next night (D-442). */
  unfiled: z.array(z.iso.date()).default([]),
  /** The reports' problem count after the session and after each follow-up turn (D-442). */
  repairs: z.array(z.number()).default([]),
});

interface RunContext {
  root: string;
  date: string;
  base: string;
  watermark: string | null;
  notes: string[];
  inbox: string[];
  ownerEdits: string[];
  clarifications: string[];
  sleep: SleepDay[];
  observations: string[];
  review: Review | null;
  wt: string;
  branch: string;
}

/**
 * The session on `<root>@<base>`, or the stored run's branch when it finished before (a restart before the merge).
 * Returns the branch's commit to merge.
 */
/** The run's trigger: a UUID from `<root>@<base>` (the same root at the same HEAD is the same activation). */
export function curatorRef(root: string, base: string): string {
  return uuidOf(sha256(`curator:${root}@${base}`));
}

async function curatorRun(deps: OrchDeps, port: AgentRunPort | undefined, dir: string, c: RunContext, signal?: AbortSignal)
  : Promise<{ tip: string; unfiled: string[] }> {
  const { sql } = deps;
  const ref = curatorRef(c.review ? 'retrospective/' + c.review.period : c.root, c.base);
  const [done] = await sql<{ output: unknown }[]>`
    SELECT output FROM runs WHERE agent_id = ${CURATOR_AGENT} AND trigger_kind = 'curator' AND trigger_ref = ${ref} AND status = 'ok'`;
  if (done) {
    const stored = CuratorOutput.safeParse(done.output);
    if (stored.success && stored.data.tip === await revParse(dir, c.branch)) return { tip: stored.data.tip, unfiled: stored.data.unfiled };
    // Its branch is gone (dropped after a conflict on this same HEAD): the run no longer stands, make it again.
    await sql`UPDATE runs SET status = 'failed', error = 'curator_branch_lost'
              WHERE agent_id = ${CURATOR_AGENT} AND trigger_kind = 'curator' AND trigger_ref = ${ref} AND status = 'ok'`;
  }
  // Deterministic preparation before the run's row, so its failure is a job retry, not an attempted session (D-282).
  const now = deps.now();
  const timeZone = (await loadOwnerSettings(sql, deps)).timeZone;
  const sent = c.root === 'root' && !c.review && !c.sleep.length ? await ownerSent(sql, now) : [];
  const lessons = c.root === 'root' && !c.review ? await sendLessons(sql, now) : [];
  const prompt = c.review ? reviewPrompt(c.review) + synthesisPrompt : curatorPrompt({
    root: c.root, date: c.date, timeZone, base: c.base, watermark: c.watermark, notes: c.notes, sent,
    lessons, inbox: c.inbox, ownerEdits: c.ownerEdits, clarifications: c.clarifications, sleep: c.sleep.length > 0 }) + sleepPrompt(c.sleep)
    + (c.root === 'root' ? synthesisPrompt : '');
  const domain = await ownerConversationDomain(sql);
  const tools = new Map<string, number>();
  const neon = c.review?.kind === 'initial' ? deps.steps.initialReview : undefined;
  const out = await runStep(deps, { agent: CURATOR_AGENT, runtime: neon ? 'step' : 'agent', triggerKind: 'curator', triggerRef: ref, treeId: randomUUID(),
    domain, originChannel: 'event', priority: 'event', crashAt: null,
    manifest: { root: c.root, base: c.base, watermark: c.watermark, notes: c.notes, inbox: c.inbox.length, owner_edits: c.ownerEdits.length,
      observations: c.observations.length, ...(c.review ? { retrospective: c.review.period } : {}),
      sent: sent.length, lessons: lessons.length, sleep: c.sleep.map((d) => ({ day: d.day, hash: d.hash, records: d.rows.length })) },
    pick: neon ? { route: 'initial_review', harness: 'agy' } : c.review ? { route: 'retrospective', harness: 'codex' } : CURATOR_PICK,
    // C4: what the run did, measured, in its manifest (information, never enforcement).
    onOk: async (tx, o) => {
      const r = CuratorOutput.parse(o);
      await tx`UPDATE runs SET context_manifest = context_manifest || ${tx.json({ tools: r.tools, numstat: r.numstat as unknown as JsonObject[],
        rewritten: r.rewritten, unfiled: r.unfiled, repairs: r.repairs })}
               WHERE agent_id = ${CURATOR_AGENT} AND trigger_kind = 'curator' AND trigger_ref = ${ref} AND status = 'ok'`;
    } },
  async (auth) => {
    // A fresh worktree at the base: whatever a dead attempt left is dropped (C2).
    await dropWorktree(dir, c.wt, c.branch);
    mkdirSync(dirname(c.wt), { recursive: true });
    await gitOrThrow(dir, ['worktree', 'add', '-q', '-f', '-B', c.branch, c.wt, c.base], 'worktree add');
    prepareSleep(c.wt, c.sleep);
    const people = c.root === 'root' ? await prepareSynthesis(sql, c.wt, c.observations) : null;
    if (c.review) {
      if (!neon && deps.picker && (auth.lane !== 'codex' || !auth.account || !auth.target?.effort)) throw new Error('missing retrospective Codex pick');
      await prepareReview(sql, c.wt, c.review);
    }
    let text: string;
    let view: WorktreeView | null = null;
    const repairs: number[] = [];
    if (neon && people) {
      text = (await neonReview(c.wt, people, neon, auth)).text;
    } else {
      if (!port) throw new PermanentJobError('no agent runner in this process');
      view = await compactWorktree(c.wt, c.base);
      const turn = async (p: string, resume: string | null) => {
        const r = await port.run({ agentId: CURATOR_AGENT, purpose: 'curator', sessionToken: auth.sessionToken, cwd: c.wt, prompt: p,
          directives: [], ...(resume !== null ? { resume } : {}), idleMs: SESSION_IDLE_MS, ...(signal ? { signal } : {}),
          ...(isClaudeLane(auth.lane) ? { lane: auth.lane } : {}),
          ...(auth.lane === 'codex' && auth.account ? { codex: { account: auth.account } } : {}),
          ...(auth.target?.effort ? { model: { model: auth.target.model, effort: auth.target.effort } } : {}),
          onEvent: (e) => { if (e.kind === 'tool_call') tools.set(e.name, (tools.get(e.name) ?? 0) + 1); } });
        if (r.usage) auth.onUsage?.(r.usage);
        return r;
      };
      const r = await turn(prompt, null);
      text = r.text;
      // D-442: every problem of the reports goes back to the same session, in the same worktree and with the same view,
      // as long as a turn lowers their count. The reports are dot files the view leaves alone.
      const check = async (): Promise<ReportProblem[]> => [...sleepProblems(c.wt, c.sleep),
        ...(c.review ? (await readReview(sql, c.wt)).problems : []), ...(people ? (await readPairs(sql, c.wt)).problems : [])];
      let problems = await check();
      repairs.push(problems.length);
      let session = r.engineSessionId;
      while (problems.length > 0 && session !== null) {
        let again: Awaited<ReturnType<typeof turn>>;
        try {
          again = await turn(repairPrompt(problems), session);
        } catch (err) {
          // A halt or a lost lease ends the run; any other failure of the follow-up leaves the problems to code.
          if (signal?.aborted || await isHalted(sql, deps.gate)) throw err;
          deps.log?.warn('curator: report repair turn failed', { root: c.root, error: err instanceof Error ? err.name : 'Error' });
          break;
        }
        session = again.engineSessionId ?? session;
        const left = await check();
        repairs.push(left.length);
        deps.log?.info('curator: report repair turn', { root: c.root, round: repairs.length - 1, before: problems.length, after: left.length });
        const fewer = left.length < problems.length;
        problems = left;
        if (!fewer) break;
      }
      // The full lists back, after the last turn, before the reports, the profiles and the measures read the files.
      addToCheck(c.wt, c.root, lostLines(await expandWorktree(c.wt, view), c.date, c.base));
    }
    // What is still wrong is settled by code, entry by entry, and listed under "To check" (D-442); a day that cannot be
    // filed waits for the next night, the others are filed.
    const slept = fileSleep(c.wt, c.sleep);
    const settled = [...slept.problems];
    if (c.review) settled.push(...await finishReview(sql, c.wt, c.review));
    if (people) settled.push(...await finishSynthesis(sql, c.wt, c.observations, people));
    addToCheck(c.wt, c.root, problemLines(settled, c.date));
    if (settled.length > 0) deps.log?.info('curator: reports settled by code', { root: c.root, problems: settled.length,
      filed: slept.filed.length, unfiled: slept.unfiled.length });
    // A reference the session put in a report's text is never committed (D-436).
    if (view) addToCheck(c.wt, c.root, lostLines(await expandStrays(c.wt, view), c.date, c.base));
    const w = await commitWorktree(c.wt, { root: c.root, base: c.base, date: c.date, notes: c.notes.length,
      ...(c.review ? { message: 'Retrospective · ' + c.review.period } : c.inbox.length > 0 ? { message: `curator ${c.root}: ${c.notes.length} note${c.notes.length === 1 ? '' : 's'}, `
        + `${c.inbox.length} inbox item${c.inbox.length === 1 ? '' : 's'} at ${c.base.slice(0, 12)}` } : {}) });
    return { text, tip: w.tip, tools: Object.fromEntries(tools), numstat: w.numstat, rewritten: w.rewritten, unfiled: slept.unfiled, repairs };
  }, (o) => CuratorOutput.parse(o) as unknown as JsonObject);
  const o = CuratorOutput.parse(out);
  return { tip: o.tip, unfiled: o.unfiled };
}

export type CuratorResult = 'merged' | 'nothing' | 'conflict';

/** The `curator` job (see the header). */
export async function curatorStage(deps: OrchDeps, job: CuratorJob, signal?: AbortSignal): Promise<CuratorResult> {
  const dir = deps.knowledgeDir;
  if (!dir || !existsSync(join(dir, '.git'))) return 'nothing';
  if (!isCuratorRoot(job.root)) throw new PermanentJobError(`curator: not a root: ${job.root}`);
  const port = deps.steps.agentRun;
  if (!port && !(job.retrospective === 'initial' && deps.steps.initialReview)) throw new PermanentJobError('no agent runner in this process');
  const result = await curate(deps, port, dir, job, signal);
  await reindex(deps.sql, dir);
  if (result !== 'nothing') deps.knowledgeCommitted?.(); // pushed to the owner's remote (D-357)
  return result;
}

async function curate(deps: OrchDeps, port: AgentRunPort | undefined, dir: string, job: CuratorJob, signal?: AbortSignal): Promise<CuratorResult> {
  const { root } = job;
  if (job.retrospective && root !== 'root') throw new PermanentJobError('only the root reviews history');
  if (!job.retrospective && root === 'root' && await awaitingInitial(deps.sql)) {
    throw new DeferJobError('curator: historical observations reserved for the initial retrospective', 30_000);
  }
  const workspace = job.retrospective ? 'retrospective' : root;
  const wt = worktreeDir(deps, dir, workspace);
  const branch = branchOf(workspace);
  let first: string | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const base = await revParse(dir, 'HEAD');
    if (base === null) return 'nothing';
    const zone = (await loadOwnerSettings(deps.sql, deps)).timeZone;
    const night = localDate(deps.now(), zone);
    const review = job.retrospective ? await planReview(dir, base, job.retrospective, job.date, night) : null;
    if (job.retrospective && !review) {
      await dropWorktree(dir, wt, branch);
      return 'nothing';
    }
    if (review?.kind === 'initial') await waitForHistory(deps.sql);
    const p = review ? { notes: [], watermark: null } : await pendingNotes(dir, base, root);
    const inbox = !review && root === 'root' ? await inboxItems(dir, base) : [];
    const sleep = !review && root === 'root' ? await pendingSleep(deps.sql, dir, base, night, zone, job.date) : [];
    const observations = root === 'root' && review?.kind !== 'monthly' ? await pendingObservations(dir, base) : [];
    if (!review && !p.notes.length && !inbox.length && !sleep.length && !observations.length) {
      await dropWorktree(dir, wt, branch);
      return 'nothing';
    }
    first ??= p.watermark;
    const owned = await ownerEdits(dir, p.watermark, base, root);
    const clarifications = !review && root === 'root' ? await ownerClarifications(dir, base) : [];
    const { tip, unfiled } = await curatorRun(deps, port, dir, { root, date: job.date, base, watermark: p.watermark, notes: p.notes, inbox,
      ownerEdits: owned, clarifications, sleep, observations, review, wt, branch }, signal);
    // A day sleep could not file is named in the root's watermark, so the next night takes it again (D-442).
    const merged = await mergeWorktree(dir, { tip, key: review ? 'retrospective' : root,
      mark: review ? { commit: base, period: review.period, date: review.date } : unfiled.length ? { commit: base, unfiled } : { commit: base },
      message: review ? 'Merge retrospective · ' + review.period : `curator ${root}: merge ${p.notes.length} note${p.notes.length === 1 ? '' : 's'}`
        + `${inbox.length > 0 ? ` and ${inbox.length} inbox item${inbox.length === 1 ? '' : 's'}` : ''} up to ${base.slice(0, 12)}` });
    await dropWorktree(dir, wt, branch);
    if (merged) return 'merged';
    deps.log?.warn('curator: the merge conflicted', { root, attempt });
  }
  if (job.retrospective) throw new DeferJobError('retrospective: retry on updated knowledge', 60_000);
  // A second conflict: the watermark stays, the notes wait for the next night, and the owner sees it under "To check".
  const index = indexOf(root);
  const abs = join(dir, index);
  const text = existsSync(abs) ? readFileSync(abs, 'utf8') : '';
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, withToCheck(text, [`- ${job.date}: the curator's merge of the notes since ${first === null ? 'the start' : first.slice(0, 12)}`
    + ' conflicted twice with newer commits; they wait for the next night.']));
  await commitPaths(dir, [index], `curator ${root}: merge conflict flagged`);
  return 'conflict';
}

/** A root's curator runs, oldest first, with their manifests (C4: the tools and the numstat of each). */
export async function curatorRuns(sql: Sql, root: string): Promise<{ ref: string; status: string; manifest: JsonObject }[]> {
  return sql<{ ref: string; status: string; manifest: JsonObject }[]>`
    SELECT trigger_ref::text AS ref, status, context_manifest AS manifest FROM runs
    WHERE agent_id = ${CURATOR_AGENT} AND trigger_kind = 'curator' AND context_manifest->>'root' = ${root} ORDER BY started_at, id`;
}
