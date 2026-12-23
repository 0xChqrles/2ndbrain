// Read-only memory tools served by the gate to harness sessions (`memory_search`, `memory_get`, `message_find`;
// ORGANIZATION.md §4.2; MEMORY.md §8.6). Full-text search over every event, the owner's conversations with the agents
// (`messages`), the current claims and the sections of the `knowledge/` files (orch/knowledge.ts), ranked by `ts_rank × status boost
// × recency decay × scope boost × use` (D-336), top 10. Every agent reads all memory (D-240): the domain filter is gone
// (D-256); the session's project only ranks its own items first (§8.7). Domain survives only as synthetic versus real
// (ARCHITECTURE §7.1, D-257): a synthetic session sees only the synthetic world and a real one never sees it, so
// made-up people never reach a real prompt and real memory never reaches a recorded cassette. The knowledge
// repository is the instance's: real memory as soon as the instance ingests a real source. The owner's CLI passes no
// scope and sees everything. message_find (D-430) reads the same events by author, source, conversation and time instead
// of by their words, and memory_get on an event brings its thread and files. Nothing here writes.

import type postgres from 'postgres';
import { filePath } from '../core/attachments.js';
import { compactShown } from '../core/evidence.js';
import type { Db } from '../core/db.js';

export interface MemoryHit {
  /**
   * `event` (a recorded message from a source), `message` (a turn of the owner's conversation with an agent; `source`
   * is `thread`, `thread_key` the thread id), `claim` (a belief with provenance and status) or `file` (a section of a
   * `knowledge/` file; `id` is `<path>#<section>`, `source` is `knowledge`).
   */
  type: 'event' | 'message' | 'claim' | 'file';
  id: string;
  occurred_at: string;
  source: string;
  thread_key: string | null;
  author: string | null;
  snippet: string;
  /** Claims only: kind, epistemic status and computed origin (§5.3: epistemics are rendered). */
  kind?: string;
  status?: string;
  origin?: string;
}

export interface MemoryEvent extends MemoryHit {
  direction: string;
  permalink: string | null;
  text: string;
}

export interface MemoryClaim {
  type: 'claim';
  id: string;
  kind: string;
  status: string;
  origin: string;
  clean_chain: boolean;
  text: string;
  author: string;
  recorded_at: string;
  valid_from: string;
  attrs: Record<string, unknown>;
  evidence: { event_id: string | null; message_id: string | null; doc_path: string | null; quote: string | null; origin: string }[];
}

/** Hits by default; a caller asks for more with `limit` and pages with `offset` (no maximum, D-319). */
export const MEMORY_SEARCH_DEFAULT = 10;
/** A hit's snippet: a pointer, not the text; memory_get returns the whole text. */
const SNIPPET_CHARS = 280;
/** What the Instagram import writes before the caption of a shared post, and what a reader sees: those words are not the sender's (D-454). */
const CAPTION = '[shared caption] ';
const SHARED_POST = '[a post by someone else, only shared here; these are not the sender\'s words] ';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Events carry no epistemic status; they rank like an `observed` claim [ASSUMPTION: 0.9]. */
const EVENT_BOOST = 0.9;

/** A thread's message, by id (memory_get). */
export interface MemoryMessage {
  type: 'message';
  id: string;
  thread_id: string;
  agent_id: string;
  seq: number;
  author: 'owner' | 'agent';
  at: string;
  text: string;
}

/** A `knowledge/` file's section (`path#n`), or the whole file (`path`), as indexed at HEAD (memory_get). */
export interface MemoryFile {
  type: 'file';
  id: string;
  path: string;
  /** The section's number; null when the whole file was asked for. */
  section: number | null;
  heading: string | null;
  commit: string;
  changed_at: string;
  text: string;
  /** memory_get's default form (D-436): the citation ids left out of `text`; absent when the lists are whole. */
  evidence_hidden?: number;
}

/**
 * memory_get's default form of a file (D-436): each citation list of more than SHORT_LIST ids as its first id and the
 * count of the others, so a section of megabytes of ids reads as its statements; `full_evidence` skips it.
 */
export function shownFile(f: MemoryFile): MemoryFile {
  const c = compactShown(f.text);
  return c.hidden === 0 ? f : { ...f, text: c.text, evidence_hidden: c.hidden };
}

/** Items of the session's own project rank this much higher (§8.7) [ASSUMPTION: a tuning default]. */
export const SCOPE_BOOST = 1.5;

/**
 * A session's domain and project, or null for the owner (no filter). Only `synthetic` versus real filters (D-257);
 * `project` (`project:<slug>`, a Project Lead's) ranks that project's items first.
 */
export type MemoryScope = { domain: string; project?: string | null } | null;

/** A session's scope: its domain, and the project of a Project Lead (`pl:<slug>`). */
export function sessionScope(s: { agentId: string; domain: string }): Exclude<MemoryScope, null> {
  return { domain: s.domain, project: s.agentId.startsWith('pl:') ? `project:${s.agentId.slice(3)}` : null };
}

/** SQL parameters for the synthetic/real split: `all` skips it, otherwise rows must match `synthetic`. */
function split(scope: MemoryScope): { all: boolean; synthetic: boolean } {
  return { all: scope === null, synthetic: scope?.domain === 'synthetic' };
}

/**
 * Top matches for a free-text query: any of its words (OR; hyphenated words stay phrases), simple config,
 * unaccented, over events, thread messages, current claims (`rejected`, `superseded` and `retracted` ones are
 * history, not belief) and `knowledge/` file sections. Score = ts_rank × status boost (confirmed 1.0, observed 0.9,
 * inferred 0.6, proposed 0.5; events and messages 0.9, files 1.0) × a 30-day half-life recency decay (none for
 * decisions, preferences, directives and files: a file is kept current) × SCOPE_BOOST for the session's project ×
 * `1 + ln(1 + use_count)` for claims (D-336). AND semantics missed relevant messages in S05: agents write
 * several-word queries, and one absent word dropped the hit.
 */
