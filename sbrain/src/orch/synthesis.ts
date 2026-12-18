// D-390/391. Import sessions extract cited observations. Only the curator sees these
// together across sources and writes standing knowledge. Neither step changes routing.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { z } from 'zod';
import type { Db } from '../core/db.js';
import { profileIds } from '../harness/knowledge.js';
import { finishPairs, pairInstructions, storePairs } from './relationships.js';
import { gitOrThrow } from './knowledge.js';
import { ReportError, type ReportProblem } from './reports.js';

export const Observation = z.object({
  topic: z.string().trim().min(1),
  text: z.string().trim().min(1),
  evidence: z.array(z.string()).min(1),
});
type Fact = z.infer<typeof Observation>;
interface Account { id: string; name: string; app: string; value: string; contact: string | null }
export interface Person { ids: string[]; names: string[]; apps: string[] }

function contact(a: Account): string | null {
  if (a.app === 'imessage_user' && /^\+[1-9]\d{6,14}$/.test(a.value)) return 'phone:' + a.value.slice(1);
  if (a.app === 'imessage_user' && /^[^@\s]+@[^@\s]+$/.test(a.value)) return 'email:' + a.value.trim().toLowerCase();
  if (a.app === 'whatsapp_user' && /^[1-9]\d{6,14}@s\.whatsapp\.net$/.test(a.value)) return 'phone:' + a.value.split('@')[0];
  if (a.app === 'email') return 'email:' + a.value.trim().toLowerCase();
  if (a.app === 'telegram_user' && /^phone:[1-9]\d{6,14}$/.test(a.contact ?? '')) return a.contact;
  if (a.app === 'slack_user' && /^email:[^\s@]+@[^\s@]+$/.test(a.contact ?? '')) return a.contact;
  return null;
}

/** Unique provider contact on each side, or an explicit link in an existing profile.
 * Neither a name, a message body nor a WhatsApp LID is a join key. */
export function groupPeople(accounts: Account[], profiles: string[][] = []): Map<string, Person> {
  const people = new Map<string, Person>();
  const byContact = new Map<string, Map<string, Set<string>>>();
  for (const a of accounts) {
    const p: Person = people.get(a.id) ?? { ids: [a.id], names: [], apps: [] };
    if (!p.names.includes(a.name)) p.names.push(a.name);
    if (!p.apps.includes(a.app)) p.apps.push(a.app);
    people.set(a.id, p);
    const key = contact(a);
    if (!key) continue;
    const apps = byContact.get(key) ?? new Map<string, Set<string>>();
    const matches = apps.get(a.app) ?? new Set<string>();
    matches.add(a.id);
    apps.set(a.app, matches);
    byContact.set(key, apps);
  }
  function link(ids: string[]) {
    const rows = new Set(ids.map((id) => people.get(id)).filter((p) => p !== undefined));
    if (rows.size < 2) return;
    const union = (k: keyof Person) => [...new Set([...rows].flatMap((p) => p[k]))].sort();
    const p = { ids: union('ids'), names: union('names'), apps: union('apps') };
    for (const id of p.ids) people.set(id, p);
  }
  for (const ids of profiles) link(ids);
  for (const apps of byContact.values()) {
    if (apps.size > 1 && [...apps.values()].every((ids) => ids.size === 1)) link([...apps.values()].flatMap((ids) => [...ids]));
  }
  return people;
}

export async function directory(sql: Db, profiles: string[][] = []) {
  const accounts = await sql<Account[]>`
    SELECT e.id::text, e.name, a.alias_kind AS app, a.value, e.attrs->>'knowledge_contact' AS contact
    FROM entities e JOIN entity_aliases a ON a.entity_id=e.id
    WHERE e.kind='person' AND e.merged_into IS NULL AND e.attrs->>'owner' IS DISTINCT FROM 'true'
      AND a.alias_kind NOT IN ('telegram_bot','telegram_channel','slack_bot','telegram_chat')
    ORDER BY e.id, a.alias_kind`;
  return groupPeople(accounts, profiles);
}

const folder = '.observations';
export async function pendingObservations(dir: string, rev: string) {
  return (await gitOrThrow(dir, ['ls-tree', '-r', '-z', '--name-only', rev, '--', folder], 'list observations'))
    .toString().split('\0').filter((s) => s.startsWith(folder + '/') && s.endsWith('.jsonl')).sort();
}

