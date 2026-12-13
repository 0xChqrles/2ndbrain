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
//                redactNotes replaces the lines of the knowledge repository's notes that copy a forgotten fragment, and
//                the commit goes through the commit queue (D-347), in the same transaction, and
//                the audit row is appended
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

/**
 * Replaces every line of the notes in `dir` (the working tree) that shows one of `fragments` with `[forgotten]`, as
 * redact_lines does for briefs (D-212): whitespace runs collapsed, lower-cased. Returns the paths changed, relative.
 */
export function redactNotes(dir: string, fragments: readonly string[]): string[] {
  if (fragments.length === 0 || !existsSync(dir)) return [];
  const changed: string[] = [];
  for (const path of noteFiles(dir)) {
    const text = readFileSync(join(dir, path), 'utf8');
    let hit = false;
    const lines = text.split('\n').map((l) => {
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
      const [r] = await tx<{ out: Omit<ForgetCounts, 'notes' | 'send_lessons'> & { files: string[]; fragments: string[] } }[]>`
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
      if (opts.notes && notes.length > 0) await opts.notes.commit(tx, notes, `forget:${actionId}`);
      const counts: ForgetCounts = { ...rest, notes: notes.length, send_lessons: lessons.length };
      await audit(tx, { actor: `owner:${input.channel}`, event: 'memory.forget', ref: actionId,
        payload: { kind: input.kind, target: input.target, invalidated, ...counts } });
      return { ok: true as const, actionId, invalidated, counts, files };
    });
  } catch (err) {
    const why = refusal(err);
    if (why !== null) return { ok: false, error: why };
    throw err;
  }
}
