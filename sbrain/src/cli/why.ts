// `sbrain why <id> [--json]` (life-context design §3.2; MEMORY §8.10; D-378). What an item rests on and what rests on
// it: its sources, its basis, its reasoning, its status history, its dependents and its suspect flags. The id is a claim
// (any version), a task (a commitments row), a knowledge file section (`<path>#<n>`) or an event (what was derived from
// it). Read-only: one `read only` transaction (test/writers.test.ts keeps write statements out of this file).

import type { Db, Sql } from '../core/db.js';

export const WHY_USAGE = `usage: sbrain why <id> [--json]
  <id>    a claim, a task (commitment), an event, or a knowledge file section <path>#<n>
  --json  one JSON object instead of lines`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WhyIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

interface Dep {
  kind: string;
  id: string;
  role: string;
  run_id: string | null;
}

export interface WhyReport {
  kind: 'claim' | 'task' | 'file' | 'event';
  id: string;
  head: Record<string, unknown>;
  sources: Dep[];
  basis: Dep[];
  dependents: Dep[];
  history: Record<string, unknown>[];
  revisions: Record<string, unknown>[];
  suspect: { cause: string; home: string; since: string }[];
}

const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : d === null || d === undefined ? null : String(d));

/** The report for one item, or null when nothing has that id. */
export async function whyReport(db: Db, id: string): Promise<WhyReport | null> {
  let kind: WhyReport['kind'];
  let head: Record<string, unknown>;
  let history: Record<string, unknown>[] = [];
  if (UUID_RE.test(id)) {
    id = id.toLowerCase();
    const [c] = await db<Record<string, unknown>[]>`
      SELECT kind, status, origin, text, attrs, lineage_id::text AS lineage, upper_inf(recorded) AS current,
             valid::text AS valid, author FROM claims WHERE id = ${id}`;
    const [t] = c ? [] : await db<Record<string, unknown>[]>`
      SELECT status, side, text, due_at, rev, belief, why, look_again_at, look_again_why, thread_key FROM commitments WHERE id = ${id}`;
    const [e] = c || t ? [] : await db<Record<string, unknown>[]>`
      SELECT source_id, thread_key, occurred_at, left(text, 200) AS text FROM events WHERE id = ${id}`;
    if (c) {
      kind = 'claim';
      head = c;
      history = await db<Record<string, unknown>[]>`
        SELECT t.at, c.id::text AS claim, t.from_status, t.to_status, t.actor FROM claim_transitions t JOIN claims c ON c.id = t.claim_id
        WHERE c.lineage_id = ${c['lineage'] as string} ORDER BY t.at, t.id`;
    } else if (t) {
      kind = 'task';
      head = t;
      history = await db<Record<string, unknown>[]>`
        SELECT rev, at, status, text, due_at, belief, why, actor FROM commitment_revisions WHERE commitment_id = ${id} ORDER BY rev`;
    } else if (e) {
      kind = 'event';
      head = e;
    } else {
      return null;
    }
  } else if (/#\d+$/.test(id)) {
    kind = 'file';
    const [f] = await db<Record<string, unknown>[]>`
      SELECT heading, left(text, 200) AS text, commit FROM knowledge_files
      WHERE path = ${id.replace(/#\d+$/, '')} AND section = ${Number(id.replace(/^.*#/, ''))}`;
    head = f ?? {};
    const [any] = f ? [f] : await db`SELECT 1 FROM derived_from WHERE (item_kind = 'file' AND item_id = ${id}) OR (on_kind = 'file' AND on_id = ${id}) LIMIT 1`;
    if (!any) return null;
  } else {
    return null;
  }
  const own = kind === 'event' ? [] : await db<Dep[]>`
    SELECT on_kind AS kind, on_id AS id, role, run_id::text FROM derived_from
    WHERE item_kind = ${kind} AND item_id = ${id} ORDER BY role, on_kind, on_id`;
  // A claim's dependents may name any version of its lineage.
  const ids = kind === 'claim'
    ? (await db<{ id: string }[]>`SELECT id::text FROM claims WHERE lineage_id = ${head['lineage'] as string}`).map((r) => r.id)
    : [id];
  const dependents = await db<Dep[]>`
    SELECT item_kind AS kind, item_id AS id, role, run_id::text FROM derived_from
    WHERE on_kind = ${kind} AND on_id = ANY(${ids}::text[]) ORDER BY item_kind, item_id`;
  const revisions = kind === 'event' ? [] : await db<Record<string, unknown>[]>`
    SELECT cause::text, change, new_id, actor, why, at FROM revision_log
    WHERE item_kind = ${kind} AND (item_id = ANY(${ids}::text[])) ORDER BY at, cause`;
  const suspect = kind === 'event' ? [] : (await db<{ cause: string; home: string; since: Date }[]>`
    SELECT cause::text, home, since FROM suspects WHERE item_kind = ${kind} AND item_id = ${id} AND outcome IS NULL ORDER BY since`)
    .map((s) => ({ cause: s.cause, home: s.home, since: iso(s.since) ?? '' }));
  return { kind, id, head, sources: own.filter((r) => r.role === 'source'), basis: own.filter((r) => r.role === 'basis'),
    dependents: [...dependents], history: [...history], revisions: [...revisions], suspect };
}