export function stageObservations(wt: string, ref: string, facts: Fact[], source: string,
  messages: readonly { id: string; at: Date; author_id: string | null; owner: boolean }[]) {
  if (!facts.length) return;
  const byId = new Map(messages.map((m) => [m.id, m]));
  const lines = facts.map((fact) => {
    const evidence = [...new Set(fact.evidence)].map((id) => {
      const row = byId.get(id);
      if (!row) throw new Error('observation cites an event outside its slice');
      return { id, at: row.at, author: row.owner ? 'owner' : row.author_id };
    });
    return JSON.stringify({ ...fact, evidence, source });
  });
  mkdirSync(join(wt, folder), { recursive: true });
  writeFileSync(join(wt, folder, ref + '.jsonl'), lines.join('\n') + '\n');
}

function profilesAt(wt: string) {
  const path = join(wt, 'people');
  if (!existsSync(path)) return [];
  return readdirSync(path).filter((f) => f.endsWith('.md')).sort().map((name) => {
    const file = join(path, name);
    const text = readFileSync(file, 'utf8');
    const ids = profileIds(text);
    return { file, ids, body: text.split('\n').slice(ids.length).join('\n') };
  });
}

// D-397. A mention is anchored to a source, never to the author of that source.
// It cannot select a recipient or participate in contact matching.
function mentionAnchor(body: string): string | undefined {
  const anchor = /^sbrain-mention: ([0-9a-f-]{36})\n# \S/i.exec(body)?.[1];
  if (!anchor || !z.uuid().safeParse(anchor).success) return;
  return body.split('\n').some((l) => l.split(' · evidence ')[1]?.split(' ').includes(anchor)) ? anchor : undefined;
}

/** The model edits one coherent profile per person. This also handles a new identifier
 * that connected two old files. Preserve both bodies until the curator distils them. */
export function reconcileProfiles(wt: string, people: Map<string, Person>) {
  const redirects = new Map<string, string>();
  const seen = new Map<string, string>();
  for (const { file, ids, body } of profilesAt(wt)) {
    if (!body.split('\n').some((l) => l.trim() && !l.startsWith('#'))) {
      rmSync(file);
      continue;
    }
    if (!ids.length) {
      if (!mentionAnchor(body)) throw new ReportError('person profile missing its entity binding or cited mention');
      continue;
    }
    const all = [...new Set(ids.flatMap((id) => people.get(id)?.ids ?? [id]))];
    const other = all.map((id) => seen.get(id)).find((p) => p !== undefined);
    const target = other ?? file;
    const previous = other ? readFileSync(target, 'utf8') : '';
    const prior = profileIds(previous);
    const merged = [...new Set([...prior, ...all])];
    const parts = [previous.split('\n').slice(prior.length).join('\n').trim(), body.trim()].filter(Boolean);
    writeFileSync(target, merged.map((id) => 'sbrain-entity: ' + id).join('\n') + '\n' + [...new Set(parts)].join('\n\n') + '\n');
    if (other) {
      redirects.set(relative(wt, file), relative(wt, target));
      rmSync(file);
    }
    for (const id of merged) seen.set(id, target);
  }
  return redirects;
}

export async function prepareSynthesis(sql: Db, wt: string, paths: string[]) {
  const current = profilesAt(wt);
  const people = await directory(sql, current.map((p) => p.ids));
  // Preserve old bindings even if the source retired or the person lost their last alias.
  for (const { ids } of current) {
    for (const id of ids) if (!people.has(id)) people.set(id, { ids, apps: [], names: [] });
  }
  const redirects = reconcileProfiles(wt, people);
  if (redirects.size) storePairs(wt, [], new Map(), redirects);
  const groups = new Map<string, Set<string>>();
  for (const path of paths) {
    for (const line of readFileSync(join(wt, path), 'utf8').split('\n')) {
      if (!line || line === '[forgotten]') continue;
      const row = JSON.parse(line) as { topic: string; evidence: { author: string | null }[] };
      const authors = row.evidence.flatMap((e) => e.author ? people.get(e.author)?.ids[0] ?? [] : []);
      const key = [...new Set(authors)].sort().join(',') || row.topic.trim().toLowerCase();
      const group = groups.get(key) ?? new Set<string>();
      group.add(line);
      groups.set(key, group);
    }
  }
  mkdirSync(join(wt, '.sbrain'), { recursive: true });
  writeFileSync(join(wt, '.sbrain/people.json'), JSON.stringify([...new Set(people.values())], null, 2));
  writeFileSync(join(wt, '.sbrain/observations.jsonl'), [...groups].sort(([a],[b]) => a.localeCompare(b))
    .flatMap(([, lines]) => [...lines]).join('\n'));
  return people;
}

