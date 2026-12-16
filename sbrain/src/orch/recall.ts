// Recall on every turn (ARCHITECTURE §5.3, MEMORY §8.6; plan step 4b P9; D-341): before each owner message, and once on
// an inbound session's item, orch runs memory_search on the text and puts the hits the conversation has not seen yet
// into the user turn as a `<recalled>` block, after the live tail and before the message (harness/prompt.ts
// withLiveTail). Code only, no model call. "Not seen yet": not in the thread's frozen pack, not recalled on an earlier
// turn of the thread (its runs' `context_manifest.recalled`), not a turn of the conversation itself. The ids shown go
// into the run's `context_manifest.recalled`. Nothing to recall: no block.
// The cockpit's recall inspector (issue #103) runs these same functions with an optional `explain` sink: it only
// observes (the hits shown, the hits left out and why, the other blocks), so a call without one returns exactly what
// it did before, and a call with one returns the same value.

import { activeJournal, experienceBlock, experiences, localDate } from './day.js';
import { profileAliases, profileSpellings } from '../harness/knowledge.js';
import { compactEvidence } from './knowledge.js';
import { sha256 } from '../core/hash.js';
import type { Db } from '../core/db.js';
import { situationAt, type Situation, type StateRecord } from '../gate/state.js';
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

/**
 * Why a hit memory_search returned is not in the block: recalled on an earlier turn of the thread, in the thread's
 * frozen pack, a turn of this same conversation, or already given by turnRecall's other blocks this turn (a named
 * profile or relationship file, today's observations, the active journal).
 */
export type RecallSkip = 'recalled-earlier' | 'pack' | 'own-thread' | 'profiles' | 'today' | 'journal';

/** What turnRecall put in its other blocks (main agent with a clock); `shown`: in this turn's block, else seen before. */
export interface TurnExplain {
  day: string;
  /** The ids recalled on the thread's earlier turns (its runs' `context_manifest.recalled`). */
  earlier: string[];
  profiles: { path: string; id: string; text: string; shown: boolean }[];
  today: { id: string; key: string; at: Date; source: string; author: string | null; text: string; shown: boolean }[];
  journal: { id: string; key: string; text: string; shown: boolean }[];
  /** The dated view behind the `<situation>` block (D-422), and which of its ids this turn shows. */
  situation: Situation;
  situationIds: string[];
}

/** An observer of recallFor / turnRecall (the recall inspector): filled in place, never read by them. */
export interface RecallExplain {
  /** The hits shown, in order. */
  hits: MemoryHit[];
  /** The hits read before the block was full and left out, in memory_search's order; `item`: the pack entry matched. */
  skipped: { hit: MemoryHit; reason: RecallSkip; item?: string }[];
  turn?: TurnExplain;
}

export function recallExplain(): RecallExplain {
  return { hits: [], skipped: [] };
}

