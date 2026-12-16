// Knowledge section (issue #103), part C: the recall inspector (`/knowledge/recall`). It runs a question through the
// agents' own retrieval, orch/recall.ts turnRecall, with the inputs an owner turn would give it (the agent, its domain,
// the clock and zone, the thread's frozen pack and its earlier recalls) and shows what the agent would get: what the
// conversation already holds, what retrieval adds, the `<profiles>` / `<journal>` / `<today>` / `<recalled>` block
// byte for byte, and the hits it left out with the reason recall.ts reports (its optional `explain` sink). No model
// call, no search of its own.
//
// A selected thread is read as it is stored: its pack items (threads.pack_items, frozen by orch/pack.ts threadPack at
// its first turn; never built here) and its runs' `context_manifest.recalled`. Without a frozen pack the simulation
// says so and uses an empty one, as a first turn would before its pack exists [ASSUMPTION: the closest reading that
// writes nothing]. `replay=<message id>` re-runs a recorded turn (that message's id, text and time) and sets it beside
// what the run recorded.
//
// Another revision of the index (`rev=`, `compare=`: a commit or `candidate`, the unpublished rebuild candidate) is a
// temporary `knowledge_files` filled from git (orch/rebuild-eval.ts withIndexAt, the rebuild comparison's own path).
// The dated view behind the turn's `<situation>` block (gate/state.ts, D-422) is shown with it: how far each source
// reaches, what is open or settled and by what, and the conversations read. `at=` (a day or an instant) asks for the same
// view at an earlier moment, over what was known then; memory_search itself always reads the index as it is.
//
// Everything runs in one transaction that is always rolled back, so an inspection leaves nothing behind (the temporary
// table included), whatever the code it calls does.

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db, TxSql } from '../../../core/db.js';
import { sessionScope, type MemoryHit } from '../../../gate/memory.js';
import { moment, recordStates, situationAt, type Situation } from '../../../gate/state.js';
import { git } from '../../../orch/knowledge.js';
import { ownerConversationDomain } from '../../../orch/ownerturn.js';
import { recallExplain, recalledInThread, turnRecall, type Recall, type RecallExplain, type RecallSkip }
  from '../../../orch/recall.js';
import { withIndexAt } from '../../../orch/rebuild-eval.js';
import { esc } from '../html.js';
import type { KnowledgeDeps, KnowledgeHandler, KnowledgeRequest } from './context.js';
import { isUuid } from './doc.js';
import { a, badge, emptyState, href, knowledgeBody, stamp, stateOf, tokenEstimate, type State } from './layout.js';

/** This module's stylesheet, appended to the cockpit's (no inline style: CSP). */
export const CSS = `
/* the recall inspector */
.k-ri-form { position: relative; display: grid; gap: .9rem; margin: 1rem 0 1.8rem; padding: 1.1rem 1.15rem 1.2rem; border: 1px solid var(--line); background: var(--bg-1); }
.k-ri-form label { display: block; font: 500 .72rem/1.3 var(--mono); letter-spacing: .08em; text-transform: uppercase; color: var(--fg-3); }
.k-ri-form label .meta, .k-ri-form .meta { text-transform: none; letter-spacing: 0; font: 400 .8rem/1.4 var(--sans); }
.k-ri-form textarea { min-height: 4rem; margin-top: .4rem; font-size: 1rem; }
.k-ri-form input[type=text] { width: 100%; margin-top: .4rem; font: 500 .86rem/1.2 var(--mono); }
.k-ri-form input[type=text], .k-ri-form textarea { background: var(--bg); }
.k-ri-form button { justify-self: start; }
.k-ri-row { display: grid; gap: .9rem; }
@media (min-width: 40rem) { .k-ri-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: .9rem; } }
.k-ri-list { list-style: none; padding: 0; margin: .4rem 0 1.2rem; border-top: 1px solid var(--line); }
.k-ri-list li { padding: .7rem 0; border-bottom: 1px solid var(--line); }
.k-ri-snip { margin: .35rem 0 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--fg-2); font-size: .875rem; line-height: 1.5; max-height: 9rem; overflow: auto; }
.k-ri-id { font: 500 .78rem/1.5 var(--mono); overflow-wrap: anywhere; text-decoration: none; color: var(--fg); }
a.k-ri-id:hover { color: var(--accent); }
.k-ri-block { max-height: 34rem; overflow: auto; border-color: var(--line-2); box-shadow: inset 2px 0 0 var(--accent); }
.k-ri-reason { color: var(--fg-3); }
`;

/** This module's script, appended to the cockpit's single script (no inline script: CSP). Nothing needed. */
export const JS = '';

/** What the inspector reports for a skipped hit (interface text, English). */
const SKIP_TEXT: Readonly<Record<RecallSkip, string>> = {
  'recalled-earlier': 'already recalled on an earlier turn of this thread',
  pack: "already in the thread's frozen pack",
  'own-thread': 'a turn of this same conversation',
  profiles: 'already given in the <profiles> block (a named profile or relationship file)',
  today: "already given in today's observations (<today>)",
  journal: 'already given in the active journal (<journal>)',
};

