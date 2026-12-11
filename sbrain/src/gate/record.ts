// `record`: the one write tool of an agent's memory (life-context design §2.4, §3; MEMORY §8.10; D-374, D-375). It
// replaces `memory_propose`. One call takes any number of items, each with its sources (the raw items it is about:
// event or message ids, with quotes), its basis (the derived items it leaned on: claims, tasks, knowledge file
// sections, or an earlier item of the same call by its `ref`) and its why (one or two sentences):
//
//   claim    a new claim of any agent kind, `episode` (a timeline entry) or `identity_link` (two people likely the same)
//   task     a new task (a commitments row) as a `candidate` (heard, not judged) or `open` (judged real)
//   revise   a new version of an earlier claim or task, or its retraction; what rests on it turns suspect at once
//   keep     a recheck found a suspect item still sound: its flag is cleared and the walk stops there
//
// The gate stores the whole call in one transaction with its ledger rows, keyed on the calling activation (D-277): a
// crashed turn's re-run makes the same call and gets the first answer, nothing twice. Its whole effect is rows in our
// database (no outbox action: ACTIONS §9.1 `transactional`). Errors name the item and a reason the agent can act on;
// nothing of a failed call is kept.

import { z } from 'zod';
import { AGENT_CLAIM_KINDS } from '../core/protocol.js';
import type { Sql, TxSql } from '../core/db.js';
import { canonicalJson, sha256, type JsonObject, type JsonValue } from '../core/hash.js';
import { activationOf, effectKey } from './activation.js';
import { resolveDeadline } from '../orch/deadline.js';
import { audit, type GateDeps } from './gateway.js';
import { addLedgerRows, copyLedgerRows, keepItem, newCause, reviseItem, type LedgerRow } from './ledger.js';

const Uuid = z.uuid();
const Iso = z.iso.datetime({ offset: true });
const Text = z.string().min(1);

export const RecordSource = z.union([
  z.strictObject({ event_id: Uuid, quote: Text.optional() }),
  z.strictObject({ message_id: Uuid, quote: Text.optional() }),
  z.strictObject({ doc_path: Text, doc_rev: z.string().min(1).optional(), quote: Text.optional() }),
]);
export type RecordSource = z.infer<typeof RecordSource>;

/** A derived item leaned on: a claim or task id, a knowledge file section (`path#n`), or `ref` of an earlier item here. */
export const RecordBasis = z.strictObject({ kind: z.enum(['claim', 'task', 'file', 'ref']), id: Text });

export const RECORD_CLAIM_KINDS = [...AGENT_CLAIM_KINDS, 'episode', 'identity_link'] as const;

const common = {
  sources: z.array(RecordSource).optional(),
  basis: z.array(RecordBasis).optional(),
  /** Why: one or two sentences of reasoning, stored on the item. */
  why: Text,
};
const episode = {
  /** An episode: planned, happened, or did not happen (a plan that happened is a revision of the planned one). */
  mode: z.enum(['planned', 'happened', 'did_not_happen']).optional(),
  precision: z.enum(['exact', 'hour', 'part_of_day', 'day']).optional(),
  /** Entity ids: the people (for an identity_link, exactly the two), the place, the situation, the project. */
  people: z.array(Uuid).optional(),
  place: Uuid.optional(),
  situation: Uuid.optional(),
  project: Uuid.optional(),
  /** World time: when it starts (an episode needs it) and ends. */
  valid_from: Iso.optional(),
  valid_to: Iso.optional(),
};

const ClaimItem = z.strictObject({
  type: z.literal('claim'),
  /** A name for this item, for the basis of a later item of the same call. */
  ref: Text.optional(),
  kind: z.enum(RECORD_CLAIM_KINDS),
  text: Text,
  /** observed: a source says it outright (every source quoted); inferred (default): your reading; proposed: a guess. */
  status: z.enum(['observed', 'inferred', 'proposed']).optional(),
  confidence: z.number().min(0).max(1).optional(),
  subject: Uuid.optional(),
  ...episode,
  ...common,
});