export async function memorySearch(sql: Db, scope: MemoryScope, query: string, limit = MEMORY_SEARCH_DEFAULT, offset = 0)
  : Promise<MemoryHit[]> {
  const { all, synthetic } = split(scope);
  const project = scope?.project ?? null;
  const q = query.trim();
  if (q.length === 0) throw new RangeError('query must not be empty');
  const n = Math.max(1, Math.floor(limit));
  const skip = Math.max(0, Math.floor(offset));
  const rows = await sql<(MemoryHit & { score: number; kind: string | null; status: string | null; origin: string | null })[]>`
    WITH q AS (SELECT replace(plainto_tsquery('simple', unaccent_imm(${q}))::text, ' & ', ' | ')::tsquery AS tq,
                      ${project}::text AS project, ${SCOPE_BOOST}::float8 AS boost),
    hits AS (
      SELECT 'event' AS type, e.id::text AS id, e.occurred_at AS at, e.source_id AS source, e.thread_key, a.name AS author,
             left(replace(coalesce(e.text, ''), ${CAPTION}, ${SHARED_POST}), ${SNIPPET_CHARS}) AS snippet, NULL::text AS kind, NULL::text AS status,
             NULL::text AS origin,
             ts_rank(e.tsv, q.tq) * ${EVENT_BOOST}
               * power(0.5, greatest(extract(epoch FROM now() - e.occurred_at), 0) / (30 * 86400.0))
               * CASE WHEN e.scope = q.project THEN q.boost ELSE 1.0 END AS score
      FROM events e LEFT JOIN entities a ON a.id = e.author_id, q
      WHERE e.erased_at IS NULL AND e.tsv @@ q.tq AND (${all}::boolean OR (e.domain = 'synthetic') = ${synthetic}::boolean)
      UNION ALL
      SELECT 'message', m.id::text, m.at, 'thread', m.thread_id::text, CASE m.author WHEN 'owner' THEN 'owner' ELSE t.agent_id END,
             left(m.text, ${SNIPPET_CHARS}), NULL, NULL, NULL,
             ts_rank(m.tsv, q.tq) * ${EVENT_BOOST} * power(0.5, greatest(extract(epoch FROM now() - m.at), 0) / (30 * 86400.0))
               * CASE WHEN t.scope = q.project THEN q.boost ELSE 1.0 END
      FROM messages m JOIN threads t ON t.id = m.thread_id, q
      WHERE m.tsv @@ q.tq AND (${all}::boolean OR (t.domain = 'synthetic') = ${synthetic}::boolean)
      UNION ALL
      SELECT 'claim', c.id::text, lower(c.recorded), 'memory', NULL, c.author, left(c.text, ${SNIPPET_CHARS}), c.kind, c.status,
             c.origin,
             ts_rank(c.tsv, q.tq)
               * CASE c.status WHEN 'confirmed' THEN 1.0 WHEN 'observed' THEN 0.9 WHEN 'inferred' THEN 0.6 ELSE 0.5 END
               * CASE WHEN c.kind IN ('decision', 'preference', 'directive') THEN 1.0
                      ELSE power(0.5, greatest(extract(epoch FROM now() - lower(c.recorded)), 0) / (30 * 86400.0)) END
               * CASE WHEN c.scope = q.project THEN q.boost ELSE 1.0 END * (1 + ln(1 + c.use_count))
      FROM claims c, q
      WHERE upper_inf(c.recorded) AND (${all}::boolean OR (c.domain = 'synthetic') = ${synthetic}::boolean)
        AND c.status IN ('observed', 'inferred', 'proposed', 'confirmed') AND c.tsv @@ q.tq
      UNION ALL
      SELECT 'file', f.path || '#' || f.section, f.changed_at, 'knowledge', NULL, NULL, left(f.text, ${SNIPPET_CHARS}), NULL,
             NULL, NULL, ts_rank(f.tsv, q.tq) * CASE WHEN f.scope = q.project THEN q.boost ELSE 1.0 END
      FROM knowledge_files f, q
      WHERE f.tsv @@ q.tq AND (${all}::boolean OR NOT ${synthetic}::boolean
        OR NOT EXISTS (SELECT 1 FROM sources WHERE status = 'active' AND domain <> 'synthetic'))
    )
    SELECT type, id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at, source, thread_key,
           author, snippet, kind, status, origin, score
    FROM hits ORDER BY score DESC, at DESC, id LIMIT ${n} OFFSET ${skip}`;
  return rows.map(({ score: _s, kind, status, origin, ...h }) => (h.type === 'claim'
    ? { ...h, kind: kind ?? '', status: status ?? '', origin: origin ?? '' } : h));
}

/** One thread message by id; null when absent or on the other side of the synthetic/real split. */
export async function memoryGetMessage(sql: Db, scope: MemoryScope, id: string): Promise<MemoryMessage | null> {
  if (!UUID_RE.test(id)) return null;
  const { all, synthetic } = split(scope);
  const [row] = await sql<MemoryMessage[]>`
    SELECT 'message' AS type, m.id::text, m.thread_id::text, t.agent_id, m.seq, m.author,
           to_char(m.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, m.text
    FROM messages m JOIN threads t ON t.id = m.thread_id
    WHERE m.id = ${id} AND (${all}::boolean OR (t.domain = 'synthetic') = ${synthetic}::boolean)`;
  return row ?? null;
}

/**
 * A `knowledge/` file's section by the id memory_search returned (`<path>#<n>`), or the whole indexed file by its
 * path; null when not indexed, or for a synthetic session on an instance that ingests a real source.
 */
export async function memoryGetFile(sql: Db, scope: MemoryScope, id: string): Promise<MemoryFile | null> {
  const m = /^(.+)#(\d+)$/.exec(id);
  const path = m?.[1] ?? id;
  const section = m?.[2] === undefined ? null : Number(m[2]);
  const { all, synthetic } = split(scope);
  const rows = await sql<{ section: number; heading: string | null; commit: string; changed_at: string; text: string }[]>`
    SELECT section, heading, commit, to_char(changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS changed_at, text
    FROM knowledge_files
    WHERE path = ${path} AND (${section}::int IS NULL OR section = ${section}::int)
      AND (${all}::boolean OR NOT ${synthetic}::boolean
        OR NOT EXISTS (SELECT 1 FROM sources WHERE status = 'active' AND domain <> 'synthetic'))
    ORDER BY section`;
  const first = rows[0];
  if (!first) return null;
  return { type: 'file', id, path, section, heading: section === null ? null : first.heading, commit: first.commit,
    changed_at: first.changed_at, text: rows.map((r) => r.text).join('\n\n') };
}

/**
 * One event by id, any version of it (a citation of an edited message still resolves), with its conversation, files and
 * thread (threadAround; D-430); null when absent, erased or on the other side of the synthetic/real split.
 */
export async function memoryGet(sql: Db, scope: MemoryScope, id: string, o: { dataDir?: string | null } = {})
  : Promise<MemoryEventFull | null> {
  if (!UUID_RE.test(id)) return null;
  const { all, synthetic } = split(scope);
  const [row] = await sql<MemoryEvent[]>`
    SELECT 'event' AS type, e.id::text, to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at,
           e.source_id AS source, e.thread_key, a.name AS author, left(replace(coalesce(e.text, ''), ${CAPTION}, ${SHARED_POST}), ${SNIPPET_CHARS}) AS snippet,
           e.direction, e.permalink, replace(coalesce(e.text, ''), ${CAPTION}, ${SHARED_POST}) AS text
    FROM events e LEFT JOIN entities a ON a.id = e.author_id
    WHERE e.id = ${id} AND e.erased_at IS NULL AND (${all}::boolean OR (e.domain = 'synthetic') = ${synthetic}::boolean)`;
  if (!row) return null;
  const dataDir = o.dataDir ?? null;
  const [full] = await decorate(sql, scope, await selectMessages(sql, scope, { ids: [id], anyVersion: true, order: 'asc', limit: 1 }), dataDir);
  const thread = full ? await threadAround(sql, scope, full, { dataDir }) : { messages: [], whole: true };
  return { ...row, conversation: full?.conversation ?? { key: null, type: null, title: null }, thread_size: full?.thread_size ?? 1,
    profile: full?.profile ?? null, attachments: full?.attachments ?? [], thread: thread.messages, thread_whole: thread.whole };
}