/** The frozen pack's item a hit is already in (orch/pack.ts: paths, `path#section`, message ids, `event:<id>`), or null. */
function packItem(hit: MemoryHit, pack: ReadonlySet<string>): string | null {
  if (pack.has(hit.id)) return hit.id;
  if (hit.type === 'event') return pack.has(`event:${hit.id}`) ? `event:${hit.id}` : null;
  if (hit.type === 'file') {
    const path = hit.id.replace(/#\d+$/, '');
    return pack.has(path) ? path : null;
  }
  return null;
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
  pack?: readonly string[]; threadId?: string | null; explain?: RecallExplain }): Promise<Recall> {
  if (i.text.trim() === '') return NO_RECALL;
  const seen = new Set(i.seen ?? []);
  const prior = i.explain ? new Set(seen) : null;
  const pack = new Set(i.pack ?? []);
  const scope = sessionScope({ agentId: i.agentId, domain: i.domain });
  const hits: MemoryHit[] = [];
  const skip = (hit: MemoryHit, reason: RecallSkip, item?: string): void => {
    i.explain?.skipped.push(item === undefined ? { hit, reason } : { hit, reason, item });
  };
  for (let offset = 0; hits.length < RECALL_HITS; offset += PAGE) {
    const page = await memorySearch(sql, scope, i.text, PAGE, offset);
    for (const h of page) {
      if (seen.has(h.id)) {
        if (prior?.has(h.id)) skip(h, 'recalled-earlier');
        continue;
      }
      const item = packItem(h, pack);
      if (item !== null) {
        skip(h, 'pack', item);
        continue;
      }
      if (h.type === 'message' && h.thread_key === (i.threadId ?? null)) {
        skip(h, 'own-thread');
        continue;
      }
      seen.add(h.id);
      hits.push(h);
      if (hits.length === RECALL_HITS) break;
    }
    if (page.length < PAGE) break;
  }
  i.explain?.hits.push(...hits);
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
  const headers = await sql<{ path: string; text: string }[]>`
    SELECT path, text
    FROM knowledge_files WHERE section=0 AND path LIKE 'people/%' ORDER BY path`;
  const matches = new Map<string, string | null>();
  for (const row of headers) {
    const titles = [/^# (.+)$/m.exec(row.text)?.[1] ?? '', ...profileAliases(row.text)];
    for (const name of new Set(titles.flatMap(profileSpellings).map(words))) {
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

/** Records read on each side of a match: the question a reply answers, the reply a question got. */
const BESIDE = 2;
/** A record longer than this is cut in the block, and says so (memory_get reads it whole). */
const RECORD_CHARS = 1_200;

/**
 * The dated view as a block (D-422): what is open or settled, then the conversations around what retrieval found, in
 * order. Only what this conversation has not seen; nothing new, no block. `given`: the records the turn's other blocks
 * already show whole.
 */
export function situationBlock(s: Situation, zone: string, seen: ReadonlySet<string>, given: ReadonlySet<string> = new Set())
  : { block: string; ids: string[] } {
  const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' });
  const ids: string[] = [];
  const state = s.entries.flatMap((e) => {
    const id = `state:${e.id}:${e.status}:${sha256(e.text).toString('hex').slice(0, 16)}`;
    if (e.status === 'recorded' || seen.has(id)) return [];
    ids.push(id);
    return [`- [file ${e.id}] ${e.day} · ${[e.mark?.nature ?? e.kind, e.status === 'closed' ? `closed ${e.closedBy!.day} by ${e.closedBy!.id}` : 'open',
      e.mark?.by ? `by ${e.mark.by}` : '', e.mark?.waits ? `waits for: ${e.mark.waits}` : '', e.mark?.against?.length ? 'contradicted, see below' : '',
      e.changed.length ? 'its original was edited since' : '', e.missing.length ? 'its original is not stored here' : '',
      e.since.length ? `${e.since.length} later record(s) in its conversation` : ''].filter(Boolean).join(' · ')}: ${oneLine(e.text)}`];
  });
  const talks = s.exchanges.flatMap((x) => {
    const near = new Set<StateRecord>();
    x.records.forEach((r, i) => { if (r.why !== 'around') for (const n of x.records.slice(Math.max(0, i - BESIDE), i + BESIDE + 1)) near.add(n); });
    const fresh = [...near].filter((r) => !['', 'near:', 'today:'].some((p) => seen.has(p + r.id)) && !given.has(r.id));
    if (!fresh.length) return [];
    ids.push(...[...near].map((r) => `near:${r.id}`).filter((id) => !seen.has(id)));
    return [`${x.source} · ${x.title ?? x.conversation}`, ...x.records.filter((r) => near.has(r)).map((r) => {
      const text = oneLine(r.text);
      const who = [r.author ?? 'unknown', r.profile ? `(${r.profile})` : '', r.edited ? '(edited)' : ''].filter(Boolean).join(' ');
      return `- [${r.type} ${r.id}] ${clock.format(r.at)} ${who}: ${text.length > RECORD_CHARS
        ? `${text.slice(0, RECORD_CHARS)} [… ${text.length - RECORD_CHARS} more characters: memory_get]` : text}`;
    })];
  });
  if (!state.length && !talks.length) return { block: '', ids: [] };
  const behind = s.coverage.filter((c) => c.gap && (c.checked !== null || s.exchanges.some((x) => x.source === c.source)));
  return { ids, block: [`<situation as_of="${clock.format(s.at)}" zone="${zone}">`,
    'Where this stands in the dated record. An original outranks any summary of it; silence settles nothing.',
    ...state, ...talks,
    ...(behind.length ? [`Sources that stop earlier: ${behind.map((c) => `${c.source} (${c.through ? clock.format(c.through) : 'never'})`).join(', ')}.`] : []),
    '</situation>'].join('\n') };
}

/** An owner turn's recall: the thread's earlier recalls and its pack left out (P9). */
export async function turnRecall(sql: Db, i: { threadId: string; agentId: string; domain: string; messageId: string; text: string;
  pack: readonly string[]; clock?: { now: Date; zone: string }; explain?: RecallExplain }): Promise<Recall> {
  const seen = new Set(await recalledInThread(sql, i));
  const scope = { agentId: i.agentId, domain: i.domain, text: i.text, threadId: i.threadId,
    ...(i.explain ? { explain: i.explain } : {}) };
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
  const earlier = i.explain ? [...seen] : [];
  const hits = await recallFor(sql, { ...scope, seen,
    pack: [...i.pack, ...profiles.map((p) => p.path), ...events.map((x) => x.id), ...journal.map((x) => x.id)] });
  // The conversations around what was found, and what is open or settled about it, as of now.
  const view = await situationAt(sql, { about: i.text, at: now, scope: sessionScope(i), excludeThread: i.threadId,
    seeds: hits.ids });
  const given = new Set(events.map((x) => x.id));
  const situation = situationBlock(view, zone, seen, given);
  const freshSituation = situationBlock(view, zone, new Set(), given);
  if (i.explain) {
    // recallFor saw one pack: name the part of it each skipped hit was in (the frozen pack's own items first).
    const frozen = new Set(i.pack);
    const profilePaths = new Set(profiles.map((p) => p.path));
    const todayIds = new Set(events.map((x) => x.id));
    for (const s of i.explain.skipped) {
      if (s.reason !== 'pack' || s.item === undefined || packItem(s.hit, frozen) !== null) continue;
      s.reason = profilePaths.has(s.item) ? 'profiles' : todayIds.has(s.item) ? 'today' : 'journal';
    }
    i.explain.turn = { day, earlier,
      profiles: profiles.map((p) => ({ ...p, shown: newlyNamed.includes(p) })),
      today: events.map((x) => ({ id: x.id, key: `today:${x.id}`, at: x.at, source: x.source, author: x.author, text: x.text,
        shown: fresh.includes(x) })),
      journal: journal.map((j) => ({ id: j.id, key: key(j), text: j.text, shown: updates.includes(j) })),
      situation: view, situationIds: situation.ids };
  }
  const block = (rows: typeof events, entries: typeof journal, people: typeof profiles, state: string) => [
    people.length ? ['<profiles>', ...people.map((p) => p.text), '</profiles>'].join('\n') : '',
    entries.length ? ['<journal>', ...entries.map((j) => `[${j.id}] ${j.text}`), '</journal>'].join('\n') : '',
    experienceBlock(rows, zone), hits.block, state,
  ].filter(Boolean).join('\n\n');
  return { block: block(fresh, updates, newlyNamed, situation.block), freshBlock: block(events, journal, profiles, freshSituation.block),
    ids: [...hits.ids, ...newlyNamed.map((p) => p.id), ...fresh.map((x) => `today:${x.id}`), ...updates.map(key), ...situation.ids] };
}