/** An index the simulation reads: the live one, or the repository at a commit (`candidate`: the rebuild candidate). */
export interface IndexAt {
  /** null: the live index (`knowledge_files` as `knowledge_index.head` left it). */
  commit: string | null;
  /** Commit time (rows' `changed_at`, as a full reindex at that commit sets it). */
  time: string | null;
  label: string;
  candidate: boolean;
}

export interface ExpectResult {
  target: string;
  /** recalled: in this turn's block; present: already in the conversation; skipped / absent: not shown. */
  state: 'recalled' | 'present' | 'skipped' | 'absent';
  /** Interface text: only what the retrieval path tells (never a guess). */
  reason: string;
  /** The ids of the turn that matched the target. */
  matched: string[];
}

export interface Simulation {
  index: IndexAt;
  recall: Recall;
  explain: RecallExplain;
  expect: ExpectResult | null;
  /** The view at the asked moment, when one was asked. */
  dated: Situation | null;
}

export interface RecordedTurn {
  runId: string;
  status: string;
  messageId: string;
  seq: number;
  text: string;
  at: Date;
  recalled: string[] | null;
}

export interface InspectInput {
  q: string;
  /** A thread to simulate the next owner turn of; null: a fresh session. */
  thread: string | null;
  /** A recorded owner message of that thread to replay (its id, text and time). */
  replay: string | null;
  /** The agent of a fresh session (default `main`). */
  agent: string | null;
  rev: string | null;
  compare: string | null;
  expect: string | null;
  /** The moment of the dated view: a local day (its end) or an ISO instant; null or absent: the turn's own clock. */
  at?: string | null;
  zone: string;
}

export interface Inspection {
  agentId: string;
  domain: string;
  threadId: string;
  messageId: string;
  text: string;
  now: Date;
  zone: string;
  /** fresh: a new session; frozen: the thread's stored pack; none: the thread has no frozen pack yet (empty used). */
  pack: { state: 'fresh' | 'frozen' | 'none'; items: string[] };
  /** The ids recalled on the thread's earlier turns (what recall leaves out as seen). */
  earlier: string[];
  thread: { id: string; agentId: string; domain: string; surface: string; openedAt: Date; closedAt: Date | null } | null;
  recorded: RecordedTurn[];
  /** The recorded turn being replayed, if any. */
  replayed: RecordedTurn | null;
  main: Simulation | null;
  other: Simulation | null;
}

/** An input error the page explains (code text only). */
export class InspectError extends Error {}

const ROLLBACK = Symbol('rollback');
const REV_RE = /^[0-9A-Za-z][0-9A-Za-z._/^~-]{0,199}$/;

/** `rev` / `compare` resolved: '' or `live` → the live index; `candidate` → the rebuild candidate's head; else a commit. */
async function resolveIndex(deps: KnowledgeDeps, rev: string | null): Promise<IndexAt> {
  const r = (rev ?? '').trim();
  if (r === '' || r === 'live') {
    const [row] = await deps.sql<{ head: string }[]>`SELECT head FROM knowledge_index`;
    return { commit: null, time: null, label: row ? `live index (HEAD ${row.head.slice(0, 10)})` : 'live index', candidate: false };
  }
  if (deps.knowledgeDir === null) throw new InspectError('Reading another revision needs the knowledge repository; this instance has none.');
  let target = r;
  let candidate = false;
  if (r === 'candidate') {
    if (deps.dataDir === null) throw new InspectError('No rebuild candidate: the data directory is unknown.');
    let status: { head?: unknown; phase?: unknown };
    try {
      status = JSON.parse(await readFile(join(deps.dataDir, 'rebuild', 'status.json'), 'utf8')) as typeof status;
    } catch {
      throw new InspectError('No rebuild candidate in this instance.');
    }
    if (typeof status.head !== 'string' || status.head === '') {
      throw new InspectError(`The rebuild candidate is incomplete (phase ${typeof status.phase === 'string' ? status.phase : 'unknown'}): it has no commit yet.`);
    }
    target = status.head;
    candidate = true;
  }
  if (!REV_RE.test(target)) throw new InspectError('That revision is not a commit of the knowledge repository.');
  const out = await git(deps.knowledgeDir, ['log', '-1', '--format=%H%x00%cI', target, '--']);
  const [commit = '', time = ''] = (out?.toString('utf8').trim() ?? '').split('\0');
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new InspectError('That revision is not a commit of the knowledge repository.');
  return { commit, time, candidate,
    label: candidate ? `rebuild candidate (not published) ${commit.slice(0, 10)}` : `revision ${commit.slice(0, 10)}` };
}

/** What an id of a turn refers to: a record id, or a file (`path` or `path#section`). */
function idRef(id: string): { kind: 'record' | 'file'; ref: string } {
  if (id.startsWith('today:')) return { kind: 'record', ref: id.slice(6) };
  if (id.startsWith('near:')) return { kind: 'record', ref: id.slice(5) };
  const entry = /^state:(.+):(?:open|closed):[0-9a-f]+$/.exec(id);
  if (entry?.[1]) return { kind: 'file', ref: entry[1] };
  if (id.startsWith('event:')) return { kind: 'record', ref: id.slice(6) };
  const active = /^active:\d{4}-\d{2}-\d{2}:(.+):[0-9a-f]{64}$/.exec(id);
  if (active?.[1]) return { kind: 'file', ref: active[1] };
  const prof = /^(?:profile|pair|pair-preview):(.+):[0-9a-f]{64}$/.exec(id);
  if (prof?.[1]) return { kind: 'file', ref: prof[1] };
  return isUuid(id) ? { kind: 'record', ref: id } : { kind: 'file', ref: id };
}