/** What code settled in the relationships report is returned for "To check" (D-442); a profile that fails a check fails the run. */
export async function finishSynthesis(sql: Db, wt: string, paths: string[], people: Map<string, Person>): Promise<ReportProblem[]> {
  // Existing links and unique contacts need no new citations. For new links, require
  // a direct owner source or evidence from each identity. A matching name is insufficient.
  for (const { ids: group, body } of profilesAt(wt)) {
    if (!group.length) {
      const anchor = mentionAnchor(body);
      if (anchor) {
        const [record] = await sql`SELECT id FROM events WHERE id=${anchor} AND erased_at IS NULL
          UNION ALL SELECT id FROM messages WHERE id=${anchor} AND author='owner'`;
        if (!record) throw new ReportError('unknown or erased relationship evidence');
      }
      continue;
    }
    const accounts = new Set<Person>();
    for (const id of group) {
      const account = people.get(id);
      if (!account) throw new ReportError('unknown person in synthesized profile');
      accounts.add(account);
    }
    if (accounts.size < 2) continue;
    const refs = body.match(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/ig) ?? [];
    const sources = await sql<{ author: string | null; owner: boolean }[]>`
      SELECT author_id::text AS author, origin='owner' AS owner FROM events
      WHERE id=ANY(${refs}::uuid[]) AND erased_at IS NULL
      UNION ALL SELECT NULL, true FROM messages WHERE id=ANY(${refs}::uuid[]) AND author='owner'`;
    if (!sources.some((s) => s.owner) && [...accounts].some((a) => !sources.some((s) => s.author && a.ids.includes(s.author)))) {
      throw new ReportError('a new cross-account link needs cited evidence');
    }
    const person = { ids: [...accounts].flatMap((a) => a.ids), apps: [], names: [] };
    for (const id of person.ids) people.set(id, person);
  }
  const problems = await finishPairs(sql, wt, reconcileProfiles(wt, people));
  for (const path of paths) rmSync(join(wt, path), { force: true });
  for (const file of ['people.json', 'observations.jsonl']) rmSync(join(wt, '.sbrain', file), { force: true });
  return problems;
}

export const synthesisPrompt = `
Read .sbrain/observations.jsonl (historical candidates grouped across sources) and .sbrain/people.json (identities).
Compare observations with today's evidence, prior knowledge and each other. An empty input is fine. Keep only
understanding that changes a future decision, recommendation or interaction. Omit isolated requests, boilerplate,
inventories and undigested transcripts. Combine repeated evidence into one useful statement, cite event ids, qualify inferences,
and replace stale claims. A past project or question does not establish a current priority or a preference.
Use USER.md for lasting identity and preferences under "## Essentials". Put current priorities in MEMORY.md "## Now".
Keep focused topic or project files only for material with independent use. Archive stale detail under archive/.
For relationships, each directory entry is one person across all its apps. Check existing files by id before creating.
For relevant third-party reports, update the subject's profile with who said it, when and how certain it is.
A reporter's identity belongs to the evidence and never establishes the subject's identity.
Read sbrain-alias lines as former titles for recall. Preserve these, never treat a name as proof of identity.
Separate warmth and frequency from closeness. Replies, logistics and group plans alone do not establish friendship.
Keep supported interpretations as [unverified] with scope, date and concrete reasons.
Consider close people mentioned in notes, AI chats or other conversations even if they have no sender account.
For a significant relationship preserve the texture of shared life, routines, formative experiences, changes,
and the latest known situation. Give each distinct memory its own dated, cited line. Separate feelings, drafts,
and attributed statements from events. Keep older context searchable under separate ## headings in the same file.
For substantial profiles put a short practical summary for incoming messages and drafting under "## Essentials".
For a person known only by mention, use a single people/<slug>.md with first line "sbrain-mention: <uuid>"
(the event or owner message cited on a line ending " · evidence <uuid>"), then "# Name". Check these files too.
Never bind the author of a mention to its subject. Only replace that marker in place with a verified account
when explicit evidence resolves the identity. Do not duplicate the file. For verified contacts, start with one "sbrain-entity: <uuid>" line per
linked account, followed by the title and a synthesis. Preserve bindings. Only join separate entries when explicit
evidence establishes the same person (cite full event UUIDs from each account or a direct owner statement in the body). Shared names alone are ambiguous. Leave uncertain links out and use
"## To check" if resolving one matters. Omit bots, casual senders and placeholders. Distinguish shared accounts.
For STYLE.md separate writing to people from writing to AI. Respect [bear ...] revisions and deletions.
` + pairInstructions;