const TaskItem = z.strictObject({
  type: z.literal('task'),
  ref: Text.optional(),
  /** candidate: something heard that may be a task, not judged; open: judged real. */
  state: z.enum(['candidate', 'open']),
  /** me (default): the owner owes it; them: someone owes the owner. */
  side: z.enum(['me', 'them']).optional(),
  text: Text,
  /** The deadline as a source wrote it ("by Friday", "d'ici demain"): code resolves it from the first source's time. */
  due_text: Text.optional(),
  counterparty: Uuid.optional(),
  status: z.enum(['observed', 'inferred']).optional(),
  /** When to look at it again, and why (a reader is woken then, from step 5). */
  look_again_at: Iso.optional(),
  look_again_why: Text.optional(),
  ...common,
});

const ReviseItem = z.strictObject({
  type: z.literal('revise'),
  ref: Text.optional(),
  item: z.strictObject({ kind: z.enum(['claim', 'task']), id: Uuid }),
  /** The recheck this answers (its cause): the walk continues under it. Absent: a new cause. */
  cause: Uuid.optional(),
  /** A claim: retracted; a task: not_a_task. */
  retract: z.boolean().optional(),
  text: Text.optional(),
  status: z.enum(['observed', 'inferred', 'proposed']).optional(),
  confidence: z.number().min(0).max(1).optional(),
  ...episode,
  state: z.enum(['candidate', 'open', 'done', 'dropped', 'not_a_task']).optional(),
  /** A new written deadline; null: no deadline any more. */
  due_text: Text.nullable().optional(),
  look_again_at: Iso.nullable().optional(),
  look_again_why: Text.nullable().optional(),
  ...common,
});

const KeepItem = z.strictObject({
  type: z.literal('keep'),
  item: z.strictObject({ kind: z.enum(['claim', 'task', 'file']), id: Text }),
  cause: Uuid,
  sources: z.array(RecordSource).optional(),
  basis: z.array(RecordBasis).optional(),
  why: Text,
});

export const RecordItem = z.discriminatedUnion('type', [ClaimItem, TaskItem, ReviseItem, KeepItem]);
export type RecordItem = z.infer<typeof RecordItem>;

export const RecordArgs = z.strictObject({
  items: z.array(RecordItem).min(1),
  idem: z.string().min(1).max(200).optional(),
});
export type RecordArgs = z.infer<typeof RecordArgs>;

export interface RecordedItem {
  type: RecordItem['type'];
  kind: 'claim' | 'task' | 'file';
  /** The item's id: a new claim or task, a claim's new version, the task revised, the item kept. */
  id: string;
  ref?: string;
  /** A revision's or keep's cause, and how many items it marked suspect or cut. */
  cause?: string;
  suspects?: number;
  cut?: number;
  /** A task's deadline phrase that code could not resolve: the task is undated. */
  due?: 'resolved' | 'unparsed';
}

export type RecordResult = { ok: true; record_id: string; items: RecordedItem[]; deduped: boolean } | { ok: false; error: string };

interface Ctx {
  tx: TxSql;
  deps: GateDeps;
  session: { id: string; agentId: string; domain: string };
  recordId: string;
  key: string;
  runId: string | null;
  projectId: string | null;
  inboundScope: string | null;
  refs: Map<string, { kind: 'claim' | 'task'; id: string }>;
}

class ItemError extends Error {
  override name = 'ItemError';
}

const SQL_REFUSALS = new Set(['23514', '23503', '42501', '22P02', '22007', '22008', '23505']);

/**
 * The MCP tool's entry: checks the arguments and keys the call on the calling activation (D-277): the agent, its
 * activation, the tool and the call's own key (its `idem`, else its arguments), so a crashed turn's re-run (a new session
 * under the same trigger) finds the first call's answer.
 */
export async function recordCall(sql: Sql, deps: GateDeps, session: { id: string; agentId: string; domain: string },
  args: Record<string, unknown>): Promise<RecordResult> {
  const a = RecordArgs.safeParse(args);
  if (!a.success) {
    const issue = a.error.issues[0];
    return { ok: false, error: `invalid_arguments: ${issue ? `${issue.path.join('.')}: ${issue.message}` : 'schema'}`.slice(0, 300) };
  }
  const { idem, ...rest } = args;
  const call = typeof idem === 'string' ? `idem:${idem}` : `args:${sha256(canonicalJson(rest as JsonObject)).toString('hex')}`;
  return record(sql, deps, session, a.data, effectKey(session.agentId, await activationOf(sql, session.id), 'record', call));
}

