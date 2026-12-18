// D-402. The two profile paths identify one undirected file. Individual claims
// retain direction and attribution. A connection is never an identity link.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Db } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import { profileAliases, profileIds } from '../harness/knowledge.js';
import { idsOf, ReportError, zodIssues, type ReportProblem } from './reports.js';

export const pairKind = z.enum(['observed', 'reported', 'inferred']);
const profile = z.string().regex(/^people\/[^/\n]+\.md$/);
const fact = z.object({
  pair: z.tuple([profile, profile]), kind: pairKind, text: z.string().trim().min(1),
  evidence: z.array(z.uuid()).min(1),
});
export type PairFact = z.infer<typeof fact>;
export type Pair = PairFact['pair'];
export const pairFile = /^relationships\/[0-9a-f]{64}\.md$/;
export function pairPath(pair: Pair) {
  return 'relationships/' + sha256(JSON.stringify([...pair].sort())).toString('hex') + '.md';
}

function markdown(wt: string, dir: string) {
  if (!existsSync(join(wt, dir))) return [];
  return readdirSync(join(wt, dir)).filter((p) => p.endsWith('.md')).sort().map((p) => dir + '/' + p);
}

export function profileIndex(wt: string) {
  const profiles = new Map<string, { title: string; ids: string[]; aliases: string[] }>();
  for (const path of markdown(wt, 'people')) {
    const body = readFileSync(join(wt, path), 'utf8');
    const title = /^# (.+)$/m.exec(body)?.[1];
    if (title) profiles.set(path, { title, ids: profileIds(body), aliases: profileAliases(body) });
  }
  return profiles;
}

export const pairPrompt = `
Keep durable connections between two other people separately. Check existing facts.
Capture how they know each other, shared history, changes, closeness or boundaries when useful and supported.
Preserve direction, dates, who said what, corrections and disagreement. Distinguish plans from outcomes.
Use observed for direct interaction, reported for attributed statements (name the reporter), inferred only
for useful qualified interpretations of established connections. Never infer intimacy, kinship or conflict.
Sharing a chat, a list, a name, or hearing about someone does not establish a connection. Skip ambiguous
identities, incidental co-mentions, AI suggestions and duplicates. Keep facts about one person in their profile.
`;

export const pairReport = '.relationships.json';
export const pairInstructions = pairPrompt + 'Read relationships/ if present. For new facts write ' + pairReport
  + ' as a JSON array of objects, each with pair (two existing people/*.md paths), kind (observed, reported or inferred), '
  + 'text (one self-contained statement) and evidence (original event or owner message UUIDs). '
  + 'Leave relationships/ to code. Omit the report if empty.';

// Resolve redirects both before and after the curator session. A merged pair
// collapses into the surviving file, or disappears when both ends are one person.
export function storePairs(wt: string, additions: PairFact[], dates: Map<string, Date>, redirects = new Map<string, string>()) {
  const existing = markdown(wt, 'relationships').filter((path) => pairFile.test(path));
  if (!existing.length && !additions.length) return 0;
  const profiles = profileIndex(wt);
  const files = new Map<string, { pair: Pair; lines: Map<string, Set<string>> }>();
  function add(raw: Pair, line: string, refs: string[]) {
    const [a, b] = raw.map((p) => redirects.get(p) ?? p).sort();
    if (!a || !b || !profiles.has(a) || !profiles.has(b)) throw new ReportError('unknown relationship endpoint');
    if (a === b) {
      if (raw[0] === raw[1]) throw new ReportError('self relationship');
      return;
    }
    const pair: Pair = [a, b];
    const path = pairPath(pair);
    const file = files.get(path) ?? { pair, lines: new Map<string, Set<string>>() };
    const ids = file.lines.get(line) ?? new Set<string>();
    for (const id of refs) ids.add(id);
    file.lines.set(line, ids);
    files.set(path, file);
  }
  for (const path of existing) {
    const [a, b, , ...lines] = readFileSync(join(wt, path), 'utf8').split('\n');
    if (a === '[forgotten]' || b === '[forgotten]') continue;
    if (!a?.startsWith('sbrain-person: ') || !b?.startsWith('sbrain-person: ')) throw new ReportError('invalid pair header');
    for (const line of lines) {
      if (!line || line === '[forgotten]') continue;
      const i = line.lastIndexOf(' · evidence ');
      if (i < 0 || !line.startsWith('- [')) throw new ReportError('invalid relationship entry');
      add([a.replace(/^sbrain-person: /, ''), b.replace(/^sbrain-person: /, '')],
        line.slice(0, i), z.array(z.uuid()).parse(line.slice(i + ' · evidence '.length).split(' ')));
    }
  }
  for (const { pair, kind, text, evidence } of additions) {
    const days = evidence.map((id) => dates.get(id)?.toISOString().slice(0, 10)).sort();
    if (!days.length || days.includes(undefined)) throw new ReportError('unknown relationship citation');
    const date = days[0] === days.at(-1) ? days[0] : days[0] + '…' + days.at(-1);
    add(pair, '- [' + date + ' · ' + kind + '] ' + text.replace(/\s+/g, ' ').trim(), evidence);
  }
  if (files.size) mkdirSync(join(wt, 'relationships'), { recursive: true });
  for (const [path, { pair, lines }] of files) {
    const body = [...pair.map((p) => 'sbrain-person: ' + p), '# ' + pair.map((p) => profiles.get(p)!.title).join(' ↔ '),
      ...[...lines].map(([line, refs]) => line + ' · evidence ' + [...refs].sort().join(' ')).sort().reverse()].join('\n') + '\n';
    const file = join(wt, path);
    if (!existsSync(file) || readFileSync(file, 'utf8') !== body) writeFileSync(file, body);
  }
  for (const path of existing) if (!files.has(path)) rmSync(join(wt, path));
  return files.size;
}

