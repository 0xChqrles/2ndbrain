// Recall on every turn (ARCHITECTURE §5.3, MEMORY §8.6; plan step 4b P9; D-341): before each owner message, and once on
// an inbound session's item, orch runs memory_search on the text and puts the hits the conversation has not seen yet
// into the user turn as a `<recalled>` block, after the live tail and before the message (harness/prompt.ts
// withLiveTail). Code only, no model call. "Not seen yet": not in the thread's frozen pack, not recalled on an earlier
// turn of the thread (its runs' `context_manifest.recalled`), not a turn of the conversation itself. The ids shown go
// into the run's `context_manifest.recalled`. Nothing to recall: no block.

import { activeJournal, experienceBlock, experiences, localDate } from './day.js';
import { compactEvidence } from './knowledge.js';
import { sha256 } from '../core/hash.js';
import type { Db } from '../core/db.js';
import { MEMORY_SEARCH_DEFAULT, memoryGetFile, memorySearch, sessionScope, type MemoryHit } from '../gate/memory.js';

/** Hits shown per turn: memory_search's default (a tuning default; the agent asks memory_search for more). */
export const RECALL_HITS = MEMORY_SEARCH_DEFAULT;
/** How many hits each search page reads while the already-seen ones are skipped. */
const PAGE = 50;

export interface Recall {
  /** The `<recalled>` block, or '' when there is nothing new. */
  block: string;
  /** A new engine session has no previously appended day context. */
  freshBlock?: string;
  /** The ids shown, in order (memory_search's: event, message and claim ids, `<path>#<section>` for a file). */
  ids: string[];
}

export const NO_RECALL: Recall = { block: '', ids: [] };