/**
 * One claim by id, with its evidence (any version of the lineage, so a superseded citation still resolves); null on
 * the other side of the synthetic/real split.
 */
export async function memoryGetClaim(sql: Db, scope: MemoryScope, id: string): Promise<MemoryClaim | null> {
  if (!UUID_RE.test(id)) return null;
  const { all, synthetic } = split(scope);
  const [c] = await sql<Omit<MemoryClaim, 'evidence' | 'type'>[]>`
    SELECT id::text, kind, status, origin, clean_chain, text, author, attrs,
           to_char(lower(recorded) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS recorded_at,
           to_char(lower(valid) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_from
    FROM claims WHERE id = ${id} AND (${all}::boolean OR (domain = 'synthetic') = ${synthetic}::boolean)`;
  if (!c) return null;
  const evidence = await sql<MemoryClaim['evidence']>`
    SELECT event_id::text, message_id::text, doc_path, quote, origin FROM claim_evidence WHERE claim_id = ${id}`;
  return { type: 'claim', ...c, evidence: [...evidence] };
}

// ─────────────────────────────── message_find (D-430) ───────────────────────────────
//
// "Look at what Alice said on Slack", "the last message in #general": the recorded messages of a person, a source, a
// conversation or a period, newest first, in one call. memory_search ranks by the words of the text, so it never finds a
// message by its author or its place; this reads the same events by who wrote them and where. Deterministic: a name
// resolves over entity names, the profiles' titles, spellings and `sbrain-alias:` lines and the merged_into closure, and
// a name that fits several people returns all of them, each message tagged with whose it is. The agent decides.

/** Messages message_find returns by default: a page, not a cap (`limit` asks for more, `offset` pages; D-319). */
export const MESSAGE_FIND_DEFAULT = 20;
/**
 * A chat without threads (a DM, a WhatsApp chat) is one thread as long as the chat: memory_get gives the messages on
 * each side of the one asked for, and message_find with `conversation` reads the rest.
 */
export const THREAD_AROUND = 20;

/** Folded words: unaccented, lower case, letters and digits only (the same folding the recall cue uses). */
export const foldWords = (s: string): string[] => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** What people call a source, folded, to the connectors it means (`source` argument; the recall cue reads CUE_SOURCES). */
const SOURCE_WORDS: Readonly<Record<string, readonly string[]>> = {
  slack: ['slack'], whatsapp: ['whatsapp'], telegram: ['telegram_user'],
  mail: ['gmail'], mails: ['gmail'], email: ['gmail'], emails: ['gmail'], 'e mail': ['gmail'], 'e mails': ['gmail'], gmail: ['gmail'],
  courriel: ['gmail'], courriels: ['gmail'], imessage: ['messages_export'], imessages: ['messages_export'], sms: ['messages_export'],
  instagram: ['instagram_export'], calendar: ['google_calendar'], agenda: ['google_calendar'], bear: ['bear'],
  claude: ['claude_export'], chatgpt: ['chatgpt_export'],
};
/** The words of an owner's message that name where something was said ("on Slack", "sur WhatsApp", "par mail"). */
export const CUE_SOURCES: ReadonlySet<string> = new Set(['slack', 'whatsapp', 'telegram', 'mail', 'mails', 'email', 'emails',
  'gmail', 'courriel', 'courriels', 'imessage', 'imessages', 'sms', 'instagram']);
/** Where people talk with the owner: the authors recall's first-name cue reads besides the profiles. */
export const CHAT_CONNECTORS: readonly string[] = ['slack', 'telegram_user', 'whatsapp', 'messages_export', 'instagram_export', 'sim'];
/** `conversation: "dm"`: a Slack DM or group DM, a Telegram or WhatsApp private chat. */
const DM_TYPES: readonly string[] = ['im', 'mpim', 'user'];
/** An entity named after its account until a connector saw a name (`slack_user:U07…`): no one says that. */
const PLACEHOLDER = /^[a-z_]+:\S+$/;

/** The sources some words name: a source id, a connector, or one of SOURCE_WORDS. `unknown`: the words that named none. */
export async function sourcesNamed(sql: Db, names: readonly string[]): Promise<{ ids: string[]; unknown: string[] }> {
  const all = await sql<{ id: string; connector: string }[]>`SELECT id, connector FROM sources WHERE status <> 'revoked' ORDER BY id`;
  const ids = new Set<string>();
  const unknown: string[] = [];
  for (const n of names) {
    const w = n.trim().toLowerCase();
    const connectors = SOURCE_WORDS[foldWords(w).join(' ')] ?? [];
    const hit = all.filter((s) => s.id === w || s.connector === w || connectors.includes(s.connector));
    if (hit.length === 0) unknown.push(n);
    for (const s of hit) ids.add(s.id);
  }
  return { ids: [...ids], unknown };
}

/** A person as message_find resolves one. */
export interface FoundPerson {
  /** The profile's title, else the account's name. */
  name: string;
  /** The people/ profile that binds them; null for an account no profile binds yet. */
  profile: string | null;
  /** Every entity they write as: the accounts their profile binds, with the merged_into closure of each. */
  entities: string[];
  /** The spelling that matched (folded). */
  matched: string;
  /** Their latest visible message, and the sources they wrote on. */
  last_at: string | null;
  sources: string[];
}

/** Internal: a person with every spelling of their name (folded) and whether it is the owner. */
export interface NamedPerson extends Omit<FoundPerson, 'matched' | 'last_at' | 'sources'> {
  key: string;
  spellings: string[];
  owner: boolean;
}

/** A profile title's spellings: `Robert Smith (Bob)` is both. */
const spell = (n: string): string[] => {
  const m = /^(.+?)\s+\(([^()]+)\)$/.exec(n.trim());
  return m ? [m[1]!, m[2]!] : [n.trim()];
};

interface ProfileHead { path: string; title: string; spellings: string[]; ids: string[] }

/** The people/ profiles the scope sees (memory_get's rule for files): title, spellings, aliases and the entities bound. */
async function profileHeads(sql: Db, scope: MemoryScope): Promise<ProfileHead[]> {
  const { all, synthetic } = split(scope);
  const rows = await sql<{ path: string; text: string }[]>`
    SELECT path, text FROM knowledge_files WHERE section = 0 AND path LIKE 'people/%'
      AND (${all}::boolean OR NOT ${synthetic}::boolean
        OR NOT EXISTS (SELECT 1 FROM sources WHERE status = 'active' AND domain <> 'synthetic'))
    ORDER BY path`;
  return rows.flatMap(({ path, text }) => {
    const title = /^# (.+)$/m.exec(text)?.[1]?.trim();
    if (!title) return [];
    const aliases = [...text.matchAll(/^sbrain-alias: (.+)$/gm)].map((m) => m[1]!);
    return [{ path, title, spellings: [title, ...aliases].flatMap(spell),
      ids: [...text.matchAll(/^sbrain-entity:\s*([0-9a-f-]{36})\s*$/gim)].map((m) => m[1]!.toLowerCase()) }];
  });
}

