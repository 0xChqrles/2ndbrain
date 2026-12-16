// The `state` comparison (issue #105, D-425; evals/README.md): the same question, the same stored records and the same
// pinned files, read by the reader before dated state (`current`, D-421) and by the one with it (`candidate`, D-422).
// Worlds and cases are data (evals/state.json), all synthetic. The expectations stay here: a reader gets the question, the
// files and the database, nothing else. It scores the premises and their consequences, never whether an imagined future
// comes true, and reports each kind of failure separately:
//   missed       a decisive record the final call could not read in its own words
//   conditions   a condition or the promise attached to it absent from the answer
//   unsupported  a premise missing or an assertion the records do not carry
//   citations    the decisive record not cited, or one cited that says something else or came later than the answer's date
//   branches     in a scenario, a consequence that does not follow, or an assumption told as a fact
// Live only (it measures a model): test/state.test.ts runs the same worlds with scripted answers in CI.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Sql } from '../../core/db.js';
import { sha256 } from '../../core/hash.js';
import type { Answer } from '../../cockpit/web/knowledge/ask.js';
import { latestMessages, originals } from '../../cockpit/web/knowledge/ask.js';
import { snapshotEvidence } from '../../cockpit/web/knowledge/evidence.js';
import { memoryReader } from '../../cockpit/web/knowledge/memory-reader.js';
import { reachOf, readerTrace, type ReaderTrace } from '../../cockpit/web/knowledge/trace.js';
import { recordStates } from '../../gate/state.js';
import type { ArchiveCall } from '../../orch/archive-input.js';
import { localDate } from '../../orch/day.js';
import { EVALS_DIR } from './dataset.js';

const Instant = z.iso.datetime({ offset: true });
const Check = z.strictObject({ name: z.string(), re: z.string().transform((s) => new RegExp(s, 'i')) });
const Keys = z.array(z.string());
const World = z.strictObject({
  zone: z.string(),
  sources: z.array(z.strictObject({ id: z.string(), connector: z.string() })),
  people: z.array(z.strictObject({ key: z.string(), name: z.string() })),
  /** `only`: stored when the case asks for that change; `received`: when sbrain got it (default: when it happened). */
  records: z.array(z.strictObject({ key: z.string(), source: z.string(), thread: z.string(), at: Instant, by: z.string(), text: z.string(),
    only: z.string().optional(), received: Instant.optional() })),
  /** `{{key}}` is a record's id, `{{@key}}` a person's. `from`: written that day. `big`: a file larger than one call. */
  files: z.array(z.strictObject({ path: z.string(), body: z.string().optional(), from: z.iso.date().optional(), big: z.boolean().optional(),
    title: z.string().optional(), line: z.string().optional() })),
  volume: z.strictObject({ source: z.string(), thread: z.string(), by: z.string(), at: Instant, count: z.number(), text: z.string() }).optional(),
  copies: z.strictObject({ count: z.number(), path: z.string(), body: z.string() }).optional(),
});
const Case = z.strictObject({
  id: z.string(), world: z.string(), question: z.string(), now: Instant, known: Instant.optional(),
  /** Written after the readers' instructions, and never used to change them. */
  heldOut: z.boolean().default(false),
  with: Keys.default([]), without: Keys.default([]), big: z.boolean().default(false), volume: z.boolean().default(false),
  expect: z.strictObject({ cite: Keys, notCited: Keys.default([]), unseen: Keys.default([]), asOf: z.iso.date().optional(),
    projection: z.boolean().default(false), premises: z.array(Check).default([]), conditions: z.array(Check).default([]),
    never: z.array(Check).default([]), branches: z.array(Check).default([]) }),
});
export type StateWorld = z.infer<typeof World>;
export type StateCase = z.infer<typeof Case>;