const PAIR_LABEL = 'the relationships report';

/**
 * The relationships report read without throwing (D-442): the facts code can file and every problem. A fact that does
 * not have the shape, names a profile that is not in people/ (or one person twice) is left out; evidence that is not an
 * event or owner message sbrain holds is dropped (a fact left with none is left out). No report: no fact, no problem.
 * An unparseable report files no fact. `redirects`: the profiles reconcileProfiles merged, by their old path.
 */
export async function readPairs(sql: Db, wt: string, redirects = new Map<string, string>()): Promise<{ facts: PairFact[];
  dates: Map<string, Date>; problems: ReportProblem[] }> {
  const problems: ReportProblem[] = [];
  const note = (entry: number | null, problem: string, settled: string): void => {
    problems.push({ file: pairReport, label: PAIR_LABEL, entry, problem, settled });
  };
  const file = join(wt, pairReport);
  if (!existsSync(file)) return { facts: [], dates: new Map(), problems };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    raw = undefined;
  }
  if (!Array.isArray(raw)) {
    note(null, raw === undefined ? 'the report is not valid JSON' : 'the report is not a JSON array of facts', 'no relationship was filed from it');
    return { facts: [], dates: new Map(), problems };
  }
  const all = [...new Set(raw.flatMap((f: unknown) => f !== null && typeof f === 'object' ? idsOf((f as { evidence?: unknown }).evidence).ids : []))];
  const rows = !all.length ? [] : await sql<{ id: string; at: Date }[]>`
    SELECT id::text, occurred_at AS at FROM events WHERE id=ANY(${all}::uuid[]) AND erased_at IS NULL
    UNION ALL SELECT id::text, at FROM messages WHERE id=ANY(${all}::uuid[]) AND author='owner'`;
  const dates = new Map(rows.map((r) => [r.id.toLowerCase(), r.at]));
  const profiles = profileIndex(wt);
  const facts: PairFact[] = [];
  raw.forEach((f: unknown, i) => {
    const n = i + 1;
    const ev = idsOf(f !== null && typeof f === 'object' ? (f as { evidence?: unknown }).evidence : undefined);
    const parsed = fact.omit({ evidence: true }).safeParse(f);
    if (!parsed.success) {
      return note(n, `the fact is not readable (${zodIssues(parsed.error)})`, 'left out');
    }
    const { pair } = parsed.data;
    const missing = pair.filter((p) => !profiles.has(redirects.get(p) ?? p));
    if (missing.length) return note(n, `pair names ${missing.join(' and ')}, not a profile in people/`, 'left out');
    if (pair[0] === pair[1]) return note(n, 'pair names one profile twice', 'left out');
    const evidence = ev.ids.filter((id) => dates.has(id));
    const unknown = ev.ids.filter((id) => !dates.has(id));
    if (ev.other > 0) note(n, 'evidence holds something other than ids', evidence.length ? 'only its ids were kept' : 'left out');
    if (unknown.length) note(n, `evidence ${unknown.join(' ')} ${unknown.length === 1 ? 'is not the id of an event or owner message'
      : 'are not ids of events or owner messages'} sbrain holds`, evidence.length ? 'dropped' : 'left out');
    if (!evidence.length && ev.other === 0 && !unknown.length) note(n, 'evidence is empty', 'left out');
    if (evidence.length) facts.push({ ...parsed.data, evidence });
  });
  return { facts, dates, problems };
}

/** Files the report's facts, settled per fact; what code settled is returned for "To check". */
export async function finishPairs(sql: Db, wt: string, redirects: Map<string, string>): Promise<ReportProblem[]> {
  const { facts, dates, problems } = await readPairs(sql, wt, redirects);
  storePairs(wt, facts, dates, redirects);
  rmSync(join(wt, pairReport), { force: true });
  return problems;
}