/** The order of life/ in about_owner, which gives all of it (D-452, D-454): what matters most first, for a client that cuts a long answer. */
export const LIFE_PAGES = ['life/me.md', 'life/portraits.md', 'life/relations.md', 'life/gouts.md'] as const;
/** Claude Code writes a longer tool answer to a file instead of showing it, unless the tool says how long it may be (500,000 at most). */
export const LONG_ANSWER = { 'anthropic/maxResultSizeChars': 500_000 } as const;

export interface Life {
  pages: { path: string; changed_at: string; text: string }[];
  /** The profile of each person the pages name. */
  profiles: { name: string; path: string }[];
}

/** `about_owner` (D-452): the owner's life pages, whole, and where to read further. No search and no model: three reads. */
export async function aboutOwner(sql: Db, scope: MemoryScope): Promise<Life> {
  const paths = (await sql<{ path: string }[]>`SELECT DISTINCT path FROM knowledge_files WHERE path LIKE 'life/%' ORDER BY path`).map((r) => r.path);
  const ordered = [...LIFE_PAGES.filter((p) => paths.includes(p)), ...paths.filter((p) => !(LIFE_PAGES as readonly string[]).includes(p))];
  const files = (await Promise.all(ordered.map((p) => memoryGetFile(sql, scope, p)))).filter((f) => f !== null);
  const pages = files.map((f) => ({ path: f.path, changed_at: f.changed_at, text: shownFile(f).text }));
  if (pages.length === 0) return { pages, profiles: [] };
  const said = ` ${foldWords(pages.map((p) => p.text).join(' ')).join(' ')} `;
  const profiles = (await profileHeads(sql, scope)).filter((h) => h.spellings.map((s) => foldWords(s).join(' ')).some((s) => s.length >= 3 && said.includes(` ${s} `)));
  return { pages, profiles: profiles.map((h) => ({ name: h.title, path: h.path })) };
}

/** Each id's whole merge tree: its survivor (the root, followed at any depth) and everyone merged into it. */
async function mergeTrees(sql: Db, ids: readonly string[]): Promise<Map<string, { root: string; name: string; owner: boolean; members: string[] }>> {
  const valid = [...new Set(ids.map((i) => i.toLowerCase()).filter((i) => UUID_RE.test(i)))];
  if (valid.length === 0) return new Map();
  const rows = await sql<{ start: string; root: string; name: string; owner: boolean; members: string[] }[]>`
    WITH RECURSIVE up AS (
      SELECT e.id AS start, e.id, e.merged_into FROM entities e WHERE e.id = ANY(${valid}::uuid[])
      UNION SELECT up.start, p.id, p.merged_into FROM up JOIN entities p ON p.id = up.merged_into),
    roots AS (SELECT DISTINCT start, id AS root FROM up WHERE merged_into IS NULL),
    down AS (SELECT root, root AS id FROM (SELECT DISTINCT root FROM roots) r
      UNION SELECT down.root, c.id FROM down JOIN entities c ON c.merged_into = down.id)
    SELECT r.start::text, r.root::text, n.name, coalesce(n.attrs->>'owner' = 'true', false) AS owner,
      ARRAY(SELECT d.id::text FROM down d WHERE d.root = r.root ORDER BY d.id) AS members
    FROM roots r JOIN entities n ON n.id = r.root`;
  return new Map(rows.map((r) => [r.start, r]));
}

/**
 * The people one of `words` (folded) may name: person entities whose name holds the word (`prefix`: a word starting
 * with it), and the profiles whose title, spelling or alias does. Accounts a profile binds are that profile's person;
 * the others are grouped by their merge tree. Each comes with every spelling of their name. Matching is the caller's.
 */
export async function peopleByWords(sql: Db, scope: MemoryScope, words: readonly string[], o: { prefix?: boolean } = {})
  : Promise<NamedPerson[]> {
  const ws = [...new Set(words.filter((w) => /^[\p{L}\p{N}]+$/u.test(w)))];
  if (ws.length === 0) return [];
  const has = (spelling: string): boolean => foldWords(spelling).some((t) => ws.some((w) => (o.prefix ? t.startsWith(w) : t === w)));
  const heads = await profileHeads(sql, scope);
  const tq = ws.map((w) => (o.prefix ? `${w}:*` : w)).join(' | ');
  const named = (await sql<{ id: string; name: string }[]>`
    SELECT id::text, name FROM entities
    WHERE kind = 'person'
      AND to_tsvector('simple', regexp_replace(unaccent_imm(name), '[^[:alnum:]]+', ' ', 'g')) @@ to_tsquery('simple', ${tq})`)
    .filter((e) => !PLACEHOLDER.test(e.name) && has(e.name));
  const trees = await mergeTrees(sql, [...named.map((e) => e.id), ...heads.flatMap((h) => h.ids)]);
  const people = new Map<string, NamedPerson>();
  const boundTo = new Map<string, NamedPerson>();
  for (const h of heads) {
    const p: NamedPerson = { key: h.path, name: h.title, profile: h.path, owner: false, spellings: h.spellings.map((s) => foldWords(s).join(' ')),
      entities: [...new Set(h.ids.flatMap((id) => trees.get(id)?.members ?? []))] };
    p.owner = h.ids.some((id) => trees.get(id)?.owner === true);
    for (const id of p.entities) if (!boundTo.has(id)) boundTo.set(id, p);
    if (h.spellings.some(has)) people.set(p.key, p);
  }
  for (const e of named) {
    const tree = trees.get(e.id);
    if (!tree) continue;
    const p = boundTo.get(e.id) ?? people.get(`entity:${tree.root}`)
      ?? { key: `entity:${tree.root}`, name: tree.name, profile: null, owner: tree.owner, spellings: [], entities: tree.members };
    const s = foldWords(e.name).join(' ');
    if (!p.spellings.includes(s)) p.spellings.push(s);
    people.set(p.key, p);
  }
  return [...people.values()];
}

/** Each person's latest visible message and the sources they wrote on; a person with neither a profile nor a message is dropped. */
export async function describePeople(sql: Db, scope: MemoryScope, people: readonly (NamedPerson & { matched: string })[])
  : Promise<FoundPerson[]> {
  const { all, synthetic } = split(scope);
  const pairs = people.flatMap((p) => p.entities.map((id) => ({ key: p.key, id })));
  const stats = new Map<string, { last_at: string | null; sources: string[] }>();
  if (pairs.length) {
    const rows = await sql<{ key: string; last_at: string | null; sources: string[] }[]>`
      SELECT p.key, to_char(max(e.occurred_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_at,
        array_agg(DISTINCT e.source_id ORDER BY e.source_id) AS sources
      FROM unnest(${pairs.map((x) => x.key)}::text[], ${pairs.map((x) => x.id)}::uuid[]) AS p(key, id)
      JOIN events e ON e.author_id = p.id JOIN sources s ON s.id = e.source_id
      WHERE e.erased_at IS NULL AND s.status <> 'revoked' AND (${all}::boolean OR (e.domain = 'synthetic') = ${synthetic}::boolean)
      GROUP BY p.key`;
    for (const r of rows) stats.set(r.key, r);
  }
  return people.flatMap((p) => {
    const s = stats.get(p.key);
    if (!s && p.profile === null) return [];
    return [{ name: p.name, profile: p.profile, entities: p.entities, matched: p.matched, last_at: s?.last_at ?? null, sources: s?.sources ?? [] }];
  }).sort((a, b) => (b.last_at ?? '').localeCompare(a.last_at ?? '') || a.name.localeCompare(b.name));
}