/** Does an id (or a pack item) stand for `target` (an id, a path or `path#section`)? */
function refersTo(id: string, target: string): boolean {
  if (id === target) return true;
  const { ref } = idRef(id);
  if (ref === target) return true;
  return !target.includes('#') && !isUuid(target) && ref.replace(/#\d+$/, '') === target;
}

async function expected(db: Db, target: string, sim: { recall: Recall; explain: RecallExplain }, ctx: {
  pack: readonly string[]; earlier: readonly string[]; domain: string; now: Date; dated: Situation | null }): Promise<ExpectResult> {
  const matched = sim.recall.ids.filter((id) => refersTo(id, target));
  if (matched.length > 0) return { target, state: 'recalled', reason: 'in the block of this turn', matched };
  if (ctx.pack.some((p) => refersTo(p, target))) return { target, state: 'present', reason: "already in the thread's frozen pack", matched };
  if (ctx.earlier.some((p) => refersTo(p, target))) {
    return { target, state: 'present', reason: 'already recalled on an earlier turn of this thread', matched };
  }
  const skipped = sim.explain.skipped.find((s) => refersTo(s.hit.id, target));
  if (skipped) return { target, state: 'skipped', reason: `skipped: ${SKIP_TEXT[skipped.reason]}`, matched };
  const view = ctx.dated ?? sim.explain.turn?.situation;
  const held = view?.withheld.find((w) => refersTo(w.id, target));
  if (held) return { target, state: 'absent', reason: `the dated view withholds this entry: its evidence is ${held.reason}`, matched };
  if (!isUuid(target)) {
    const m = /^(.*)#(\d+)$/.exec(target);
    const path = m?.[1] ?? target;
    const section = m?.[2] === undefined ? null : Number(m[2]);
    const [row] = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM knowledge_files
      WHERE path = ${path} AND (${section}::int IS NULL OR section = ${section}::int)`;
    if ((row?.n ?? 0) === 0) return { target, state: 'absent', reason: 'not in the index at this revision', matched };
    return { target, state: 'absent', reason: 'the retrieval path gives no reason', matched };
  }
  // A record: only the stored facts memory_search's own filters act on (erased, not current, the synthetic/real split).
  const synthetic = ctx.domain === 'synthetic';
  const [e] = await db<{ erased: boolean; domain: string }[]>`
    SELECT erased_at IS NOT NULL AS erased, domain FROM events WHERE id = ${target}::uuid`;
  if (e?.erased) return { target, state: 'absent', reason: 'the record is erased: memory_search never returns erased records', matched };
  if (e && (e.domain === 'synthetic') !== synthetic) {
    return { target, state: 'absent', reason: "the record is on the other side of this session's synthetic/real split", matched };
  }
  if (e) {
    const at = view?.at ?? ctx.now;
    const stored = (await recordStates(db, { about: '', at, known: view?.known ?? null, scope: null }, [target])).get(target.toLowerCase());
    if (stored?.state === 'later') {
      return { target, state: 'absent', reason: 'the record happened, or reached this instance, after the moment asked about', matched };
    }
    if (view?.exchanges.some((x) => x.records.some((r) => r.id === target.toLowerCase()))) {
      return { target, state: 'absent', reason: 'the dated view read the record, in a conversation around a match; the block shows only its closest messages', matched };
    }
  }
  const [c] = await db<{ status: string; current: boolean; domain: string }[]>`
    SELECT status, upper_inf(recorded) AS current, domain FROM claims WHERE id = ${target}::uuid`;
  if (c && (!c.current || !['observed', 'inferred', 'proposed', 'confirmed'].includes(c.status))) {
    return { target, state: 'absent', matched,
      reason: `the claim is ${c.current ? c.status : 'no longer current (superseded)'}: memory_search returns current beliefs only` };
  }
  if (c && (c.domain === 'synthetic') !== synthetic) {
    return { target, state: 'absent', reason: "the claim is on the other side of this session's synthetic/real split", matched };
  }
  const [msg] = await db<{ domain: string }[]>`
    SELECT t.domain FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.id = ${target}::uuid`;
  if (msg && (msg.domain === 'synthetic') !== synthetic) {
    return { target, state: 'absent', reason: "the message is on the other side of this session's synthetic/real split", matched };
  }
  if (!e && !c && !msg) return { target, state: 'absent', reason: 'no record with this id in this instance', matched };
  return { target, state: 'absent', reason: 'the retrieval path gives no reason', matched };
}

/**
 * Runs the inspection (the same turnRecall an owner turn runs) in a transaction that is always rolled back. Exported
 * for tests and for other views that want the structured result.
 */
export async function inspectRecall(deps: KnowledgeDeps, input: InspectInput): Promise<Inspection> {
  const mainIndex = input.q.trim() !== '' || input.replay ? await resolveIndex(deps, input.rev) : null;
  const otherIndex = mainIndex && input.compare && input.compare.trim() !== '' ? await resolveIndex(deps, input.compare) : null;
  let result: Inspection | null = null;
  try {
    await deps.sql.begin(async (tx) => {
      result = await inspectIn(tx, deps, input, mainIndex, otherIndex);
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
  if (result === null) throw new Error('recall inspection produced nothing');
  return result;
}

async function inspectIn(tx: TxSql, deps: KnowledgeDeps, input: InspectInput, mainIndex: IndexAt | null,
  otherIndex: IndexAt | null): Promise<Inspection> {
  let thread: Inspection['thread'] = null;
  let pack: Inspection['pack'] = { state: 'fresh', items: [] };
  let recorded: RecordedTurn[] = [];
  let agentId = (input.agent ?? '').trim() || 'main';
  let domain: string;
  let threadId: string = randomUUID();
  let messageId: string = randomUUID();
  let now = deps.now();
  let text = input.q;
  let replayed: RecordedTurn | null = null;
  if (input.thread !== null) {
    if (!isUuid(input.thread)) throw new InspectError('That is not a thread id.');
    const [t] = await tx<{ id: string; agent_id: string; domain: string; surface: string; opened_at: Date; closed_at: Date | null;
      pack: string | null; pack_items: string[] | null }[]>`
      SELECT id::text, agent_id, domain, surface, opened_at, closed_at, pack, pack_items FROM threads WHERE id = ${input.thread}::uuid`;
    if (!t) throw new InspectError('No thread with this id.');
    thread = { id: t.id, agentId: t.agent_id, domain: t.domain, surface: t.surface, openedAt: t.opened_at, closedAt: t.closed_at };
    agentId = t.agent_id;
    domain = t.domain;
    threadId = t.id;
    pack = t.pack === null ? { state: 'none', items: [] } : { state: 'frozen', items: t.pack_items ?? [] };
    recorded = (await tx<{ run_id: string; status: string; message_id: string; seq: number; text: string; at: Date;
      recalled: unknown }[]>`
      SELECT r.id::text AS run_id, r.status, m.id::text AS message_id, m.seq, m.text, m.at, r.context_manifest->'recalled' AS recalled
      FROM runs r JOIN messages m ON m.id = r.trigger_ref
      WHERE m.thread_id = ${t.id}::uuid AND r.trigger_kind = 'message' AND r.agent_id = ${t.agent_id}
      ORDER BY m.seq, r.started_at`).map((r) => ({ runId: r.run_id, status: r.status, messageId: r.message_id, seq: r.seq,
      text: r.text, at: r.at, recalled: Array.isArray(r.recalled) ? r.recalled.map(String) : null }));
    if (input.replay !== null) {
      if (!isUuid(input.replay)) throw new InspectError('That is not a message id.');
      const [m] = await tx<{ id: string; text: string; at: Date; author: string }[]>`
        SELECT id::text, text, at, author FROM messages WHERE id = ${input.replay}::uuid AND thread_id = ${t.id}::uuid`;
      if (!m || m.author !== 'owner') throw new InspectError('That message is not an owner turn of this thread.');
      messageId = m.id;
      now = m.at;
      if (text.trim() === '') text = m.text;
      replayed = recorded.filter((r) => r.messageId === m.id && r.status === 'ok').at(-1) ?? null;
    }
  } else if (agentId.startsWith('pl:')) {
    const [p] = await tx<{ domain: string | null }[]>`
      SELECT e.attrs->>'domain' AS domain FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
      WHERE a.alias_kind = 'project' AND a.value = ${agentId.slice(3)} AND e.kind = 'project'`;
    domain = p?.domain ?? 'synthetic';
  } else {
    domain = await ownerConversationDomain(tx);
  }
  const when = (input.at ?? '').trim();
  const asked = when === '' ? null : await moment(tx, when, input.zone);
  if (when !== '' && asked === null) throw new InspectError('That is not a day (YYYY-MM-DD) or an ISO time with its offset.');
  const earlier = thread ? await recalledInThread(tx, { threadId, agentId, messageId }) : [];
  const turn = { threadId, agentId, domain, messageId, text, pack: pack.items, clock: { now, zone: input.zone } };
  const simulate = async (db: Db, index: IndexAt): Promise<Simulation> => {
    const explain = recallExplain();
    const recall = await turnRecall(db, { ...turn, explain });
    const dated = asked === null ? null : await situationAt(db, { about: text, at: asked, known: asked, scope: sessionScope({ agentId, domain }),
      excludeThread: threadId });
    const expect = input.expect && input.expect.trim() !== ''
      ? await expected(db, input.expect.trim(), { recall, explain }, { pack: pack.items, earlier, domain, now, dated }) : null;
    return { index, recall, explain, expect, dated };
  };
  const at = async (index: IndexAt | null): Promise<Simulation | null> => {
    if (index === null || text.trim() === '') return null;
    if (index.commit === null || deps.knowledgeDir === null) return simulate(tx, index);
    return withIndexAt(tx, deps.knowledgeDir, index.commit, index.time ?? new Date(0).toISOString(), (sp) => simulate(sp, index));
  };
  const main = await at(mainIndex);
  const other = await at(otherIndex);
  return { agentId, domain, threadId, messageId, text, now, zone: input.zone, pack, earlier, thread, recorded, replayed, main, other };
}

// ───────────────────────────── rendering ─────────────────────────────

/** A link to the explorer for an id of a turn, a pack item or a hit; `rev`: the commit the index was read at. */
function idLink(id: string, state: State, rev: string | null): string {
  const { kind, ref } = idRef(id);
  const label = `<span class="k-ri-id">${esc(id)}</span>`;
  if (kind === 'record') return a(href('/knowledge/record', { id: ref }, state), label, 'data-k-item');
  const m = /^(.*)#(\d+)$/.exec(ref);
  const path = m?.[1] ?? ref;
  if (path === '' || path.startsWith('/') || path.includes('..')) return label;
  return a(href('/knowledge/doc', { path, section: m?.[2] ?? null, rev }, state), label, 'data-k-item');
}

function hitItem(h: MemoryHit, state: State, rev: string | null, zone: string, extra = ''): string {
  const what = h.type === 'claim' ? `claim · ${h.kind ?? ''} · ${h.status ?? ''}` : h.type;
  const who = h.type === 'file' ? '' : ` · ${esc(h.author ?? h.source)}`;
  return `<li>${badge(what, h.type === 'file' ? 'info' : h.type === 'claim' ? 'warn' : 'muted')}${idLink(h.id, state, rev)}
<span class="meta">${esc(stamp(h.occurred_at, zone))}${who}</span>${extra}<div class="k-ri-snip">${esc(h.snippet)}</div></li>`;
}

function idList(ids: readonly string[], state: State, rev: string | null): string {
  return `<ul class="k-ri-list">${ids.map((id) => `<li>${idLink(id, state, rev)}</li>`).join('')}</ul>`;
}

function blockPre(label: string, block: string): string {
  if (block === '') return `<p class="meta">${esc(label)}: empty (nothing new to recall, so the turn gets no block).</p>`;
  return `<p class="meta">${esc(label)} · ${esc(tokenEstimate(block))}</p><pre class="k-ri-block">${esc(block)}</pre>`;
}

/** A dated view: what each source reached, what is open or settled, and the conversations it read. */
export function situationView(v: Situation, shown: ReadonlySet<string>, state: State, rev: string | null, zone: string): string {
  const when = (d: Date | null): string => d === null ? 'never' : stamp(d, zone);
  const record = (id: string): string => a(href('/knowledge/record', { id }, state), `<span class="k-ri-id">${esc(id)}</span>`, 'data-k-item');
  const parts = [`<p class="meta">As of ${esc(stamp(v.at, zone))}${v.known ? `, with what had been received by ${esc(stamp(v.known, zone))}` : ''}.${
    v.subjects.length ? ` About ${v.subjects.map((x) => `${idLink(x.path, state, rev)}${x.ambiguous ? ' (several carry this name)' : ''}`).join(', ')}.` : ''}</p>`];
  parts.push(`<h4>Source coverage</h4><ul class="k-ri-list">${v.coverage.map((c) => `<li>${badge(c.gap ? 'stops earlier' : 'reaches this date', c.gap ? 'warn' : 'ok')}${
    esc(c.source)} <span class="meta">${esc(c.connector)} · last record ${esc(when(c.last))} · ${c.checked === null ? 'no sync report' : `synced ${esc(when(c.checked))}`}</span></li>`).join('')
    || '<li class="meta">No source had a record yet.</li>'}</ul>`);
  parts.push(`<h4>State (${v.entries.length})</h4>`, v.entries.length === 0 ? '<p class="meta">No journal entry about this.</p>'
    : `<ul class="k-ri-list">${v.entries.map((e) => `<li>${badge(e.status, e.status === 'open' ? 'warn' : e.status === 'closed' ? 'ok' : 'muted')}${
      e.mark ? badge(e.mark.nature, 'info') : ''}${idLink(e.id, state, rev)}<div class="k-ri-snip">${esc(e.text)}</div><p class="meta">${[
      e.mark?.waits ? `waits for: ${esc(e.mark.waits)}` : '', e.closedBy ? `closed ${esc(e.closedBy.day)} by ${idLink(e.closedBy.id, state, rev)}` : '',
      `rests on ${e.evidence.map(record).join(', ')}`, e.mark?.against?.length ? `against it: ${e.mark.against.map(record).join(', ')}` : '',
      e.changed.length ? `edited since: ${e.changed.map(record).join(', ')}` : '', e.missing.length ? `not stored here: ${e.missing.map(esc).join(', ')}` : '',
      e.since.length ? `later in the same conversation: ${e.since.map(record).join(', ')}` : ''].filter(Boolean).join(' · ')}</p></li>`).join('')}</ul>`);
  if (v.withheld.length) {
    parts.push(`<h4>Withheld (${v.withheld.length})</h4><ul class="k-ri-list">${v.withheld.map((w) => `<li>${idLink(w.id, state, rev)} <span class="k-ri-reason">its evidence is ${
      esc(w.reason)}</span></li>`).join('')}</ul>`);
  }
  const why = { match: 'matches the question', cited: 'cited', later: 'later, same words', around: 'around' } as const;
  parts.push(`<h4>Conversations read (${v.exchanges.length})</h4>`, v.exchanges.map((x) => `<details><summary>${esc(`${x.source} · ${x.title ?? x.conversation}`)} (${
    x.records.length})</summary><ul class="k-ri-list">${x.records.map((r) => `<li>${badge(why[r.why], r.why === 'around' ? 'muted' : 'info')}${
    shown.has(`near:${r.id}`) ? badge('in this turn', 'ok') : ''}${record(r.id)} <span class="meta">${esc(stamp(r.at, zone))} · ${esc(r.author ?? 'unknown')}${
    r.edited ? ' · edited' : ''}</span><div class="k-ri-snip">${esc(r.text)}</div></li>`).join('')}</ul></details>`).join('') || '<p class="meta">None.</p>');
  return parts.join('\n');
}

function simulationView(s: Simulation, x: Inspection, state: State): string {
  const rev = s.index.commit;
  const { recall, explain } = s;
  const turn = explain.turn;
  const parts: string[] = [];
  parts.push(`<h3>What retrieval added (${recall.ids.length} id${recall.ids.length === 1 ? '' : 's'})</h3>`);
  parts.push(explain.hits.length === 0 ? '<p class="meta">memory_search found nothing new for this question.</p>'
    : `<ol class="k-ri-list">${explain.hits.map((h) => hitItem(h, state, rev, x.zone)).join('')}</ol>`);
  if (turn) {
    const shown = turn.profiles.filter((p) => p.shown);
    const seen = turn.profiles.filter((p) => !p.shown);
    parts.push(`<h3>Profiles and relationships named in the question</h3>`);
    parts.push(turn.profiles.length === 0 ? '<p class="meta">No profile title appears in the question.</p>'
      : `<ul class="k-ri-list">${[...shown, ...seen].map((p) => `<li>${badge(p.shown ? 'in this turn' : 'shown on an earlier turn',
        p.shown ? 'ok' : 'muted')}${idLink(p.id, state, rev)} <span class="meta">${esc(tokenEstimate(p.text))}</span></li>`).join('')}</ul>`);
    parts.push(`<h3>Active journal (${esc(turn.day)})</h3>`);
    parts.push(turn.journal.length === 0 ? '<p class="meta">No active journal entry.</p>'
      : `<ul class="k-ri-list">${turn.journal.map((j) => `<li>${badge(j.shown ? 'in this turn' : 'already seen', j.shown ? 'ok' : 'muted')}${
        idLink(j.id, state, rev)}<div class="k-ri-snip">${esc(j.text)}</div></li>`).join('')}</ul>`);
    parts.push(`<h3>Today's observations</h3>`);
    parts.push(turn.today.length === 0 ? '<p class="meta">No observation today so far.</p>'
      : `<ul class="k-ri-list">${turn.today.map((t) => `<li>${badge(t.shown ? 'in this turn' : 'already seen', t.shown ? 'ok' : 'muted')}${
        idLink(t.id, state, rev)} <span class="meta">${esc(stamp(t.at, x.zone))} · ${esc(t.author ?? t.source)}</span><div class="k-ri-snip">${
        esc(t.text)}</div></li>`).join('')}</ul>`);
  }
  if (s.dated) parts.push('<h3>The situation at the moment asked</h3>', situationView(s.dated, new Set(), state, rev, x.zone));
  if (turn) parts.push(`<h3>The situation behind this turn</h3>`, situationView(turn.situation, new Set(turn.situationIds), state, rev, x.zone));
  parts.push(`<h3>Skipped (${explain.skipped.length})</h3>`);
  parts.push(explain.skipped.length === 0 ? '<p class="meta">memory_search returned nothing the conversation had already seen.</p>'
    : `<ul class="k-ri-list">${explain.skipped.map((k) => hitItem(k.hit, state, rev, x.zone,
      ` <span class="k-ri-reason">${esc(SKIP_TEXT[k.reason])}</span>`)).join('')}</ul>`);
  parts.push(`<h3>The block the agent gets</h3>`);
  parts.push(blockPre('This turn', recall.block));
  if (recall.freshBlock !== undefined && recall.freshBlock !== recall.block) {
    parts.push(blockPre('A new engine session gets instead (the whole day context again)', recall.freshBlock));
  }
  return parts.join('\n');
}

function expectView(e: ExpectResult, x: Inspection, state: State, rev: string | null): string {
  const tone = e.state === 'recalled' ? 'ok' : e.state === 'present' ? 'info' : 'err';
  const label = e.state === 'recalled' ? 'recalled' : e.state === 'present' ? 'already present' : 'missing';
  const flag = e.state === 'recalled' || e.state === 'present' ? ''
    : ` ${a(href('/knowledge/feedback/new', { kind: 'missing', q: x.text, target: e.target, rev }, {}), 'Flag as missing')}`;
  return `<div class="item"><strong>Expected: </strong>${idLink(e.target, state, rev)} ${badge(label, tone)}
<p class="meta">${esc(e.reason)}${e.matched.length ? ` (${e.matched.map(esc).join(', ')})` : ''}</p>${flag}</div>`;
}

function diffView(a1: Simulation, b1: Simulation, x: Inspection, state: State): string {
  const A = a1.recall.ids;
  const B = b1.recall.ids;
  const added = B.filter((id) => !A.includes(id));
  const removed = A.filter((id) => !B.includes(id));
  const moved = B.filter((id) => A.includes(id) && A.indexOf(id) !== B.indexOf(id));
  const list = (ids: string[], sim: Simulation, what: string, fmt?: (id: string) => string): string => ids.length === 0 ? ''
    : `<h4>${esc(what)} (${ids.length})</h4><ul class="k-ri-list">${ids.map((id) => `<li>${idLink(id, state, sim.index.commit)}${
      fmt ? ` <span class="meta">${esc(fmt(id))}</span>` : ''}</li>`).join('')}</ul>`;
  const same = added.length + removed.length + moved.length === 0;
  return `<section class="item"><h2>Compared with ${esc(b1.index.label)}</h2>
<p class="meta">The same question, clock, zone and thread inputs against the other index.${same
  ? (a1.recall.block === b1.recall.block ? ' Same ids and the same block.' : ' Same ids, but the block text differs.') : ''}</p>
${list(added, b1, `Only in ${b1.index.label}`)}${list(removed, a1, `Only in ${a1.index.label}`)}${
  list(moved, b1, 'Moved', (id) => `#${A.indexOf(id) + 1} → #${B.indexOf(id) + 1}`)}
<details><summary>Details at ${esc(b1.index.label)}</summary>${simulationView(b1, x, state)}</details></section>`;
}

function formView(x: { q: string; thread: string; agent: string; rev: string; compare: string; expect: string; at: string; replay: string },
  threads: { id: string; agent_id: string; opened_at: Date; closed_at: Date | null; first: string | null }[],
  agents: string[], zone: string): string {
  const field = (name: string, label: string, value: string, hint: string, list = ''): string =>
    `<div><label for="k-ri-${name}">${esc(label)}</label><input type="text" id="k-ri-${name}" name="${name}" value="${esc(value)}"${
      list ? ` list="${list}"` : ''} autocomplete="off"><span class="meta">${hint}</span></div>`;
  return `<form class="k-ri-form" method="get" action="/knowledge/recall">
<div><label for="k-ri-q">Question (as the owner would write it)</label><textarea id="k-ri-q" name="q">${esc(x.q)}</textarea></div>
<div class="k-ri-row">
${field('thread', 'Thread', x.thread, 'empty: a fresh session', 'k-ri-threads')}
${field('agent', 'Agent (fresh session)', x.agent, 'default main', 'k-ri-agents')}
${field('rev', 'Index revision', x.rev, 'a commit, <code>candidate</code>; empty: live')}
${field('compare', 'Compare with', x.compare, 'a commit, <code>candidate</code> or <code>live</code>')}
${field('at', 'Situation as of', x.at, 'a day (YYYY-MM-DD, its end) or an ISO time; empty: now')}
${field('expect', 'Expected', x.expect, 'an id, a path or <code>path#section</code>')}
</div>${x.replay ? `<input type="hidden" name="replay" value="${esc(x.replay)}">` : ''}
<datalist id="k-ri-threads">${threads.map((t) => `<option value="${esc(t.id)}">${esc(`${t.agent_id} · ${stamp(t.opened_at, zone)}${
  t.closed_at ? ' · closed' : ''}${t.first ? ` · ${t.first}` : ''}`)}</option>`).join('')}</datalist>
<datalist id="k-ri-agents">${agents.map((id) => `<option value="${esc(id)}"></option>`).join('')}</datalist>
<div class="buttons"><button type="submit">Inspect recall</button></div></form>`;
}

function recordedView(x: Inspection, state: State): string {
  if (!x.thread) return '';
  const items = x.recorded.map((r) => `<li>${badge(`run ${r.status}`, r.status === 'ok' ? 'ok' : 'muted')}<span class="meta">#${r.seq} · ${
    esc(stamp(r.at, x.zone))}</span><div class="k-ri-snip">${esc(r.text)}</div>${r.recalled === null
    ? '<p class="meta">No recall recorded on this run.</p>'
    : `<p class="meta">Recorded recall: ${r.recalled.length} id${r.recalled.length === 1 ? '' : 's'}</p>${idList(r.recalled, state, null)}`}
${a(href('/knowledge/recall', { thread: x.thread?.id ?? null, replay: r.messageId, q: null }, state), 'Replay this turn')}</li>`);
  return `<h2>Recorded turns</h2><p class="meta">What the thread's runs stored in <code>context_manifest.recalled</code>.</p>${
    items.length ? `<ul class="k-ri-list">${items.join('')}</ul>` : '<p class="meta">No recorded turn yet.</p>'}`;
}

function inspectionView(x: Inspection, state: State): string {
  const parts: string[] = [];
  const sim = x.main;
  if (sim) {
    const replay = x.recorded.some((r) => r.messageId === x.messageId);
    parts.push(`<p>${badge(replay ? 'simulation (replay of a recorded turn)' : 'simulation', 'warn')}<span class="meta">Nothing is stored:
 the queries run in a transaction that is rolled back. No model call.</span></p>`);
    parts.push(`<dl class="k-ri-inputs"><dt>Agent</dt><dd>${esc(x.agentId)}</dd><dt>Domain</dt><dd>${esc(x.domain)}</dd>