/** Stores one `record` call (see the header). `key` is the call's effect key (recordCall derives it). */
export async function record(sql: Sql, deps: GateDeps, session: { id: string; agentId: string; domain: string },
  args: RecordArgs, key: string): Promise<RecordResult> {
  let at = -1;
  try {
    return await sql.begin(async (tx) => {
      const [claim] = await tx<{ id: string }[]>`
        INSERT INTO record_calls (idem_key, session_id, agent_id) VALUES (${key}, ${session.id}, ${session.agentId})
        ON CONFLICT (idem_key) DO NOTHING RETURNING id::text`;
      if (!claim) {
        const [prev] = await tx<{ id: string; result: { items: RecordedItem[] } | null }[]>`
          SELECT id::text, result FROM record_calls WHERE idem_key = ${key}`;
        return { ok: true as const, record_id: prev?.id ?? '', items: prev?.result?.items ?? [], deduped: true };
      }
      await tx`SELECT set_config('sbrain.actor', ${`agent:${session.agentId}`}, true)`;
      const [run] = await tx<{ id: string }[]>`
        SELECT id::text FROM runs WHERE session_id = ${session.id} ORDER BY started_at, id LIMIT 1`;
      const [proj] = session.agentId.startsWith('pl:') ? await tx<{ id: string }[]>`
        SELECT id::text FROM entities WHERE kind = 'project' AND name = ${session.agentId.slice(3)} AND merged_into IS NULL LIMIT 1` : [];
      const [inbound] = await tx<{ scope: string }[]>`
        SELECT e.scope FROM runs r JOIN events e ON e.id = r.trigger_ref
        WHERE r.session_id = ${session.id} AND r.trigger_kind = 'inbound' LIMIT 1`;
      const ctx: Ctx = { tx, deps, session, recordId: claim.id, key, runId: run?.id ?? null, projectId: proj?.id ?? null,
        inboundScope: inbound?.scope ?? null, refs: new Map() };
      const out: RecordedItem[] = [];
      for (let i = 0; i < args.items.length; i++) {
        at = i;
        const item = args.items[i] as RecordItem;
        const r = await recordItem(ctx, item, i);
        if ('ref' in item && item.ref !== undefined) {
          if (ctx.refs.has(item.ref)) throw new ItemError(`ref ${JSON.stringify(item.ref)} is used twice`);
          if (r.kind !== 'file') ctx.refs.set(item.ref, { kind: r.kind, id: r.id });
          r.ref = item.ref;
        }
        out.push(r);
      }
      at = -1;
      await tx`UPDATE record_calls SET result = ${tx.json({ items: out } as unknown as JsonValue)} WHERE id = ${claim.id}`;
      await audit(tx, { actor: 'gate', event: 'memory.record', sessionId: session.id, ref: claim.id,
        payload: { items: out.length, types: [...new Set(out.map((o) => o.type))] } as JsonObject });
      return { ok: true as const, record_id: claim.id, items: out, deduped: false };
    });
  } catch (err) {
    const where = at >= 0 ? `item ${at}: ` : '';
    if (err instanceof ItemError) return { ok: false, error: `${where}${err.message}` };
    const code = (err as { code?: string }).code;
    if (code !== undefined && SQL_REFUSALS.has(code)) {
      return { ok: false, error: `${where}${(err as Error).message.replace(/^claim_insert: /, '').slice(0, 300)}` };
    }
    throw err;
  }
}

async function recordItem(ctx: Ctx, item: RecordItem, index: number): Promise<RecordedItem> {
  switch (item.type) {
    case 'claim': return newClaim(ctx, item);
    case 'task': return newTask(ctx, item, index);
    case 'revise': return item.item.kind === 'claim' ? reviseClaim(ctx, item) : reviseTask(ctx, item);
    case 'keep': return keep(ctx, item);
  }
}

// ─────────────────────────────── sources and basis ───────────────────────────────

