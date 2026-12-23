// `sbrain forget event|claim|source|person <id>` (M4, issue #34; MEMORY.md §8.8 "As built (M4)"; D-212, D-213). An
// owner action on the CLI: one transaction, one action id, one audit row with counts (never content).
//
//   forgetPlan   what the target reaches (forget_scope, read-only): shown before --confirm
//   forget       invalidates every live bundle in the scope through the gate's own invalidateProposal (an unstarted
//                member never executes; an executed bundle keeps its hashes), then
//                memory_forget (migrations/0011_memory_ops.sql; 0021 wraps it for the step-2 tables, 0023 adds
//                missions.review and mission_events, 0031 inbound sessions, 0032 drops cases, 0033 consults, 0034
//                approvals, 0042 Writer drafts) deletes and wipes, the lessons of the owner's draft reviews about a
//                forgotten person or copying a fragment go (D-353; 0044 deletes those of a forgotten event's thread),
//                redactNotes replaces the lines of the knowledge repository (every page, D-450) that copy a forgotten fragment or
//                stand on a forgotten record, and the commit goes through
//                the commit queue (D-347), in the same transaction, the owner's flags and corrections from the web
//                cockpit (knowledge_feedback, issue #103) lose the texts that show a fragment or name a forgotten id, the
//                quick answers (runs trigger `quick`, D-428; 0052 forget_quick_answers) lose their text and question when
//                they answer a forgotten message or show a fragment, and their tool steps (D-438: "Searching the code
//                for …") with them or when the steps show a fragment, and the audit row is appended
//   lastForget   the newest forget's audit seq: serve's processes that keep answers in memory (the quick pool's warm
//                conversation, the Knowledge conversation) drop them when it moves, since a forget runs in the CLI's process
//
// This module is the only caller of memory_forget (test/writers.test.ts). The audit log holds ids and hashes only, so
// nothing in it is rewritten.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db, Sql } from '../core/db.js';
import { SHORT_LIST } from '../core/evidence.js';
import { audit, invalidateProposal, type GateDeps } from './gateway.js';

export const FORGET_KINDS = ['event', 'claim', 'source', 'person'] as const;
export type ForgetKind = (typeof FORGET_KINDS)[number];

export interface ForgetScope {
  kind: ForgetKind;
  target: string;
  events: string[];
  raw: string[];
  people: string[];
  sessions: string[];
  proposals: string[];
  actions: string[];
  lineages: string[];
  versions: string[];
  commitments: string[];
}

export type ForgetPlanResult = { ok: true; scope: ForgetScope; liveProposals: number } | { ok: false; error: string };

function refusal(err: unknown): string | null {
  const code = (err as { code?: string }).code;
  return code === 'P0002' || code === '22023' || code === '22P02' ? (err as Error).message.replace(/^forget: /, '') : null;
}

