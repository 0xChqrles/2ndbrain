// D-402. The two profile paths identify one undirected file. Individual claims
// retain direction and attribution. A connection is never an identity link.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Db } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import { profileAliases, profileIds } from '../harness/knowledge.js';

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
    if (!a || !b || !profiles.has(a) || !profiles.has(b)) throw new Error('unknown relationship endpoint');
    if (a === b) {
      if (raw[0] === raw[1]) throw new Error('self relationship');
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
    if (!a?.startsWith('sbrain-person: ') || !b?.startsWith('sbrain-person: ')) throw new Error('invalid pair header');
    for (const line of lines) {
      if (!line || line === '[forgotten]') continue;
      const i = line.lastIndexOf(' · evidence ');
      if (i < 0 || !line.startsWith('- [')) throw new Error('invalid relationship entry');
      add([a.replace(/^sbrain-person: /, ''), b.replace(/^sbrain-person: /, '')],
        line.slice(0, i), z.array(z.uuid()).parse(line.slice(i + ' · evidence '.length).split(' ')));
    }
  }
  for (const { pair, kind, text, evidence } of additions) {
    const days = evidence.map((id) => dates.get(id)?.toISOString().slice(0, 10)).sort();
    if (!days.length || days.includes(undefined)) throw new Error('unknown relationship citation');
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

export async function finishPairs(sql: Db, wt: string, redirects: Map<string, string>) {
  const report = join(wt, pairReport);
  const facts = existsSync(report) ? z.array(fact).parse(JSON.parse(readFileSync(report, 'utf8'))) : [];
  const ids = [...new Set(facts.flatMap((f) => f.evidence))];
  const rows = !ids.length ? [] : await sql<{ id: string; at: Date }[]>`
    SELECT id, occurred_at AS at FROM events WHERE id=ANY(${ids}::uuid[]) AND erased_at IS NULL
    UNION ALL SELECT id, at FROM messages WHERE id=ANY(${ids}::uuid[]) AND author='owner'`;
  storePairs(wt, facts, new Map(rows.map((r) => [r.id, r.at])), redirects);
  rmSync(report, { force: true });
}