function sourceRows(sources: readonly RecordSource[] | undefined): LedgerRow[] {
  return (sources ?? []).map((s) => 'event_id' in s ? { on_kind: 'event' as const, on_id: s.event_id, role: 'source' as const }
    : 'message_id' in s ? { on_kind: 'message' as const, on_id: s.message_id, role: 'source' as const }
      : { on_kind: 'doc' as const, on_id: s.doc_path, role: 'source' as const });
}

async function basisRows(ctx: Ctx, basis: readonly z.infer<typeof RecordBasis>[] | undefined): Promise<LedgerRow[]> {
  const rows: LedgerRow[] = [];
  for (const b of basis ?? []) {
    if (b.kind === 'ref') {
      const r = ctx.refs.get(b.id);
      if (!r) throw new ItemError(`basis ref ${JSON.stringify(b.id)} names no earlier item of this call`);
      rows.push({ on_kind: r.kind, on_id: r.id, role: 'basis' });
      continue;
    }
    if (b.kind === 'claim' || b.kind === 'task') {
      if (!Uuid.safeParse(b.id).success) throw new ItemError(`basis ${b.kind} ${JSON.stringify(b.id)} is not an id`);
      const [found] = b.kind === 'claim'
        ? await ctx.tx`SELECT 1 FROM claims WHERE id = ${b.id}`
        : await ctx.tx`SELECT 1 FROM commitments WHERE id = ${b.id}`;
      if (!found) throw new ItemError(`basis ${b.kind} ${b.id} not found`);
    }
    rows.push({ on_kind: b.kind, on_id: b.id, role: 'basis' });
  }
  return rows;
}

/** The events and messages a task names must exist; a quote must be in its text. Returns the first event, if any. */
async function checkSources(ctx: Ctx, sources: readonly RecordSource[] | undefined, observed: boolean)
  : Promise<{ id: string; thread_key: string | null; occurred_at: Date; scope: string | null } | null> {
  let first: { id: string; thread_key: string | null; occurred_at: Date; scope: string | null } | null = null;
  if (observed && (sources ?? []).length === 0) throw new ItemError('observed needs a quoted source');
  for (const s of sources ?? []) {
    if ('doc_path' in s) {
      if (observed) throw new ItemError('observed needs every source quoted from a stored event or message');
      continue;
    }
    const isEvent = 'event_id' in s;
    const [row] = isEvent
      ? await ctx.tx<{ id: string; text: string | null; thread_key: string | null; occurred_at: Date; scope: string | null }[]>`
          SELECT id::text, text, thread_key, occurred_at, scope FROM events WHERE id = ${s.event_id} AND erased_at IS NULL`
      : await ctx.tx<{ id: string; text: string | null }[]>`SELECT id::text, text FROM messages WHERE id = ${s.message_id}`;
    if (!row) throw new ItemError(`source ${isEvent ? 'event' : 'message'} not found`);
    if (s.quote !== undefined) {
      const [q] = await ctx.tx<{ ok: boolean }[]>`SELECT quote_in(${s.quote}, ${row.text ?? ''}) AS ok`;
      if (!q?.ok) throw new ItemError('quote not found in its source');
    } else if (observed) {
      throw new ItemError('observed needs every source quoted');
    }
    if (isEvent && first === null) {
      const e = row as { id: string; thread_key: string | null; occurred_at: Date; scope: string | null };
      first = { id: e.id, thread_key: e.thread_key, occurred_at: e.occurred_at, scope: e.scope };
    }
  }
  return first;
}

function claimEvidence(sources: readonly RecordSource[] | undefined): JsonObject[] {
  return (sources ?? []).map((s) => ({ ...s }) as JsonObject);
}

function compact(o: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as JsonObject;
}