/**
 * Who `from` names: an entity id, a people/ profile path, an account (a Slack user id, an email address, a phone number,
 * a handle), else a name. A name matches every person one of whose spellings holds all its words, whole; when none
 * does, the words as prefixes ("Max" for Maxime). Every match is returned.
 */
export async function resolveFrom(sql: Db, scope: MemoryScope, from: string): Promise<FoundPerson[]> {
  const raw = from.trim();
  const exact: (NamedPerson & { matched: string })[] = [];
  const heads = await profileHeads(sql, scope);
  const head = heads.find((h) => h.path === raw || h.path === `${raw}.md`);
  const accounts = UUID_RE.test(raw) ? [raw.toLowerCase()] : (await sql<{ id: string }[]>`
    SELECT DISTINCT x.entity_id::text AS id FROM entity_aliases x JOIN entities n ON n.id = x.entity_id
    WHERE n.kind = 'person' AND lower(x.value) = ANY(${[...new Set([raw, raw.replace(/^[@+]/, '')].map((v) => v.toLowerCase()))]}::text[])`)
    .map((r) => r.id);
  if (head || accounts.length) {
    const trees = await mergeTrees(sql, [...accounts, ...heads.flatMap((h) => h.ids)]);
    const bound = (id: string): ProfileHead | undefined =>
      heads.find((h) => h.ids.some((b) => trees.get(b)?.members.includes(id)));
    for (const h of [head, ...accounts.map(bound)].filter((x) => x !== undefined)) {
      if (exact.some((p) => p.key === h.path)) continue;
      exact.push({ key: h.path, name: h.title, profile: h.path, owner: false, spellings: [], matched: raw,
        entities: [...new Set(h.ids.flatMap((id) => trees.get(id)?.members ?? []))] });
    }
    for (const id of accounts) {
      const t = trees.get(id);
      if (!t || bound(id) || exact.some((p) => p.key === `entity:${t.root}`)) continue;
      exact.push({ key: `entity:${t.root}`, name: t.name, profile: null, owner: t.owner, spellings: [], matched: raw, entities: t.members });
    }
  }
  // An account, a path or a whole-word name first, all of them; prefixes only when none of those names anyone.
  const words = foldWords(raw);
  const named = async (prefix: boolean) => words.length === 0 ? [] : (await peopleByWords(sql, scope, words, { prefix })).flatMap((p) => {
    const s = p.spellings.find((sp) => { const t = sp.split(' '); return words.every((w) => t.some((x) => (prefix ? x.startsWith(w) : x === w))); });
    return s === undefined || exact.some((e) => e.key === p.key) ? [] : [{ ...p, matched: s }];
  });
  const first = await describePeople(sql, scope, [...exact, ...await named(false)]);
  return first.length ? first : describePeople(sql, scope, await named(true));
}

/** A file attached to a message; `path` is the stored copy on this machine (null when not stored or no data dir is known). */
export interface FoundAttachment { id: string; name: string | null; mime: string | null; size: number | null; status: string; path: string | null }

/** A message as message_find and memory_get return it: whole, with its conversation, thread and files. */
export interface FoundMessage {
  type: 'event';
  id: string;
  at: string;
  source: string;
  conversation: { key: string | null; type: string | null; title: string | null };
  thread_key: string | null;
  /** The messages in its thread (a chat without threads: the whole chat). */
  thread_size: number;
  /** `owner` for the owner's own words, `owner (sent by sbrain)` for what an agent sent as the owner. */
  author: string | null;
  /** The people/ profile its author is bound to. */
  profile: string | null;
  direction: string;
  permalink: string | null;
  text: string;
  attachments: FoundAttachment[];
}

interface Filter {
  authors?: readonly string[] | null;
  sources?: readonly string[] | null;
  keys?: readonly string[] | null;
  types?: readonly string[] | null;
  query?: string | null;
  /** Any of these words, best first instead of by date (topicTerms). */
  terms?: readonly { query: string; weight: number }[] | null;
  /** Only what people wrote: no chat with an AI assistant, no broadcast channel. */
  peopleOnly?: true | null;
  /** Events of this scope only. */
  scope?: string | null;
  since?: Date | null;
  until?: Date | null;
  direction?: 'in' | 'out' | null;
  thread?: { source: string; key: string } | null;
  ids?: readonly string[] | null;
  /** Any version of the message, and a deletion too (memory_get by id): only the erased stay out. */
  anyVersion?: boolean;
  /** Strictly before or after this message (a thread window). */
  before?: { at: Date; id: string } | null;
  after?: { at: Date; id: string } | null;
  order: 'desc' | 'asc';
  limit: number | null;
  offset?: number;
}

type Row = Omit<FoundMessage, 'thread_size' | 'profile' | 'attachments'> & { atTs: Date; authorId: string | null; rawId: string | null };

/** `e` is the message as it stands: no later version of it (an edit replaces, a deletion hides), and not a deletion. */
const LATEST = `NOT EXISTS (SELECT 1 FROM events v WHERE v.source_id = e.source_id AND v.object_key = e.object_key
    AND v.object_version > e.object_version)
  AND NOT EXISTS (SELECT 1 FROM event_stages d WHERE d.event_id = e.id AND d.stage = 'normalize' AND d.result->>'kind' = 'delete')`;

/**
 * The visible messages a filter selects: the latest version of each (an edit replaces, a deletion hides), never an erased
 * one, a revoked source's, or one across the synthetic/real split.
 */
