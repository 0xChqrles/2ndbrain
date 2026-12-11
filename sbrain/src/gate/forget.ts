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
//                the commit goes through the commit queue (D-347), in the same transaction,
//                the ledger follows (D-379): what rested on a forgotten event, claim or task is marked suspect under the
//                forget's cause, the tasks in scope or copying a fragment are wiped with every revision, the reasons
//                logged for them go, and the ledger rows naming an erased event are deleted, and
//                the audit row is appended
//
// This module is the only caller of memory_forget (test/writers.test.ts). The audit log holds ids and hashes only, so
// nothing in it is rewritten.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db, Sql } from '../core/db.js';
import { audit, invalidateProposal, type GateDeps } from './gateway.js';
import { reviseItem } from './ledger.js';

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
  /** Tasks wiped with their revisions: those in scope and those copying a fragment (D-379). */
  tasks: number;
  /** Items marked suspect because they rested on what was forgotten (D-379). */
  suspects: number;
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
    if (e.name.startsWith('.')) continue;
    const path = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...noteFiles(dir, path));
    else if (e.isFile() && path.split('/').slice(0, -1).includes('notes')) out.push(path);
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
    writeFileSync(join(dir, path), lines.join('\n'));
    changed.push(path);
  }
  return changed;
}

/**
 * The ledger's part of a forget (D-379). What rested on a forgotten item is suspect under the forget's cause (its action
 * id): only the roots something rests on are walked. The tasks in scope, and any whose text, reason or revisions copy a
 * fragment, lose their words in every revision (an open one or a candidate is dropped); the reasons logged for the
 * forgotten items go; the ledger rows that name an erased event are deleted (ids only, but they point at nothing).
 */
async function forgetLedger(tx: Db, s: ForgetScope, fragments: readonly string[], actionId: string)
  : Promise<{ tasks: number; suspects: number }> {
  const hit = (col: string): string => `EXISTS (SELECT 1 FROM unnest($2::text[]) f WHERE strpos(lower(regexp_replace(coalesce(${col}, ''), '[[:space:]]+', ' ', 'g')), f) > 0)`;
  const tasks = await tx.unsafe<{ id: string }[]>(`
    SELECT k.id::text FROM commitments k
    WHERE k.id = ANY($1::uuid[]) OR ${hit('k.text')} OR ${hit('k.why')} OR ${hit('k.look_again_why')}
       OR EXISTS (SELECT 1 FROM commitment_revisions v WHERE v.commitment_id = k.id
                  AND (${hit('v.text')} OR ${hit('v.why')} OR ${hit('v.look_again_why')}))
    ORDER BY 1`, [s.commitments, [...fragments]]);
  const ids = tasks.map((t) => t.id);
  // The forgotten tasks first (logged under the cause, so no later walk marks them), then the erased events and the
  // forgotten claims that something rests on (a claim by its lineage's last version).
  const roots = [...ids.map((id) => ({ kind: 'task', id })), ...await tx<{ kind: string; id: string }[]>`
    SELECT DISTINCT d.on_kind AS kind, CASE WHEN d.on_kind = 'claim' THEN (
             SELECT c.id::text FROM claims c WHERE c.lineage_id = (SELECT lineage_id FROM claims WHERE id = d.on_id::uuid)
             ORDER BY lower(c.recorded) DESC, c.id DESC LIMIT 1) ELSE d.on_id END AS id
    FROM derived_from d
    WHERE (d.on_kind = 'event' AND d.on_id = ANY(${s.events}::text[]))
       OR (d.on_kind = 'claim' AND d.on_id = ANY(${s.versions}::text[]))
    ORDER BY 1, 2`];
  for (const r of roots) {
    await reviseItem(tx, { item: { kind: r.kind, id: r.id }, change: 'forgotten', cause: actionId, actor: 'forget' });
  }
  // A forgotten task an earlier root's walk reached is no suspect: it is gone.
  await tx`DELETE FROM suspects WHERE cause = ${actionId} AND item_kind = 'task' AND item_id = ANY(${ids}::text[])`;
  const [open] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM suspects WHERE cause = ${actionId} AND outcome IS NULL`;
  const suspects = open?.n ?? 0;
  if (ids.length > 0) {
    await tx`UPDATE commitments SET text = '[forgotten]', why = NULL, look_again_why = NULL, counterparty_text = NULL,
             status = CASE WHEN status IN ('candidate', 'open', 'overdue') THEN 'dropped' ELSE status END
             WHERE id = ANY(${ids}::uuid[])`;
    await tx`UPDATE commitment_revisions SET text = '[forgotten]', why = NULL, look_again_why = NULL
             WHERE commitment_id = ANY(${ids}::uuid[])`;
  }
  await tx.unsafe(`
    UPDATE revision_log SET why = NULL
    WHERE why IS NOT NULL AND ((item_kind = 'claim' AND item_id = ANY($1::text[])) OR (item_kind = 'task' AND item_id = ANY($3::text[]))
           OR ${hit('why')})`, [s.versions, [...fragments], ids]);
  await tx`DELETE FROM derived_from WHERE on_kind = 'event' AND on_id = ANY(${s.events}::text[])`;
  return { tasks: ids.length, suspects };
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
      const notes = opts.notes ? redactNotes(opts.notes.dir, fragments) : [];
      // The search index of knowledge/ is a cache of HEAD (D-336): its sections that copy a fragment go now, and the
      // reindex after the redaction's commit rebuilds them from the redacted files (D-351).
      if (fragments.length > 0) {
        await tx`DELETE FROM knowledge_files k WHERE EXISTS (SELECT 1 FROM unnest(${fragments}::text[]) f
                 WHERE strpos(lower(regexp_replace(k.text, '[[:space:]]+', ' ', 'g')), f) > 0)`;
      }
      // The lessons of the owner's draft reviews (D-353): those about a forgotten person, or copying a fragment (the ones
      // answering a forgotten event or in its thread went with it: migration 0044's trigger).
      const lessons = await tx`
        DELETE FROM send_lessons l
        WHERE l.recipient_id = ANY(${sc.s.people}::uuid[])
           OR EXISTS (SELECT 1 FROM unnest(${fragments}::text[]) f
                      WHERE strpos(lower(regexp_replace(concat_ws(' ', l.brief, l.draft_text, l.final_text, l.feedback), '[[:space:]]+', ' ', 'g')), f) > 0)
        RETURNING l.id`;
      if (opts.notes && notes.length > 0) await opts.notes.commit(tx, notes, `forget:${actionId}`);
      const ledger = await forgetLedger(tx, sc.s, fragments, actionId);
      const counts: ForgetCounts = { ...rest, notes: notes.length, send_lessons: lessons.length, ...ledger };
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