<dt>Session</dt><dd>${x.thread ? `thread ${esc(x.thread.id)}` : 'fresh session'}</dd>
<dt>Clock</dt><dd>${esc(stamp(x.now, x.zone))} (${esc(x.zone)})</dd><dt>Index</dt><dd>${esc(sim.index.label)}</dd></dl>`);
    if (sim.expect) parts.push(expectView(sim.expect, x, state, sim.index.commit));
  }
  if (x.thread || sim) {
    const packLabel = x.pack.state === 'fresh' ? 'A fresh session has an empty pack.'
      : x.pack.state === 'none' ? 'This thread has no frozen pack yet (its first turn builds one); the simulation uses an empty one.'
      : `The thread's frozen pack holds ${x.pack.items.length} item${x.pack.items.length === 1 ? '' : 's'}.`;
    parts.push(`<h2>Already present in the conversation</h2><p class="meta">${esc(packLabel)}</p>${
      x.pack.items.length ? `<details><summary>Frozen pack items</summary>${idList(x.pack.items, state, null)}</details>` : ''}${
      x.earlier.length ? `<details><summary>Recalled on earlier turns (${x.earlier.length})</summary>${idList(x.earlier, state, null)}</details>`
        : x.thread ? '<p class="meta">Nothing recalled on earlier turns.</p>' : ''}`);
  }
  if (sim) {
    if (x.replayed && x.replayed.recalled) {
      const rec = x.replayed.recalled;
      const same = rec.length === sim.recall.ids.length && rec.every((id, i) => sim.recall.ids[i] === id);
      parts.push(`<div class="item">${badge('recorded turn', 'info')}<span class="meta">${same
        ? 'The simulation returns exactly the ids the run recorded.'
        : `The run recorded ${rec.length} id${rec.length === 1 ? '' : 's'}; the simulation differs (the index or the data changed since).`}</span></div>`);
    }
    parts.push(`<h2>What the agent would get at ${esc(sim.index.label)}</h2>`);
    parts.push(simulationView(sim, x, state));
    if (x.other) parts.push(diffView(sim, x.other, x, state));
  }
  return parts.join('\n');
}