async function selectMessages(sql: Db, scope: MemoryScope, f: Filter): Promise<Row[]> {
  const { all, synthetic } = split(scope);
  const empty = sql``;
  const and = <T>(v: T | null | undefined, frag: (x: T) => postgres.Fragment): postgres.Fragment =>
    (v === null || v === undefined ? empty : frag(v));
  const order = f.order === 'asc' ? sql`e.occurred_at, e.id` : sql`e.occurred_at DESC, e.id DESC`;
  // The words of a topic, best first (topicTerms). Each word is its own index scan, so no text vector is read back; the
  // stored size stands for the length (a long text holds more words by chance), and age counts for a little over half.
  const terms = f.terms ?? null;
  const from = terms === null ? sql`events e` : sql`(SELECT h.id, sum(w.weight) AS s
      FROM unnest(${terms.map((t) => t.query)}::text[], ${terms.map((t) => t.weight)}::float8[]) AS w(q, weight)
      JOIN events h ON h.tsv @@ w.q::tsquery GROUP BY h.id) hit JOIN events e ON e.id = hit.id`;
  const pickOrder = terms === null ? order : sql`hit.s
      * (0.4 + 0.6 * power(0.5, greatest(extract(epoch FROM now() - e.occurred_at), 0) / (90 * 86400.0)))
      / (1 + 0.2 * ln(1 + pg_column_size(e.tsv) / 300.0)) DESC, e.occurred_at DESC, e.id DESC`;
  return sql<Row[]>`
    WITH pick AS (SELECT p.id, row_number() OVER () AS rank FROM (
      SELECT e.id FROM ${from} JOIN sources s ON s.id = e.source_id
      WHERE e.erased_at IS NULL AND s.status <> 'revoked' AND (${all}::boolean OR (e.domain = 'synthetic') = ${synthetic}::boolean)
        ${f.anyVersion ? empty : sql.unsafe(`AND ${LATEST}`)}
        ${and(f.authors, (x) => sql`AND e.author_id = ANY(${[...x]}::uuid[])`)}
        ${and(f.sources, (x) => sql`AND e.source_id = ANY(${[...x]}::text[])`)}
        ${and(f.keys, (x) => sql`AND e.id IN (SELECT event_id FROM event_stages WHERE stage = 'normalize'
          AND result #>> '{conversation,key}' = ANY(${[...x]}::text[]))`)}
        ${and(f.types, (x) => sql`AND e.id IN (SELECT event_id FROM event_stages WHERE stage = 'normalize'
          AND result #>> '{conversation,type}' = ANY(${[...x]}::text[]))`)}
        ${and(f.peopleOnly, () => sql`AND s.connector <> ALL(${[...AI_CHATS]}::text[]) AND NOT EXISTS (SELECT 1 FROM entity_aliases b
          WHERE b.entity_id = e.author_id AND b.alias_kind = 'telegram_channel')`)}
        ${and(f.query, (x) => sql`AND e.tsv @@ plainto_tsquery('simple', unaccent_imm(${x}))`)}
        ${and(f.scope, (x) => sql`AND e.scope = ${x}`)}
        ${and(f.since, (x) => sql`AND e.occurred_at >= ${x}`)}
        ${and(f.until, (x) => sql`AND e.occurred_at <= ${x}`)}
        ${and(f.direction, (x) => sql`AND e.direction = ${x}`)}
        ${and(f.thread, (x) => sql`AND e.source_id = ${x.source} AND e.thread_key = ${x.key}`)}
        ${and(f.ids, (x) => sql`AND e.id = ANY(${[...x]}::uuid[])`)}
        ${and(f.before, (x) => sql`AND (e.occurred_at, e.id) < (${x.at}, ${x.id}::uuid)`)}
        ${and(f.after, (x) => sql`AND (e.occurred_at, e.id) > (${x.at}, ${x.id}::uuid)`)}
      ORDER BY ${pickOrder} ${f.limit === null ? empty : sql`LIMIT ${f.limit}`} OFFSET ${f.offset ?? 0}) p)
    SELECT 'event' AS type, e.id::text, e.occurred_at AS "atTs",
      to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, e.source_id AS source,
      jsonb_build_object('key', n.result #>> '{conversation,key}', 'type', n.result #>> '{conversation,type}',
        'title', coalesce(n.result #>> '{conversation,title}', (SELECT c.attrs->>'title' FROM entity_aliases x
          JOIN entities c ON c.id = x.entity_id WHERE x.alias_kind = 'conversation' AND x.value = n.result #>> '{conversation,key}'))) AS conversation,
      e.thread_key, CASE e.origin WHEN 'owner' THEN 'owner' WHEN 'owner_approved' THEN 'owner (sent by sbrain)'
        ELSE coalesce(p.name, a.name, n.result->>'author_name') END AS author,
      e.author_id::text AS "authorId", e.raw_id::text AS "rawId", e.direction, e.permalink, replace(coalesce(e.text, ''), ${CAPTION}, ${SHARED_POST}) AS text
    FROM pick JOIN events e ON e.id = pick.id LEFT JOIN event_stages n ON n.event_id = e.id AND n.stage = 'normalize'
    LEFT JOIN entities a ON a.id = e.author_id LEFT JOIN entities p ON p.id = a.merged_into
    ORDER BY pick.rank`;
}

/** Best matches in one page: whole messages, and the first ones are the ones that count. */
export const TOPIC_DEFAULT = 10;

/** A word found in more messages than this says nothing about a topic ("the", "de", "message"). */
const COMMON_WORD = 5_000;

/**
 * The words of a topic as search terms, the rare ones weighing more; a word matches with or without its final s. The
 * words too common to tell anything are left out.
 */
async function topicTerms(sql: Db, query: string): Promise<{ query: string; weight: number }[]> {
  const words = await sql<{ q: string; n: number }[]>`
    SELECT t.q, (SELECT count(*)::int FROM (SELECT 1 FROM events e WHERE e.tsv @@ t.q::tsquery LIMIT ${COMMON_WORD + 1}) c) AS n
    FROM (SELECT DISTINCT (quote_literal(stem) || ' | ' || quote_literal(stem || 's'))::tsquery::text AS q
      FROM (SELECT CASE WHEN length(word) >= 5 THEN regexp_replace(word, 's$', '') ELSE word END AS stem
        FROM unnest(tsvector_to_array(to_tsvector('simple', unaccent_imm(${query})))) AS word WHERE word !~ '\\\\') s) t`;
  return words.filter((w) => w.n > 0 && w.n <= COMMON_WORD).map((w) => ({ query: w.q, weight: Math.log(1 + 1e6 / w.n) }));
}

/** Rows made whole: their files (with the local path), their thread's size and their author's profile. */
async function decorate(sql: Db, scope: MemoryScope, rows: readonly Row[], dataDir: string | null): Promise<FoundMessage[]> {
  if (rows.length === 0) return [];
  const { all, synthetic } = split(scope);
  const raws = [...new Set(rows.flatMap((r) => (r.rawId ? [r.rawId] : [])))];
  const files = raws.length === 0 ? [] : await sql<{ raw: string; id: string; name: string | null; mime: string | null; size: string | null;
    status: string; sha: string | null }[]>`
    SELECT raw_id::text AS raw, id::text, name, mime, size::text AS size, status, sha256 AS sha FROM attachments
    WHERE raw_id = ANY(${raws}::uuid[]) ORDER BY raw_id, ordinal`;
  const threads = rows.filter((r) => r.thread_key !== null);
  const sizes = threads.length === 0 ? [] : await sql<{ source: string; key: string; n: number }[]>`
    SELECT t.source, t.key, (SELECT count(*)::int FROM events e JOIN sources s ON s.id = e.source_id
      WHERE e.source_id = t.source AND e.thread_key = t.key AND e.erased_at IS NULL AND s.status <> 'revoked'
        AND (${all}::boolean OR (e.domain = 'synthetic') = ${synthetic}::boolean) AND ${sql.unsafe(LATEST)}) AS n
    FROM (SELECT DISTINCT * FROM unnest(${threads.map((r) => r.source)}::text[], ${threads.map((r) => r.thread_key!)}::text[]) AS t(source, key)) t`;
  const size = new Map(sizes.map((s) => [`${s.source} ${s.key}`, s.n]));
  const profiles = await authorProfiles(sql, scope, rows.flatMap((r) => (r.authorId ? [r.authorId] : [])));
  return rows.map(({ atTs: _a, authorId, rawId, ...r }) => {
    const head = authorId === null ? undefined : profiles.get(authorId);
    return {
    ...r,
    // Someone else's words under the name the memory knows them by; the owner's stay `owner`.
    author: head && !r.author?.startsWith('owner') ? head.title : r.author,
    thread_size: r.thread_key === null ? 1 : size.get(`${r.source} ${r.thread_key}`) ?? 1,
    profile: head?.path ?? null,
    attachments: files.filter((f) => f.raw === rawId).map((f) => ({ id: f.id, name: f.name, mime: f.mime,
      size: f.size === null ? null : Number(f.size), status: f.status,
      path: f.status === 'stored' && f.sha !== null && dataDir ? filePath(dataDir, f.sha) : null })),
    };
  });
}

/** The profile each author is bound to, through the merge tree (a shared display name never binds anyone). */
async function authorProfiles(sql: Db, scope: MemoryScope, authors: readonly string[]): Promise<Map<string, ProfileHead>> {
  const out = new Map<string, ProfileHead>();
  if (authors.length === 0) return out;
  const heads = await profileHeads(sql, scope);
  const trees = await mergeTrees(sql, [...authors, ...heads.flatMap((h) => h.ids)]);
  const rootOf = new Map<string, ProfileHead>();
  for (const h of heads) for (const id of h.ids) { const t = trees.get(id); if (t && !rootOf.has(t.root)) rootOf.set(t.root, h); }
  for (const a of authors) { const root = trees.get(a)?.root; const head = root === undefined ? undefined : rootOf.get(root); if (head) out.set(a, head); }
  return out;
}

/** A local date's first or last instant in `zone`, or an ISO time with its offset. Throws RangeError for anything else. */
async function instant(sql: Db, when: string | Date, zone: string, edge: 'start' | 'end'): Promise<Date> {
  if (when instanceof Date) return when;
  const w = when.trim();
  if (/^\d{4}-\d\d-\d\d$/.test(w) && !Number.isNaN(Date.parse(w))) {
    const [r] = await sql<{ at: Date }[]>`
      SELECT CASE WHEN ${edge} = 'start' THEN (${w}::date)::timestamp AT TIME ZONE ${zone}
        ELSE ((${w}::date + 1)::timestamp AT TIME ZONE ${zone}) - interval '1 millisecond' END AS at`;
    if (r) return r.at;
  }
  const d = /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:?\d\d)$/.test(w) ? new Date(w) : null;
  if (d && !Number.isNaN(d.getTime())) return d;
  throw new RangeError(`not a date (YYYY-MM-DD) or an ISO time with its offset: ${w.slice(0, 40)}`);
}

/** The connectors of the owner's exported chats with AI assistants. */
const AI_CHATS = ['chatgpt_export', 'claude_export'] as const;

export interface FindQuery {
  /** A person: a name as the owner says it, an account, a people/ profile path or an entity id (resolveFrom). */
  from?: string | undefined;
  /** Already resolved people (orch's recall): used instead of `from`. */
  people?: readonly FoundPerson[] | undefined;
  /** Source ids, connectors or what people call them ("slack", "email"). */
  source?: string | readonly string[] | undefined;
  /** A conversation key, part of its title, or `dm`. */
  conversation?: string | undefined;
  /** Words that must all appear (`match: 'any'`: a topic, the best match first). */
  query?: string | undefined;
  /** Default `all`, which falls back to `any` when no message holds every word. */
  match?: 'all' | 'any' | undefined;
  /** Leave out the owner's chats with AI assistants and the broadcast channels they follow: both drown what people said. */
  peopleOnly?: boolean | undefined;
  /** Only events of this scope (`main`, `project:<slug>`: routed to a project, D-326). */
  scope?: string | undefined;
  /** From the start of a local date, or an instant. */
  since?: string | Date | undefined;
  /** Up to the end of a local date, or an instant. */
  until?: string | Date | undefined;
  direction?: 'in' | 'out' | 'any' | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface FindResult {
  /** Who `from` named (every candidate, the latest writer first); absent without `from`. */
  people?: FoundPerson[];
  /** The source ids searched; absent without `source`. */
  sources?: string[];
  /** The conversations `conversation` matched; absent without it. */
  conversations?: { key: string; title: string | null }[];
  messages: FoundMessage[];
  /** The offset of the next page; null when this one is the last. */
  next_offset: number | null;
  /** How `query` matched: every word (newest first), or some of them (best first). Absent without `query`. */
  matched?: 'all' | 'any';
  /** Why nothing came back, when nothing did; or what to try when little did. */
  note?: string;
}

/** The conversations a `conversation` argument names: its key, `dm` (by type), else titles holding it (folded, `#` dropped). */
async function conversationsNamed(sql: Db, c: string): Promise<{ keys: string[] | null; types: string[] | null; list: { key: string; title: string | null }[] }> {
  const raw = c.trim();
  if (/^(dm|dms|direct|im)$/i.test(raw)) return { keys: null, types: [...DM_TYPES], list: [] };
  const [byKey] = await sql`SELECT 1 FROM event_stages WHERE stage = 'normalize' AND result #>> '{conversation,key}' = ${raw} LIMIT 1`;
  if (byKey) return { keys: [raw], types: null, list: [{ key: raw, title: null }] };
  const want = foldWords(raw).join(' ');
  if (want === '') return { keys: [], types: null, list: [] };
  // `want` is letters, digits and spaces only (foldWords): safe inside LIKE. The database narrows, JS folds exactly.
  const titled = await sql<{ key: string; title: string }[]>`
    SELECT DISTINCT key, title FROM (
      SELECT x.value AS key, c.attrs->>'title' AS title FROM entity_aliases x JOIN entities c ON c.id = x.entity_id
      WHERE x.alias_kind = 'conversation' AND c.attrs ? 'title'
      UNION ALL
      SELECT result #>> '{conversation,key}', result #>> '{conversation,title}' FROM event_stages
      WHERE stage = 'normalize' AND result #>> '{conversation,title}' IS NOT NULL) t
    WHERE key IS NOT NULL AND title IS NOT NULL
      AND regexp_replace(lower(unaccent_imm(title)), '[^[:alnum:]]+', ' ', 'g') LIKE ${'%' + want.split(' ').join('%') + '%'}
    ORDER BY key, title`;
  const folded = titled.map((t) => ({ ...t, f: foldWords(t.title).join(' ') })).filter((t) => t.f.includes(want));
  // "general" names #general before #general-ops: a whole title wins over a title that only holds the words.
  const whole = folded.filter((t) => t.f === want);
  const chosen = whole.length ? whole : folded;
  const list = [...new Map(chosen.map((t) => [t.key, { key: t.key, title: t.title }])).values()];
  return { keys: list.map((t) => t.key), types: null, list };
}

/**
 * message_find: the visible messages that match every argument given, newest first, whole. Read-only, deterministic.
 * Throws RangeError for a since/until that is not a date or an ISO time.
 */
/** `from` as an assistant says the owner: their own messages, not someone called "Me". */
const OWNER_WORDS: ReadonlySet<string> = new Set(['me', 'myself', 'i', 'moi', 'je', 'owner', 'the owner']);

export async function findMessages(sql: Db, scope: MemoryScope, given: FindQuery, o: { zone?: string; dataDir?: string | null; notAfter?: Date | null } = {})
  : Promise<FindResult> {
  const { from, ...rest } = given;
  const q: FindQuery = from !== undefined && !rest.people && OWNER_WORDS.has(foldWords(from).join(' ')) ? { ...rest, direction: 'out' } : given;
  const zone = o.zone ?? 'UTC';
  let limit = Math.max(1, Math.floor(q.limit ?? MESSAGE_FIND_DEFAULT));
  const offset = Math.max(0, Math.floor(q.offset ?? 0));
  const since = q.since === undefined ? null : await instant(sql, q.since, zone, 'start');
  const asked = q.until === undefined ? null : await instant(sql, q.until, zone, 'end');
  // `notAfter` (the door): never anything later, whatever `until` asks.
  const until = o.notAfter && (asked === null || asked > o.notAfter) ? o.notAfter : asked;
  const out: Omit<FindResult, 'messages' | 'next_offset'> = {};
  const none = (note: string): FindResult => ({ ...out, messages: [], next_offset: null, note });

  let authors: string[] | null = null;
  if (q.people !== undefined || q.from !== undefined) {
    out.people = q.people ? [...q.people] : await resolveFrom(sql, scope, q.from ?? '');
    authors = [...new Set(out.people.flatMap((p) => p.entities))];
    if (out.people.length === 0) return none(`nobody sbrain knows is named "${q.from ?? ''}": try another spelling, a surname, or memory_search`);
  }
  let sources: string[] | null = null;
  if (q.source !== undefined) {
    const r = await sourcesNamed(sql, typeof q.source === 'string' ? [q.source] : q.source);
    sources = r.ids;
    out.sources = r.ids;
    if (r.ids.length === 0) {
      const known = (await sql<{ id: string; connector: string }[]>`SELECT id, connector FROM sources WHERE status <> 'revoked' ORDER BY id`)
        .map((s) => `${s.id} (${s.connector})`).join(', ');
      return none(`no source is called ${r.unknown.join(', ')}; the sources are: ${known}`);
    }
  }
  let keys: string[] | null = null;
  let types: string[] | null = null;
  if (q.conversation !== undefined) {
    const c = await conversationsNamed(sql, q.conversation);
    keys = c.keys;
    types = c.types;
    if (c.list.length) out.conversations = c.list;
    if (keys !== null && keys.length === 0) return none(`no conversation key or title matches "${q.conversation}"`);
  }
  const query = q.query?.trim() || null;
  const filter: Filter = { authors, sources, keys, types, scope: q.scope ?? null, since, until,
    peopleOnly: q.peopleOnly || null,
    direction: q.direction === 'in' || q.direction === 'out' ? q.direction : null, order: 'desc', limit: limit + 1, offset };
  let rows = query !== null && q.match === 'any' ? [] : await selectMessages(sql, scope, { ...filter, query });
  if (query !== null) {
    out.matched = 'all';
    // No message holds every word: the ones that hold the most telling of them. A later page follows the first one's way.
    const any = q.match === 'any' || (rows.length === 0
      && (offset === 0 || (await selectMessages(sql, scope, { ...filter, query, limit: 1, offset: 0 })).length === 0));
    if (any) {
      out.matched = 'any';
      const terms = await topicTerms(sql, query);
      if (terms.length === 0) return none('no message has any of these words, or they are all too common: try other words');
      if (q.limit === undefined) limit = TOPIC_DEFAULT;
      rows = await selectMessages(sql, scope, { ...filter, terms, limit: limit + 1 });
    }
  }
  const messages = await decorate(sql, scope, rows.slice(0, limit), o.dataDir ?? null);
  return { ...out, messages, next_offset: rows.length > limit ? offset + limit : null,
    ...(messages.length === 0 ? { note: offset > 0 ? 'no more messages' : 'no message matches all of these arguments' }
      : out.matched === 'any' && q.match !== 'any' ? { note: 'no message has all of these words: these have some of them, the best match first' }
      : out.matched === 'all' && offset === 0 && messages.length < 3
        ? { note: 'few messages have all of these words: match "any" finds more on the subject' } : {}) };
}

/**
 * The other messages of a message's thread, oldest first: the whole thread (a Slack thread), or, where the thread is the
 * whole conversation (a DM, a WhatsApp chat, an email thread), the THREAD_AROUND messages on each side of it. `whole`:
 * nothing was left out. The whole thread is returned, however long (D-319).
 */
export async function threadAround(sql: Db, scope: MemoryScope, m: Pick<FoundMessage, 'id' | 'source' | 'thread_key' | 'conversation' | 'at'>,
  o: { dataDir?: string | null } = {}): Promise<{ messages: FoundMessage[]; whole: boolean }> {
  if (m.thread_key === null) return { messages: [], whole: true };
  const thread = { source: m.source, key: m.thread_key };
  const dataDir = o.dataDir ?? null;
  if (m.thread_key !== m.conversation.key) {
    const rows = await selectMessages(sql, scope, { thread, order: 'asc', limit: null });
    return { messages: await decorate(sql, scope, rows.filter((r) => r.id !== m.id), dataDir), whole: true };
  }
  // `at` is to the second: the message's own row places it exactly (any version: an edited one's old id still does).
  const [self] = await selectMessages(sql, scope, { ids: [m.id], anyVersion: true, order: 'asc', limit: 1 });
  const pivot = { at: self?.atTs ?? new Date(m.at), id: m.id };
  const before = await selectMessages(sql, scope, { thread, before: pivot, order: 'desc', limit: THREAD_AROUND + 1 });
  const after = await selectMessages(sql, scope, { thread, after: pivot, order: 'asc', limit: THREAD_AROUND + 1 });
  return { messages: await decorate(sql, scope, [...before.slice(0, THREAD_AROUND).reverse(), ...after.slice(0, THREAD_AROUND)], dataDir),
    whole: before.length <= THREAD_AROUND && after.length <= THREAD_AROUND };
}

/** memory_get on an event: the message whole, its conversation and files, and its thread (threadAround). */
export interface MemoryEventFull extends MemoryEvent {
  conversation: FoundMessage['conversation'];
  thread_size: number;
  profile: string | null;
  attachments: FoundAttachment[];
  /** The other messages of its thread, oldest first (the latest version of this one too, when this id is an earlier one). */
  thread: FoundMessage[];
  /** false: a chat without threads, cut to THREAD_AROUND on each side; message_find with its conversation reads the rest. */
  thread_whole: boolean;
}