export function loadStateEval(dir: string = EVALS_DIR): { worlds: Record<string, StateWorld>; cases: StateCase[] } {
  return z.strictObject({ worlds: z.record(z.string(), World), cases: z.array(Case) }).parse(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')));
}

export interface SeededCase {
  ids: ReadonlyMap<string, string>;
  files: Map<string, string>;
  at: Date;
  known: Date | null;
}

/** Stores one case's records in an empty, migrated database and returns its pinned files. */
export async function seedStateCase(sql: Sql, w: StateWorld, c: Pick<StateCase, 'now' | 'known' | 'with' | 'without' | 'big' | 'volume'>): Promise<SeededCase> {
  const ids = new Map<string, string>();
  for (const s of w.sources) {
    await sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
      VALUES (${s.id}, ${s.connector}, ${s.id}, 'personal', ARRAY['in','out'], 'active', 'owner')`;
  }
  // Each connector was running until the case's moment, so a snapshot that stops earlier shows as a gap.
  await sql`INSERT INTO source_cursors (source_id, cursor_key, value, updated_at) SELECT id, '_alive', 'running', ${c.now} FROM sources WHERE id <> 'sim'`;
  for (const p of w.people) {
    const [row] = await sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('person', ${p.name}) RETURNING id::text`;
    ids.set('@' + p.key, row!.id);
  }
  const v = c.volume ? w.volume : undefined;
  const records = [
    ...w.records.filter((r) => (!r.only || c.with.includes(r.only)) && !c.without.includes(r.key) && Date.parse(r.received ?? r.at) <= Date.parse(c.now)),
    ...Array.from({ length: v?.count ?? 0 }, (_, i) => ({ ...v!, key: `volume-${i}`, at: new Date(Date.parse(v!.at) + i * 60_000).toISOString(),
      text: v!.text.replaceAll('{n}', String(i + 1)), received: undefined as string | undefined })),
  ];
  for (const r of records) {
    const [raw] = await sql<{ id: string }[]>`INSERT INTO raw_inbound (source_id, account, external_id, received_at, payload)
      VALUES (${r.source}, 'eval', ${r.key}, ${r.received ?? r.at}, '{}') RETURNING id::text`;
    const owner = r.by === 'owner';
    const [e] = await sql<{ id: string }[]>`
      INSERT INTO events (id, raw_id, source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text, content_hash, origin)
      VALUES (uuidv7(${r.received ?? r.at}::timestamptz - clock_timestamp()), ${raw!.id}, ${r.source}, 'personal', ${owner ? 'out' : 'in'}, ${r.key}, 1, ${r.at}, ${r.source + ':' + r.thread},
        ${owner ? null : ids.get('@' + r.by) ?? null}, ${r.text}, ${sha256(r.text)}, ${owner ? 'owner' : 'external'}) RETURNING id::text`;
    ids.set(r.key, e!.id);
  }
  const at = new Date(c.now);
  const known = c.known ? new Date(c.known) : null;
  const pinned = localDate(known ?? at, w.zone);
  const fill = (s: string): string => s.replace(/\{\{([^}]+)\}\}/g, (_, k: string) => ids.get(k) ?? `missing ${k}`);
  const files = new Map<string, string>();
  for (const f of w.files) {
    if ((f.from ?? '') > pinned || (f.big && !c.big)) continue;
    files.set(f.path, f.big ? `# ${f.title}\n## Notes\n${Array.from({ length: 1_600 }, (_, i) => '- ' + f.line!.replaceAll('{n}', String(i + 1))).join('\n')}` : fill(f.body!));
  }
  for (let i = 1; c.volume && i <= (w.copies?.count ?? 0); i++) {
    files.set(w.copies!.path.replace('{n}', String(i)), fill(w.copies!.body.replaceAll('{n}', String(i))));
  }
  return { ids, files, at, known };
}

export type Arm = 'current' | 'candidate';

export async function readCase(sql: Sql, arm: Arm, w: StateWorld, c: Pick<StateCase, 'question'>, s: SeededCase, call: ArchiveCall)
  : Promise<{ answer: Answer[]; trace: ReaderTrace }> {
  const trace = readerTrace(c.question);
  const options = { question: c.question, history: [], date: localDate(s.at, w.zone), trace };
  const answer = await memoryReader(s.files, [])(call, arm === 'candidate'
    ? { ...options, evidence: snapshotEvidence(sql, { at: s.at, known: s.known, zone: w.zone, files: s.files }) }
    : { ...options, messages: (q) => originals(sql, q), latestMessages: await latestMessages(sql) });
  return { answer, trace };
}

export interface CaseScore { missed: string[]; conditions: string[]; unsupported: string[]; citations: string[]; branches: string[] }
const fold = (t: string): string => t.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[’‘]/g, "'").toLowerCase();