/** What `forget` would reach. Read-only. */
export async function forgetPlan(sql: Sql, kind: ForgetKind, target: string): Promise<ForgetPlanResult> {
  try {
    const [r] = await sql<{ s: ForgetScope }[]>`SELECT forget_scope(${kind}, ${target}) AS s`;
    if (!r) return { ok: false, error: 'no scope' };
    const [l] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM proposals WHERE id = ANY(${r.s.proposals}::uuid[]) AND forget_live_proposal(id)`;
    return { ok: true, scope: r.s, liveProposals: l?.n ?? 0 };
  } catch (err) {
    const why = refusal(err);
    if (why !== null) return { ok: false, error: why };
    throw err;
  }
}

export interface ForgetCounts {
  events: number;
  raw: number;
  proposals: number;
  actions: number;
  notifications: number;
  claims_retracted: number;
  claim_versions_wiped: number;
  commitments: number;
  briefs: number;
  recaps: number;
  /** Delivered Telegram messages that showed the content: not deleted (D-213). */
  telegram_residue: number;
  /** Step-2 copies redacted (migration 0021, D-284): heartbeat digests, missions, `agent` notifications, session outputs. */
  heartbeats: number;
  /** Missions whose brief, report and review were redacted (0023 adds the review, D-308). */
  missions: number;
  /** Rows of mission_events deleted: the redacted missions' and any showing a fragment (migration 0023, D-308). */
  mission_events: number;
  agent_notifications: number;
  background_runs: number;
  /** Writer drafts deleted because they copied a fragment (migration 0042, D-347). */
  drafts: number;
  /** Note files in the knowledge repository whose lines were redacted (D-347). */
  notes: number;
  /** Lessons of the owner's draft reviews deleted for a forgotten person or fragment (D-353). */
  send_lessons: number;
  /** The owner's web flags and corrections (knowledge_feedback, issue #103) whose texts were redacted. */
  feedback: number;
  /** Quick answers (runs trigger `quick`, D-428) whose text and question were wiped. */
  quick_answers: number;
}

/**
 * The newest forget's or set-aside's (D-451) audit seq, null before the first (two partial indexes, two index probes).
 * A forget runs in the CLI's process: what serve keeps in memory (a warm quick-answer conversation, the Knowledge
 * conversation) is dropped by its holder when this moves.
 */
export async function lastForget(sql: Db): Promise<string | null> {
  const [r] = await sql<{ seq: string | null }[]>`SELECT greatest(
    (SELECT max(seq) FROM audit_log WHERE event = 'memory.forget'), (SELECT max(seq) FROM audit_log WHERE event = 'memory.set_aside'))::text AS seq`;
  return r?.seq ?? null;
}

/** What the gate needs to reach the notes (D-347): the repository and the commit queue (orch fills it; the gate calls no git). */
export interface ForgetNotes {
  dir: string;
  /** Enqueues the commit of `paths` (relative to `dir`) in the forget's transaction. */
  commit: (tx: Db, paths: string[], key: string) => Promise<unknown>;
}

const FORGOTTEN = '[forgotten]';

/** A note: a file under a `notes/` directory of the repository (`notes/…`, `projects/<slug>/notes/…`; MEMORY §8.1). */
function noteFiles(dir: string, rel = ''): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') && e.name !== '.observations') continue;
    const path = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...noteFiles(dir, path));
    else if (e.isFile() && (path.startsWith('journal/') || path.startsWith('relationships/') || path.startsWith('.observations/')
      || path.startsWith('archive/') || path.split('/').slice(0, -1).includes('notes'))) out.push(path);
  }
  return out;
}

/** The standing pages: every other Markdown file (USER.md, MEMORY.md, people/, topics/, projects/…; D-450), never SOUL.md, the owner's own. */
function standingFiles(dir: string, rel = ''): string[] {
  let entries;
  try {
    entries = readdirSync(join(dir, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    if (e.name.startsWith('.') || (rel === '' && (e.name === 'SOUL.md' || e.name === 'inbox'))) return [];
    const path = rel === '' ? e.name : `${rel}/${e.name}`;
    return e.isDirectory() ? standingFiles(dir, path) : e.isFile() && e.name.endsWith('.md') ? [path] : [];
  });
}

/** In a standing page a shorter message ("on arrive") would take unrelated statements with it; there, its id finds its lines. */
const TELLING = 20;
const UUIDS = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
/** The fields of a line that hold record ids; an id anywhere else (a flag in "To check") names the record itself. */
const CITED = / · (evidence|closes|against) ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?: +[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})*)/gi;

/**
 * A standing page's line without the forgotten records: whole when it neither shows nor cites one; `[forgotten]` when it
 * shows one's text, or when at most SHORT_LIST records carry it and one is forgotten; otherwise without their ids: a
 * statement hundreds of messages carry is not the forgotten one's copy. `kept` marks those, for the owner to read.
 */
export function redactLine(line: string, fragments: readonly string[], ids: ReadonlySet<string>): { line: string; kept: boolean } {
  const listed = [...line.matchAll(CITED)].map((m) => ({ field: m[1]!.toLowerCase(), ids: m[2]!.toLowerCase().split(/ +/) }));
  const cited = listed.filter((x) => x.field === 'evidence').flatMap((x) => x.ids);
  const hit = cited.filter((c) => ids.has(c));
  // Compared without the citations: megabytes of ids are no text.
  const said = line.replace(CITED, '').replace(/\s+/g, ' ').toLowerCase();
  const named = said.match(UUIDS)?.some((x) => ids.has(x)) ?? false;
  if (named || fragments.some((f) => f.length >= TELLING && said.includes(f)) || (hit.length > 0 && (cited.length <= SHORT_LIST || hit.length === cited.length))) return { line: FORGOTTEN, kept: false };
  if (!listed.some((x) => x.ids.some((c) => ids.has(c)))) return { line, kept: false };
  return { kept: hit.length > 0, line: line.replace(CITED, (_, field: string, list: string) => {
    const left = list.split(/ +/).filter((c) => !ids.has(c.toLowerCase()));
    return left.length ? ` · ${field} ${left.join(' ')}` : '';
  }) };
}

/**
 * Takes the forgotten records out of the repository's working tree. Notes, journal, relationships and archive: every
 * line that shows one of `fragments` or names one of `events` becomes `[forgotten]`, as redact_lines does for briefs
 * (D-212): whitespace runs collapsed, lower-cased. The standing pages: redactLine (D-450). Returns the paths changed,
 * relative, and the lines that still stand on other records (`path:line`).
 */
export function redactNotes(dir: string, fragments: readonly string[], events: readonly string[] = []): { changed: string[]; kept: string[] } {
  const all = [...fragments, ...events];
  const changed: string[] = [];
  const kept: string[] = [];
  if (all.length === 0 || !existsSync(dir)) return { changed, kept };
  const ids = new Set(events.map((e) => e.toLowerCase()));
  const notes = new Set(noteFiles(dir));
  for (const path of new Set([...notes, ...standingFiles(dir)])) {
    const text = readFileSync(join(dir, path), 'utf8');
    const raw = text.split('\n');
    const lines = raw.map((l, i) => {
      if (notes.has(path)) {
        const norm = l.replace(/\s+/g, ' ').toLowerCase();
        return all.some((f) => norm.includes(f)) ? FORGOTTEN : l;
      }
      const r = redactLine(l, fragments, ids);
      if (r.kept) kept.push(`${path}:${i + 1}`);
      return r.line;
    });
    if (lines.every((l, i) => l === raw[i])) continue;
    // The title and endpoint markers alone disclose a connection.
    if (path.startsWith('relationships/') && (!lines.some((l) => l.startsWith('- [') && l.includes(' · evidence '))
      || lines.slice(0, 3).includes(FORGOTTEN))) lines.splice(0, lines.length, FORGOTTEN);
    writeFileSync(join(dir, path), lines.join('\n'));
    changed.push(path);
  }
  return { changed, kept };
}

export type ForgetResult = { ok: true; actionId: string; invalidated: number; counts: ForgetCounts;
  /** sha256 of attachment files whose rows were deleted; the caller deletes the blobs nothing references any more. */
  files: string[];
  /** Lines of the standing pages (`path:line`) that cited a forgotten record among many others: still there without it (D-450). */
  kept: string[] } | { ok: false; error: string };

export async function forget(sql: Sql, deps: GateDeps, input: { kind: ForgetKind; target: string; channel: 'cli' },
  opts: { notes?: ForgetNotes | null } = {}): Promise<ForgetResult> {
  void deps;
  try {
    return await sql.begin(async (tx) => {
      const [{ id: actionId } = { id: '' }] = await tx<{ id: string }[]>`SELECT uuidv7()::text AS id`;
      const [sc] = await tx<{ s: ForgetScope }[]>`SELECT forget_scope(${input.kind}, ${input.target}) AS s`;
      if (!sc) throw new Error('forget_scope returned nothing');
      // Live bundles die first, the gate's way (D-81): unstarted members never run.
      let invalidated = 0;
      const live = await tx<{ id: string }[]>`
        SELECT id FROM proposals WHERE id = ANY(${sc.s.proposals}::uuid[]) AND forget_live_proposal(id)
        ORDER BY id FOR UPDATE`;
      for (const p of live) {
        await invalidateProposal(tx, p.id, 'forgotten');
        invalidated++;
      }
      const [r] = await tx<{ out: Omit<ForgetCounts, 'notes' | 'send_lessons' | 'quick_answers'> & { files: string[]; fragments: string[] } }[]>`
        SELECT memory_forget('gate:owner', ${input.kind}, ${input.target}, ${actionId}) AS out`;
      if (!r) throw new Error('memory_forget returned nothing');
      // The fragments are content: they reach the notes and are never stored (not in the audit row, not in a job).
      const { files, fragments, ...rest } = r.out;
      // The notes are redacted in the working tree before the transaction commits, so a crash after it never leaves a
      // note unredacted (the fragments are gone with the rows); the commit job is enqueued in it.
      const { changed: notes, kept } = opts.notes ? redactNotes(opts.notes.dir, fragments, sc.s.events) : { changed: [], kept: [] };
      // The search index of knowledge/ is a cache of HEAD (D-336): its sections that copy a fragment go now, and the
      // reindex after the redaction's commit rebuilds them from the redacted files (D-351).
      if (fragments.length > 0 || sc.s.events.length > 0) {
        await tx`DELETE FROM knowledge_files k WHERE EXISTS (SELECT 1 FROM unnest(${[...fragments, ...sc.s.events]}::text[]) f
                 WHERE strpos(lower(regexp_replace(k.text, '\s+', ' ', 'g')), f) > 0)`;
      }
      // The lessons of the owner's draft reviews (D-353): those about a forgotten person, or copying a fragment (the ones
      // answering a forgotten event or in its thread went with it: migration 0044's trigger).
      const lessons = await tx`
        DELETE FROM send_lessons l
        WHERE l.recipient_id = ANY(${sc.s.people}::uuid[])
           OR EXISTS (SELECT 1 FROM unnest(${fragments}::text[]) f
                      WHERE strpos(lower(regexp_replace(concat_ws(' ', l.brief, l.draft_text, l.final_text, l.feedback), '\s+', ' ', 'g')), f) > 0)
        RETURNING l.id`;
      // The owner's web flags and corrections (issue #103): a text that shows a fragment, or a target that names an id in
      // the scope, is replaced by `[forgotten]`; the row stays (its kind, status and commit ids are not content).
      const ids = [...sc.s.events, ...sc.s.versions, ...sc.s.lineages, ...sc.s.people].map((x) => x.toLowerCase());
      const feedback = await tx`
        WITH f AS (SELECT id,
            forget_shows(note, ${fragments}::text[]) AS n, forget_shows(query, ${fragments}::text[]) AS q,
            forget_shows(target, ${[...fragments, ...ids]}::text[]) AS t
          FROM knowledge_feedback)
        UPDATE knowledge_feedback k SET
          note = CASE WHEN f.n THEN '[forgotten]' ELSE k.note END,
          query = CASE WHEN f.q THEN '[forgotten]' ELSE k.query END,
          target = CASE WHEN f.t THEN '[forgotten]' ELSE k.target END
        FROM f WHERE f.id = k.id AND (f.n OR f.q OR f.t)
        RETURNING k.id`;
      // The quick answers (D-428): one run each, trigger `quick` with a fresh ref, so memory_forget's trigger-ref rules never
      // reach them; an answer to a forgotten message, or one whose text or question shows a fragment, loses both
      // (migration 0052).
      const [qa] = await tx<{ n: number }[]>`SELECT forget_quick_answers(${sc.s.events}::text[], ${fragments}::text[]) AS n`;
      // Their tool steps (D-438) say what was looked for: gone with a wiped answer, or when they show a fragment.
      await tx`
        UPDATE runs r SET context_manifest = jsonb_set(r.context_manifest, '{steps}', '[]'::jsonb)
        WHERE r.trigger_kind = 'quick' AND jsonb_typeof(r.context_manifest->'steps') = 'array'
          AND r.context_manifest->'steps' <> '[]'::jsonb
          AND (r.context_manifest->>'event_id' = ANY(${sc.s.events}::text[])
               OR r.context_manifest->>'question' = forgotten_text()
               OR forget_shows(r.context_manifest->>'steps', ${fragments}::text[]))`;
      if (opts.notes && notes.length > 0) await opts.notes.commit(tx, notes, `forget:${actionId}`);
      const counts: ForgetCounts = { ...rest, notes: notes.length, send_lessons: lessons.length, feedback: feedback.length,
        quick_answers: qa?.n ?? 0 };
      await audit(tx, { actor: `owner:${input.channel}`, event: 'memory.forget', ref: actionId,
        // Ids, never words: a file pinned before this still cites them, and must not be shown as evidence (D-422).
        payload: { kind: input.kind, target: input.target, invalidated, ...counts, forgotten: sc.s.events } });
      return { ok: true as const, actionId, invalidated, counts, files, kept };
    });
  } catch (err) {
    const why = refusal(err);
    if (why !== null) return { ok: false, error: why };
    throw err;
  }
}