async function formData(deps: KnowledgeDeps): Promise<{ threads: { id: string; agent_id: string; opened_at: Date;
  closed_at: Date | null; first: string | null }[]; agents: string[] }> {
  // The pickers list the newest threads for convenience; any thread id can be typed in.
  const threads = await deps.sql<{ id: string; agent_id: string; opened_at: Date; closed_at: Date | null; first: string | null }[]>`
    SELECT t.id::text, t.agent_id, t.opened_at, t.closed_at,
      (SELECT left(m.text, 80) FROM messages m WHERE m.thread_id = t.id AND m.author = 'owner' ORDER BY m.seq LIMIT 1) AS first
    FROM threads t ORDER BY t.opened_at DESC, t.id DESC LIMIT 50`;
  const agents = (await deps.sql<{ id: string }[]>`
    SELECT id FROM agents WHERE runtime = 'agent' AND status = 'active' ORDER BY id`).map((r) => r.id);
  return { threads, agents };
}

const param = (u: URL, k: string): string => (u.searchParams.get(k) ?? '').trim();

async function recallPage(deps: KnowledgeDeps, req: KnowledgeRequest) {
  const u = req.url;
  const state = stateOf(u);
  const raw = { q: u.searchParams.get('q') ?? '', thread: param(u, 'thread'), agent: param(u, 'agent'), rev: param(u, 'rev'),
    compare: param(u, 'compare'), expect: param(u, 'expect'), at: param(u, 'at'), replay: param(u, 'replay') };
  const { threads, agents } = await formData(deps);
  const form = formView(raw, threads, agents, req.timeZone);
  const intro = `<h1>Recall inspector</h1><p class="meta">What the agent would retrieve for a question: the same code as an owner
 turn (turnRecall), read-only.</p>`;
  if (raw.q.trim() === '' && raw.thread === '') {
    return knowledgeBody('recall', state, `${intro}${form}${emptyState('Ask a question to inspect',
      'Type a question as you would ask the main agent. Pick a thread to see what its next turn would get, given its frozen pack and earlier recalls.')}`);
  }
  let x: Inspection;
  try {
    x = await inspectRecall(deps, { q: raw.q, thread: raw.thread || null, replay: raw.replay || null, agent: raw.agent || null,
      rev: raw.rev || null, compare: raw.compare || null, expect: raw.expect || null, at: raw.at || null, zone: req.timeZone });
  } catch (err) {
    if (!(err instanceof InspectError)) throw err;
    return { status: 400, body: knowledgeBody('recall', state, `${intro}${form}<p class="notice error">${esc(err.message)}</p>`) };
  }
  const aside = x.thread ? recordedView(x, state) : null;
  return knowledgeBody('recall', state, `${intro}${form}${inspectionView(x, state)}`, aside);
}

export const routes: KnowledgeHandler = async (deps, req) => {
  if (req.path !== '/knowledge/recall') return null;
  if (req.method !== 'GET') return null;
  const out = await recallPage(deps, req);
  return typeof out === 'string' ? { kind: 'page', title: 'Recall inspector', body: out }
    : { kind: 'page', status: out.status, title: 'Recall inspector', body: out.body };
};