async function checkPeople(ctx: Ctx, kind: string, people: readonly string[] | undefined): Promise<void> {
  if (kind !== 'identity_link') return;
  const ids = [...new Set(people ?? [])];
  if (ids.length !== 2) throw new ItemError('an identity_link names exactly two different people');
  const [n] = await ctx.tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM entities WHERE id = ANY(${ids}::uuid[]) AND kind = 'person'`;
  if (n?.n !== 2) throw new ItemError('an identity_link names two person entities');
}

// ─────────────────────────────── claims ───────────────────────────────

async function insertClaim(ctx: Ctx, p: Record<string, unknown>): Promise<string> {
  const [row] = await ctx.tx<{ id: string }[]>`SELECT claim_insert('gate:agent', ${ctx.tx.json(compact(p) as JsonValue)})::text AS id`;
  if (!row) throw new Error('claim_insert returned nothing');
  return row.id;
}

async function newClaim(ctx: Ctx, item: z.infer<typeof ClaimItem>): Promise<RecordedItem> {
  if (item.kind === 'episode' && (item.mode === undefined || item.valid_from === undefined)) {
    throw new ItemError('an episode needs mode and valid_from');
  }
  await checkPeople(ctx, item.kind, item.people);
  const first = (item.sources ?? []).find((s): s is { event_id: string; quote?: string } => 'event_id' in s);
  const [ev] = first ? await ctx.tx<{ scope: string | null }[]>`SELECT scope FROM events WHERE id = ${first.event_id}` : [];
  const basis = await basisRows(ctx, item.basis);
  const id = await insertClaim(ctx, {
    session_id: ctx.session.id, author: ctx.session.agentId, kind: item.kind, status: item.status ?? 'inferred', text: item.text,
    domain: ctx.session.domain, project_id: item.project ?? ctx.projectId ?? undefined, scope: ev?.scope ?? ctx.inboundScope ?? undefined,
    subject_id: item.subject, confidence: item.confidence, valid_from: item.valid_from, valid_to: item.valid_to,
    attrs: compact({ why: item.why, mode: item.mode, precision: item.precision, people: item.people, place: item.place,
      situation: item.situation, project: item.project }),
    evidence: claimEvidence(item.sources),
  });
  await addLedgerRows(ctx.tx, { kind: 'claim', id }, [...sourceRows(item.sources), ...basis], ctx.runId);
  return { type: 'claim', kind: 'claim', id };
}

async function reviseClaim(ctx: Ctx, item: z.infer<typeof ReviseItem>): Promise<RecordedItem> {
  const tx = ctx.tx;
  const [old] = await tx<{ id: string; kind: string; status: string; text: string; attrs: Record<string, unknown>; current: boolean;
    subject_id: string | null; confidence: number | null; valid_from: string | null; valid_to: string | null; project_id: string | null }[]>`
    SELECT id::text, kind, status, text, attrs, upper_inf(recorded) AS current, subject_id::text, confidence, project_id::text,
           CASE WHEN lower_inf(valid) THEN NULL ELSE to_char(lower(valid) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS valid_from,
           CASE WHEN upper_inf(valid) THEN NULL ELSE to_char(upper(valid) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS valid_to
    FROM claims WHERE id = ${item.item.id}`;
  if (!old) throw new ItemError('claim not found');
  if (!old.current) throw new ItemError('claim not current: revise its current version');
  if (old.status === 'confirmed') throw new ItemError('the owner confirmed this claim: tell the owner what you found instead');
  for (const f of ['state', 'due_text', 'look_again_at', 'look_again_why'] as const) {
    if (item[f] !== undefined) throw new ItemError(`${f} is for tasks`);
  }
  const cause = item.cause ?? await newCause(tx);
  if (item.retract === true) {
    await tx`SELECT claim_transition('gate:agent', ${old.id}, 'retracted', ${ctx.recordId}, 'record')`;
    await addLedgerRows(tx, { kind: 'claim', id: old.id }, [...sourceRows(item.sources), ...await basisRows(ctx, item.basis)], ctx.runId);
    const n = await reviseItem(tx, { item: { kind: 'claim', id: old.id }, change: 'retracted', cause, actor: ctx.session.agentId,
      runId: ctx.runId, why: item.why });
    return { type: 'revise', kind: 'claim', id: old.id, cause, suspects: n };
  }
  const people = item.people ?? (old.attrs['people'] as string[] | undefined);
  await checkPeople(ctx, old.kind, people);
  const evidence = item.sources !== undefined ? claimEvidence(item.sources)
    : (await tx<{ event_id: string | null; message_id: string | null; doc_path: string | null; doc_rev: string | null; quote: string | null; relation: string }[]>`
        SELECT event_id::text, message_id::text, doc_path, doc_rev, quote, relation FROM claim_evidence WHERE claim_id = ${old.id}`)
      .map((e) => compact({ event_id: e.event_id ?? undefined, message_id: e.message_id ?? undefined, doc_path: e.doc_path ?? undefined,
        doc_rev: e.doc_rev ?? undefined, quote: e.quote ?? undefined, relation: e.relation }));
  const basis = item.basis !== undefined ? await basisRows(ctx, item.basis) : [];
  const attrs = compact({ ...old.attrs, why: item.why, mode: item.mode, precision: item.precision, people: item.people,
    place: item.place, situation: item.situation, project: item.project });
  const status = item.status ?? (old.status === 'observed' && item.sources === undefined && item.text === undefined ? 'observed'
    : old.status === 'proposed' ? 'proposed' : 'inferred');
  const id = await insertClaim(ctx, {
    session_id: ctx.session.id, author: ctx.session.agentId, kind: old.kind, status, text: item.text ?? old.text,
    domain: ctx.session.domain, project_id: item.project ?? old.project_id ?? undefined, subject_id: old.subject_id ?? undefined,
    confidence: item.confidence ?? old.confidence ?? undefined, valid_from: item.valid_from ?? old.valid_from ?? undefined,
    valid_to: item.valid_to ?? old.valid_to ?? undefined, attrs, evidence, supersedes: old.id,
  });
  // The new version rests on what it was given, and on the old version's support for what it was not given.
  if (item.sources === undefined) await copyLedgerRows(tx, { kind: 'claim', id: old.id }, { kind: 'claim', id }, 'source');
  if (item.basis === undefined) await copyLedgerRows(tx, { kind: 'claim', id: old.id }, { kind: 'claim', id }, 'basis');
  await addLedgerRows(tx, { kind: 'claim', id }, [...sourceRows(item.sources), ...basis], ctx.runId);
  const n = await reviseItem(tx, { item: { kind: 'claim', id: old.id }, change: 'revised', newId: id, cause,
    actor: ctx.session.agentId, runId: ctx.runId, why: item.why });
  return { type: 'revise', kind: 'claim', id, cause, suspects: n };
}


// ─────────────────────────────── tasks ───────────────────────────────

function dueOf(ctx: Ctx, text: string | null | undefined, ref: Date): { at: Date | null; due?: 'resolved' | 'unparsed' } {
  if (text === undefined || text === null) return { at: null };
  const d = resolveDeadline(text, ref, ctx.deps.timeZone);
  return d.status === 'resolved' ? { at: d.at, due: 'resolved' } : { at: null, due: 'unparsed' };
}

async function newTask(ctx: Ctx, item: z.infer<typeof TaskItem>, index: number): Promise<RecordedItem> {
  const observed = item.status === 'observed';
  const first = await checkSources(ctx, item.sources, observed);
  const basis = await basisRows(ctx, item.basis);
  const due = dueOf(ctx, item.due_text, first?.occurred_at ?? ctx.deps.now?.() ?? new Date());
  const idem = sha256(`${ctx.key}:item:${index}`);
  const [row] = await ctx.tx<{ id: string }[]>`
    INSERT INTO commitments (side, counterparty_id, text, due_at, dated, status, thread_key, source_event, domain, idem_key,
                             project_id, scope, why, look_again_at, look_again_why, belief)
    VALUES (${item.side ?? 'me'}, ${item.counterparty ?? null}, ${item.text}, ${due.at}, ${due.at !== null}, ${item.state},
            ${first?.thread_key ?? null}, ${first?.id ?? null}, ${ctx.session.domain}, ${idem}, ${ctx.projectId},
            coalesce(${first?.scope ?? null}::text, project_scope(${ctx.projectId}::uuid)),
            ${item.why}, ${item.look_again_at ?? null}, ${item.look_again_why ?? null}, ${observed ? 'observed' : 'inferred'})
    RETURNING id::text`;
  if (!row) throw new Error('commitments insert returned nothing');
  await addLedgerRows(ctx.tx, { kind: 'task', id: row.id }, [...sourceRows(item.sources), ...basis], ctx.runId);
  return compactItem({ type: 'task', kind: 'task', id: row.id, due: due.due });
}

async function reviseTask(ctx: Ctx, item: z.infer<typeof ReviseItem>): Promise<RecordedItem> {
  const tx = ctx.tx;
  for (const f of ['mode', 'precision', 'people', 'place', 'situation', 'project', 'valid_from', 'valid_to', 'confidence'] as const) {
    if (item[f] !== undefined) throw new ItemError(`${f} is for claims`);
  }
  if (item.status === 'proposed') throw new ItemError('a task is observed or inferred');
  const [old] = await tx<{ id: string; status: string; belief: string | null; created_at: Date; source_at: Date | null }[]>`
    SELECT k.id::text, k.status, k.belief, k.created_at, e.occurred_at AS source_at
    FROM commitments k LEFT JOIN events e ON e.id = k.source_event WHERE k.id = ${item.item.id} FOR UPDATE OF k`;
  if (!old) throw new ItemError('task not found');
  if (old.belief === 'confirmed') throw new ItemError('the owner confirmed this task: tell the owner what you found instead');
  const state = item.retract === true ? 'not_a_task' : item.state;
  if (item.retract === true && item.state !== undefined && item.state !== 'not_a_task') {
    throw new ItemError('retract makes a task not_a_task');
  }
  const first = await checkSources(ctx, item.sources, item.status === 'observed');
  const basis = await basisRows(ctx, item.basis);
  const due = item.due_text === undefined ? null : dueOf(ctx, item.due_text, first?.occurred_at ?? old.source_at ?? ctx.deps.now?.() ?? new Date());
  const keepDue = due === null;
  await tx`
    UPDATE commitments SET
      status = coalesce(${state ?? null}::text, status),
      text = coalesce(${item.text ?? null}::text, text),
      due_at = CASE WHEN ${keepDue} THEN due_at ELSE ${due?.at ?? null}::timestamptz END,
      dated = CASE WHEN ${keepDue} THEN dated ELSE ${due?.at != null} END,
      look_again_at = CASE WHEN ${item.look_again_at === undefined} THEN look_again_at ELSE ${item.look_again_at ?? null}::timestamptz END,
      look_again_why = CASE WHEN ${item.look_again_why === undefined} THEN look_again_why ELSE ${item.look_again_why ?? null}::text END,
      why = ${item.why},
      belief = ${item.status ?? 'inferred'}
    WHERE id = ${old.id}`;
  await addLedgerRows(tx, { kind: 'task', id: old.id }, [...sourceRows(item.sources), ...basis], ctx.runId);
  const cause = item.cause ?? await newCause(tx);
  const n = await reviseItem(tx, { item: { kind: 'task', id: old.id }, change: state === 'not_a_task' ? 'retracted' : 'revised',
    cause, actor: ctx.session.agentId, runId: ctx.runId, why: item.why });
  return compactItem({ type: 'revise', kind: 'task', id: old.id, cause, suspects: n, due: due?.due });
}

// ─────────────────────────────── keep ───────────────────────────────

async function keep(ctx: Ctx, item: z.infer<typeof KeepItem>): Promise<RecordedItem> {
  const { kind, id } = item.item;
  if (kind !== 'file' && !Uuid.safeParse(id).success) throw new ItemError(`${kind} ${JSON.stringify(id)} is not an id`);
  if (kind === 'task' || kind === 'claim') await checkSources(ctx, item.sources, false);
  const rows = [...sourceRows(item.sources), ...await basisRows(ctx, item.basis)];
  await addLedgerRows(ctx.tx, { kind, id }, rows, ctx.runId);
  const cut = await keepItem(ctx.tx, { item: { kind, id }, cause: item.cause, actor: ctx.session.agentId, runId: ctx.runId, why: item.why });
  if (cut === null) throw new ItemError(`${kind} ${id} is not suspect under cause ${item.cause}`);
  return { type: 'keep', kind, id, cause: item.cause, cut };
}

function compactItem(r: Omit<RecordedItem, 'due'> & { due?: RecordedItem['due'] | undefined }): RecordedItem {
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) as unknown as RecordedItem;
}
