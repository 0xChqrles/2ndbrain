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
//                redactNotes replaces the lines of the knowledge repository's notes (and of the indexes' "To check"
//                sections, where the web cockpit's flags go) that copy a forgotten fragment, and the commit goes through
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
 * The newest forget's audit seq, null before the first (the partial index audit_log_forgotten makes it one index probe).
 * A forget runs in the CLI's process: what serve keeps in memory (a warm quick-answer conversation, the Knowledge
 * conversation) is dropped by its holder when this moves.
 */
export async function lastForget(sql: Db): Promise<string | null> {
  const [r] = await sql<{ seq: string | null }[]>`SELECT max(seq)::text AS seq FROM audit_log WHERE event = 'memory.forget'`;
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

/** The indexes (MEMORY.md, projects/<slug>/PROJECT.md) whose "## To check" lines are scanned too (issue #103). */
function indexFiles(dir: string): string[] {
  const out = existsSync(join(dir, 'MEMORY.md')) ? ['MEMORY.md'] : [];
  let projects;
  try {
    projects = readdirSync(join(dir, 'projects'), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const p of projects) {
    if (p.isDirectory() && !p.name.startsWith('.') && existsSync(join(dir, 'projects', p.name, 'PROJECT.md'))) {
      out.push(`projects/${p.name}/PROJECT.md`);
    }
  }
  return out;
}

/** Whether line `i` of an index lies in its `## To check` section (fences ignored: the indexes have none there). */
function toCheckLines(lines: readonly string[]): boolean[] {
  let inside = false;
  return lines.map((l) => {
    const h = /^##[ \t]+(.+?)[ \t#]*$/.exec(l);
    if (h) inside = /^to check$/i.test(h[1]?.trim() ?? '');
    return inside && !h;
  });
}

/**
 * Replaces every line of the notes in `dir` (the working tree) that shows one of `fragments` with `[forgotten]`, as
 * redact_lines does for briefs (D-212): whitespace runs collapsed, lower-cased. In the indexes, only the lines of the
 * "## To check" section are scanned: the web cockpit's flags copy the owner's words there (issue #103). Returns the
 * paths changed, relative.
 */
export function redactNotes(dir: string, fragments: readonly string[]): string[] {
  if (fragments.length === 0 || !existsSync(dir)) return [];
  const changed: string[] = [];
  const indexes = new Set(indexFiles(dir));
  for (const path of [...noteFiles(dir), ...indexes]) {
    const text = readFileSync(join(dir, path), 'utf8');
    let hit = false;
    const raw = text.split('\n');
    const scanned = indexes.has(path) ? toCheckLines(raw) : null;
    const lines = raw.map((l, i) => {
      if (scanned && !scanned[i]) return l;
      const norm = l.replace(/\s+/g, ' ').toLowerCase();
      if (!fragments.some((f) => norm.includes(f))) return l;
      hit = true;
      return FORGOTTEN;
    });
    if (!hit) continue;
    // The title and endpoint markers alone disclose a connection.
    if (path.startsWith('relationships/') && (!lines.some((l) => l.startsWith('- [') && l.includes(' · evidence '))
      || lines.slice(0, 3).includes(FORGOTTEN))) lines.splice(0, lines.length, FORGOTTEN);
    writeFileSync(join(dir, path), lines.join('\n'));
    changed.push(path);
  }
  return changed;
}

export type ForgetResult = { ok: true; actionId: string; invalidated: number; counts: ForgetCounts;
  /** sha256 of attachment files whose rows were deleted; the caller deletes the blobs nothing references any more. */
  files: string[] } | { ok: false; error: string };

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
      const notes = opts.notes ? redactNotes(opts.notes.dir, [...fragments, ...sc.s.events]) : [];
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
      return { ok: true as const, actionId, invalidated, counts, files };
    });
  } catch (err) {
    const why = refusal(err);
    if (why !== null) return { ok: false, error: why };
    throw err;
  }
}