/** A hit already in the frozen pack's items (orch/pack.ts: paths, `path#section`, message ids, `event:<id>`). */
function inPack(hit: MemoryHit, pack: ReadonlySet<string>): boolean {
  if (pack.has(hit.id)) return true;
  if (hit.type === 'event') return pack.has(`event:${hit.id}`);
  if (hit.type === 'file') return pack.has(hit.id.replace(/#\d+$/, ''));
  return false;
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** The block: one line per hit, its id first (memory_get reads it whole), as data. */
export function renderRecalled(hits: readonly MemoryHit[]): string {
  if (hits.length === 0) return '';
  return [
    '<recalled>',
    "Memory sbrain's search found for this message and not yet shown in this conversation (snippets; memory_get <id> reads",
    'one whole):',
    ...hits.map((h) => {
      const what = h.type === 'claim' ? `claim · ${h.kind ?? ''} · ${h.status ?? ''}` : h.type;
      const who = h.type === 'file' ? '' : ` · ${h.author ?? h.source}`;
      return `- [${what} ${h.id}] ${h.occurred_at.slice(0, 10)}${who}: ${oneLine(h.snippet)}`;
    }),
    '</recalled>',
  ].join('\n');
}

/**
 * The hits for `text` the conversation has not seen: memory_search with the session's scope (`agentId`, `domain`),
 * minus `seen` (ids recalled earlier), the pack's items and the messages of `threadId` (the conversation itself), up to
 * RECALL_HITS of them in memory_search's order.
 */
export async function recallFor(sql: Db, i: { agentId: string; domain: string; text: string; seen?: Iterable<string>;
  pack?: readonly string[]; threadId?: string | null }): Promise<Recall> {
  if (i.text.trim() === '') return NO_RECALL;
  const seen = new Set(i.seen ?? []);
  const pack = new Set(i.pack ?? []);
  const scope = sessionScope({ agentId: i.agentId, domain: i.domain });
  const hits: MemoryHit[] = [];
  for (let offset = 0; hits.length < RECALL_HITS; offset += PAGE) {
    const page = await memorySearch(sql, scope, i.text, PAGE, offset);
    for (const h of page) {
      if (seen.has(h.id) || inPack(h, pack) || (h.type === 'message' && h.thread_key === (i.threadId ?? null))) continue;
      seen.add(h.id);
      hits.push(h);
      if (hits.length === RECALL_HITS) break;
    }
    if (page.length < PAGE) break;
  }
  return { block: renderRecalled(hits), ids: hits.map((h) => h.id) };
}

/**
 * The ids recalled on the thread's earlier turns: the `context_manifest.recalled` of its finished runs (one per owner
 * message, trigger `message`), the run of `messageId` itself left out (a re-run after a crash recalls again).
 */
export async function recalledInThread(sql: Db, i: { threadId: string; agentId: string; messageId: string }): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    SELECT DISTINCT jsonb_array_elements_text(r.context_manifest->'recalled') AS id
    FROM runs r
    WHERE r.agent_id = ${i.agentId} AND r.trigger_kind = 'message' AND r.status = 'ok' AND r.trigger_ref <> ${i.messageId}::uuid
      AND r.trigger_ref IN (SELECT m.id FROM messages m WHERE m.thread_id = ${i.threadId})
      AND jsonb_typeof(r.context_manifest->'recalled') = 'array'`;
  return rows.map((r) => r.id);
}

// D-397. Match whole profile titles in the owner's words. This is a retrieval
// cue only. It never binds accounts, picks a recipient or creates an identity.
const words = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? '';

export async function namedProfiles(sql: Db, domain: string, text: string) {
  const cue = ' ' + words(text) + ' ';
  const titles = await sql<{ path: string; title: string }[]>`
    SELECT path, substring(text from '(?n)^# ([^\n]+)') AS title
    FROM knowledge_files WHERE section=0 AND path LIKE 'people/%' ORDER BY path`;
  const matches = new Map<string, string | null>();
  for (const row of titles) {
    const title = row.title ?? '';
    // A profile may record a familiar nickname in parentheses. Resolve each
    // spelling independently and suppress ambiguous cues across profiles.
    const alias = /^(.+?)\s+\(([^()]+)\)$/.exec(title);
    for (const name of new Set((alias ? [alias[1]!, alias[2]!] : [title]).map(words))) {
      if (name && cue.includes(' ' + name + ' ')) matches.set(name, matches.has(name) ? null : row.path);
    }
  }
  const profiles: { path: string; id: string; text: string }[] = [];
  for (const [name, path] of matches) {
    if (!path || profiles.some((p) => p.path === path) || [...matches.keys()].some((n) => n !== name && (' ' + n + ' ').includes(' ' + name + ' '))) continue;
    const file = await memoryGetFile(sql, sessionScope({ agentId: 'main', domain }), path);
    if (!file) continue;
    profiles.push({ path, id: 'profile:' + path + ':' + sha256(file.text).toString('hex'),
      text: '[file ' + path + ']\n' + compactEvidence(file.text) });
  }
  return profiles;
}

// D-402. Only start from profiles already resolved in this session's scope.
// A single cue gets the newest cited line per neighbour. Two cues get the
// shared history, with a separate seen key so a preview never hides the file.
async function namedPairs(sql: Db, paths: string[]) {
  if (!paths.length) return [];
  const keys = paths.map((p) => 'sbrain-person: ' + p);
  const rows = await sql<{ path: string; text: string }[]>`
    SELECT path, text FROM knowledge_files WHERE section=0 AND path LIKE 'relationships/%'
      AND (split_part(text, chr(10), 1)=ANY(${keys}::text[]) OR split_part(text, chr(10), 2)=ANY(${keys}::text[]))
    ORDER BY path`;
  const preview = paths.length === 1;
  return rows.flatMap(({ path, text }) => {
    const [a, b, title, ...lines] = text.split('\n');
    if (!a || !b || !title?.startsWith('# ') || (!preview && (!keys.includes(a) || !keys.includes(b)))) return [];
    const facts = lines.filter((l) => l.startsWith('- [') && l.includes(' · evidence '));
    if (!facts.length) return [];
    const body = [title, ...(preview ? facts.slice(0, 1) : facts)].join('\n');
    const id = (preview ? 'pair-preview:' : 'pair:') + path + ':' + sha256(body).toString('hex');
    return [{ path, id, text: '[file ' + path + ']\n' + compactEvidence(body) }];
  });
}

/** An owner turn's recall: the thread's earlier recalls and its pack left out (P9). */
export async function turnRecall(sql: Db, i: { threadId: string; agentId: string; domain: string; messageId: string; text: string;
  pack: readonly string[]; clock?: { now: Date; zone: string } }): Promise<Recall> {
  const seen = new Set(await recalledInThread(sql, i));
  const scope = { agentId: i.agentId, domain: i.domain, text: i.text, threadId: i.threadId };
  if (!i.clock || i.agentId !== 'main') return recallFor(sql, { ...scope, seen, pack: i.pack });

  const { now, zone } = i.clock;
  const day = localDate(now, zone);
  const events = await experiences(sql, day, zone, { until: now });
  const files = await sql<{ path: string; body: string }[]>`
    SELECT path, string_agg(text, E'\n' ORDER BY section) AS body FROM knowledge_files
    WHERE path LIKE 'journal/%' GROUP BY path`;
  const journal = activeJournal(new Map(files.map((f) => [f.path, f.body])), day);
  // A corrected entry at the same address needs a fresh reading. An expired detail can
  // still be recalled by an explicit cue, so its awareness marker differs from its search id.
  const key = (j: { id: string; text: string }) => `active:${day}:${j.id}:${sha256(j.text).toString('hex')}`;
  const fresh = events.filter((x) => !seen.has(`today:${x.id}`));
  const updates = journal.filter((j) => !seen.has(key(j)));
  const named = await namedProfiles(sql, i.domain, i.text);
  const pairs = await namedPairs(sql, named.map((p) => p.path));
  const profiles = [...named, ...pairs].filter((p) => !i.pack.includes(p.path));
  const newlyNamed = profiles.filter((p) => !seen.has(p.id));
  const hits = await recallFor(sql, { ...scope, seen,
    pack: [...i.pack, ...profiles.map((p) => p.path), ...events.map((x) => x.id), ...journal.map((x) => x.id)] });
  const block = (rows: typeof events, entries: typeof journal, people: typeof profiles) => [
    people.length ? ['<profiles>', ...people.map((p) => p.text), '</profiles>'].join('\n') : '',
    entries.length ? ['<journal>', ...entries.map((j) => `[${j.id}] ${j.text}`), '</journal>'].join('\n') : '',
    experienceBlock(rows, zone), hits.block,
  ].filter(Boolean).join('\n\n');
  return { block: block(fresh, updates, newlyNamed), freshBlock: block(events, journal, profiles),
    ids: [...hits.ids, ...newlyNamed.map((p) => p.id), ...fresh.map((x) => `today:${x.id}`), ...updates.map(key)] };
}