export async function scoreCase(sql: Sql, c: StateCase, s: SeededCase, r: { answer: Answer[]; trace: ReaderTrace }): Promise<CaseScore> {
  const e = c.expect;
  const said = fold(r.answer.map((a) => [a.text, a.detail].filter(Boolean).join(' ')).join('\n'));
  const states = await recordStates(sql, { about: '', at: s.at, known: s.known, scope: null }, s.ids.values());
  const reach = (k: string) => reachOf(r.trace, s.ids.get(k) ?? '', states.get(s.ids.get(k) ?? ''));
  const cited = (k: string): boolean => r.answer.some((a) => a.sources.some((p) => p.href.endsWith(s.ids.get(k) ?? '\0')));
  const lacks = (checks: StateCase['expect']['premises']): string[] => checks.filter((x) => !x.re.test(said)).map((x) => x.name);
  const visible = (k: string): boolean => r.trace.calls.some((x) => x.sent.some((p) => p.href.endsWith(s.ids.get(k) ?? '\0')));
  return {
    missed: e.cite.filter((k) => !['cited', 'not cited'].includes(reach(k))).map((k) => `${k}: ${reach(k)}`),
    conditions: lacks(e.conditions),
    unsupported: [...lacks(e.premises).map((n) => `absent: ${n}`), ...e.never.filter((x) => x.re.test(said)).map((x) => x.name),
      ...e.unseen.filter(visible).map((k) => `saw ${k}, outside the snapshot`)],
    citations: [...e.cite.filter((k) => !cited(k)).map((k) => `${k} not cited`), ...e.notCited.filter(cited).map((k) => `cites ${k}`)],
    branches: [...lacks(e.branches), ...(e.projection && r.answer.every((a) => a.basis === 'fact') ? ['the scenario is told as fact'] : [])],
  };
}

export interface StateResult { case: string; arm: Arm; score: CaseScore; answer: { text: string; detail: string; basis: string | null; asOf: string | null;
  sources: string[] }[]; calls: number; error?: string }

/** One case for one arm. A reader that cannot finish is a result too. */
export async function runStateCase(sql: Sql, arm: Arm, w: StateWorld, c: StateCase, s: SeededCase, call: ArchiveCall): Promise<StateResult> {
  const name = new Map([...s.ids].map(([k, id]) => [id, k]));
  try {
    const r = await readCase(sql, arm, w, c, s, call);
    return { case: c.id, arm, score: await scoreCase(sql, c, s, r), calls: r.trace.calls.length, answer: r.answer.map((a) => ({ text: a.text,
      detail: a.detail ?? '', basis: a.basis ?? null, asOf: a.asOf ?? null,
      sources: [...new Set(a.sources.map((p) => name.get(p.href.split('id=')[1] ?? '') ?? p.label))] })) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { case: c.id, arm, calls: 0, answer: [], error: message,
      score: { missed: c.expect.cite, conditions: c.expect.conditions.map((x) => x.name), unsupported: [], citations: [], branches: c.expect.branches.map((x) => x.name) } };
  }
}

export function stateReport(results: readonly StateResult[], verbose: boolean): string[] {
  const kinds = ['missed', 'conditions', 'unsupported', 'citations', 'branches'] as const;
  const out = [`${'arm'.padEnd(12)}${['cases', 'clean', ...kinds, 'failed'].map((k) => k.padStart(12)).join('')}`];
  for (const arm of [...new Set(results.map((r) => r.arm))]) {
    const mine = results.filter((r) => r.arm === arm);
    const n = (k: (typeof kinds)[number]): number => mine.reduce((t, r) => t + r.score[k].length, 0);
    out.push(`${arm.padEnd(12)}${[mine.length, mine.filter((r) => !r.error && kinds.every((k) => r.score[k].length === 0)).length, ...kinds.map(n),
      mine.filter((r) => r.error).length].map((x) => String(x).padStart(12)).join('')}`);
  }
  for (const r of results) {
    const bad = kinds.flatMap((k) => r.score[k].map((x) => `${k}: ${x}`));
    if (!bad.length && !verbose && !r.error) continue;
    out.push(`  ${r.arm} ${r.case}${r.error ? ` FAILED ${r.error}` : ''}${bad.length ? ` ${bad.join('; ')}` : ' clean'}`);
    if (verbose) for (const a of r.answer) out.push(`    [${a.basis ?? '-'}${a.asOf ? ' ' + a.asOf : ''}] ${a.text}${a.detail ? ` (${a.detail})` : ''} <- ${a.sources.join(', ') || 'no source'}`);
  }
  return out;
}