function clip(v: unknown, n = 160): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  const one = (s ?? '').replace(/\s+/g, ' ');
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

export function renderWhy(r: WhyReport): string[] {
  const h = r.head;
  const lines: string[] = [];
  if (r.kind === 'claim') {
    const attrs = (h['attrs'] ?? {}) as Record<string, unknown>;
    lines.push(`claim ${r.id} · ${String(h['kind'])} · ${String(h['status'])} · ${h['current'] ? 'current' : 'not current'} · origin ${String(h['origin'])}`);
    lines.push(`  text: ${clip(h['text'])}`);
    if (attrs['why'] !== undefined) lines.push(`  why: ${clip(attrs['why'])}`);
    if (r.kind === 'claim' && String(h['kind']) === 'episode') lines.push(`  when: ${String(h['valid'])}${attrs['mode'] ? ` · ${String(attrs['mode'])}` : ''}`);
  } else if (r.kind === 'task') {
    lines.push(`task ${r.id} · ${String(h['status'])} · rev ${String(h['rev'])} · ${String(h['side'])}${h['belief'] ? ` · ${String(h['belief'])}` : ''}`);
    lines.push(`  text: ${clip(h['text'])}`);
    if (h['why']) lines.push(`  why: ${clip(h['why'])}`);
    if (h['due_at']) lines.push(`  due: ${iso(h['due_at'])}`);
    if (h['look_again_at']) lines.push(`  look again: ${iso(h['look_again_at'])}${h['look_again_why'] ? ` (${clip(h['look_again_why'], 100)})` : ''}`);
  } else if (r.kind === 'file') {
    lines.push(`file section ${r.id}${h['heading'] ? ` · ## ${String(h['heading'])}` : ''}${h['commit'] ? ` · at ${String(h['commit']).slice(0, 12)}` : ''}`);
  } else {
    lines.push(`event ${r.id} · ${String(h['source_id'])} · ${iso(h['occurred_at'])}`);
    lines.push(`  text: ${clip(h['text'])}`);
  }
  for (const s of r.suspect) lines.push(`  SUSPECT since ${s.since}: cause ${s.cause} (recheck by ${s.home})`);
  const deps = (title: string, rows: Dep[]): void => {
    if (rows.length === 0) return;
    lines.push(`${title}:`);
    for (const d of rows) lines.push(`  ${d.kind} ${d.id}${title === 'dependents' ? ` (${d.role})` : ''}`);
  };
  deps('sources', r.sources);
  deps('basis', r.basis);
  if (r.history.length > 0) {
    lines.push('history:');
    for (const e of r.history) {
      lines.push(r.kind === 'claim'
        ? `  ${iso(e['at'])} ${String(e['claim'])} ${String(e['from_status'] ?? '∅')} → ${String(e['to_status'])} (${String(e['actor'])})`
        : `  rev ${String(e['rev'])} ${iso(e['at'])} ${String(e['status'])}${e['belief'] ? ` · ${String(e['belief'])}` : ''}${e['actor'] ? ` (${String(e['actor'])})` : ''}: ${clip(e['text'], 100)}`);
    }
  }
  if (r.revisions.length > 0) {
    lines.push('revisions:');
    for (const v of r.revisions) {
      lines.push(`  ${iso(v['at'])} ${String(v['change'])} by ${String(v['actor'])} · cause ${String(v['cause'])}${v['new_id'] ? ` → ${String(v['new_id'])}` : ''}${v['why'] ? `: ${clip(v['why'], 120)}` : ''}`);
    }
  }
  deps('dependents', r.dependents);
  return lines;
}

export async function runWhy(argv: readonly string[], sql: Sql, io: WhyIo): Promise<number> {
  const ids = argv.filter((a) => !a.startsWith('--'));
  const flags = argv.filter((a) => a.startsWith('--'));
  const [id] = ids;
  if (ids.length !== 1 || id === undefined || flags.some((f) => f !== '--json')) {
    io.err(WHY_USAGE);
    return 64;
  }
  const r = await sql.begin('isolation level repeatable read read only', (tx) => whyReport(tx, id)) as WhyReport | null;
  if (r === null) {
    io.err(`no claim, task, event or file section matches ${id}`);
    return 1;
  }
  if (flags.includes('--json')) io.out(JSON.stringify(r));
  else for (const l of renderWhy(r)) io.out(l);
  return 0;
}
