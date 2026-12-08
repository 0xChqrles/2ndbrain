// The frozen pack (ARCHITECTURE §5.3, §5.5; plan step 4b P1–P5; D-338): the part of an agent session's context that
// is built once, by code, and passed byte for byte on every turn of the thread, so the engine's prompt cache stays
// valid. No model call. The live tail (the mode card, the owner's directives) is not in it: it heads every user turn
// (harness/prompt.ts liveTail).
//
// The main agent's pack, most stable first:
//   1. SOUL.md, USER.md, MEMORY.md, whole;
//   2. every project's `## Now` (projects/<slug>/PROJECT.md);
//   3. the standing state: open commitments both ways, and the inbound items a halt stopped (the heartbeat's);
//   4. the root notes past the curator's watermark, plus today's and yesterday's (owner-local), oldest first;
//   5. the turns of the main agent's other threads whose note is not in the repository yet: those still open (on
//      another surface), those closed today or yesterday, and the last one closed (P4);
//   6. the file tree, each file with its first line.
// An inbound session's pack (P5) is the main agent's plus the sender's `people/` file; the item and its conversation
// are in the session's seed (orch/inbound.ts).
//
// knowledge/ is read at HEAD from git objects (`git cat-file --batch`, orch/knowledge.ts), never from the working tree:
// a file a running session is half-way through writing never enters a pack. The curator's watermarks are
// `.sbrain/watermarks.json` at HEAD: `{ "root": { "commit": "<sha>" }, "projects/<slug>": { … } }`, the commit whose
// notes the curator has merged (written by the curator, commit 17); a note added after it is "past the watermark".
// Without one, every root note is.
//
// The pack is a host-local cache on the thread (threads.pack, pack_hash, pack_commit, pack_items; migration 0038):
// threadPack builds it at the thread's first turn and returns the stored one after, so a re-run after a crash, a
// `/mode` switch or a later turn gets the same bytes. An inbound session has no thread: its pack is built at activation
// and its ids go into the run's context_manifest.

import type { Db, Sql } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import { stoppedInbound } from './heartbeat.js';
import { git, indexable, readBlobs, splitSections } from './knowledge.js';

export interface PackDeps {
  sql: Db;
  /** The knowledge repository; null or absent: the pack holds only what the database knows. */
  knowledgeDir?: string | null | undefined;
  /** The injected clock (today's and yesterday's notes, the threads closed since yesterday). */
  now: Date;
  /** The owner's time zone (owner-local dates, D-238). */
  timeZone: string;
}

export interface Pack {
  text: string;
  /** sha256 of `text`, hex. */
  hash: string;
  /** The knowledge/ commit it was read at, or null. */
  commit: string | null;
  /** What it holds, in order: file paths, `path#section`, message ids, `commitment:<id>`, `event:<id>`. */
  items: string[];
}

/** YYYY-MM-DD in `timeZone`. */
export function localDate(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** "Tue 2026-12-01 10:02 Europe/Paris". */
function localTime(at: Date, timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]));
  return `${p['weekday']} ${p['year']}-${p['month']}-${p['day']} ${p['hour']}:${p['minute']} ${timeZone}`;
}

interface Tree {
  commit: string | null;
  /** Every file at HEAD that is memory (no dot directory), sorted. */
  paths: string[];
  files: Map<string, string>;
  /** Root notes added after the root watermark (all of them without one). */
  pastWatermark: Set<string>;
}

const NOTE_RE = /^notes\/(\d{4}-\d{2}-\d{2})\/[^/]+\.md$/;
const PROJECT_INDEX_RE = /^projects\/([a-z0-9][a-z0-9_-]{0,31})\/PROJECT\.md$/;
const ENTITY_LINE_RE = /^sbrain-entity:\s*([0-9a-f-]{36})\s*$/i;
const SHA_RE = /^[0-9a-f]{40,64}$/;

const list = (b: Buffer | null): string[] => (b === null ? [] : b.toString('utf8').split('\0').filter((p) => p !== ''));

/** knowledge/ at HEAD: every file's text, and the root notes past the curator's watermark. */
async function readTree(dir: string | null | undefined): Promise<Tree> {
  const empty: Tree = { commit: null, paths: [], files: new Map(), pastWatermark: new Set() };
  if (!dir) return empty;
  const head = (await git(dir, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']))?.toString('utf8').trim() ?? '';
  if (!SHA_RE.test(head)) return empty;
  const all = list(await git(dir, ['ls-tree', '-r', '-z', '--name-only', head]));
  const paths = all.filter(indexable).sort();
  const files = await readBlobs(dir, head, [...paths, '.sbrain/watermarks.json']);
  const wm = watermark(files.get('.sbrain/watermarks.json'), 'root');
  files.delete('.sbrain/watermarks.json');
  const notes = paths.filter((p) => NOTE_RE.test(p));
  let merged = new Set<string>();
  if (wm !== null) {
    const at = await git(dir, ['ls-tree', '-r', '-z', '--name-only', wm, '--', 'notes/']);
    merged = new Set(list(at)); // a watermark git no longer knows: every note is past it
  }
  return { commit: head, paths, files, pastWatermark: new Set(notes.filter((p) => !merged.has(p))) };
}

/** The watermark commit of `key` in watermarks.json, or null (missing, malformed). */
function watermark(json: string | undefined, key: string): string | null {
  if (json === undefined) return null;
  try {
    const c = (JSON.parse(json) as Record<string, { commit?: unknown } | undefined>)[key]?.commit;
    return typeof c === 'string' && SHA_RE.test(c) ? c : null;
  } catch {
    return null;
  }
}

/** A file's first line, the `sbrain-entity:` binding of a person's file skipped. */
function firstLine(text: string): string {
  const lines = text.split(/\r?\n/);
  const at = ENTITY_LINE_RE.test(lines[0] ?? '') ? 1 : 0;
  return (lines[at] ?? '').trim();
}

const block = (tag: string, attrs: string, body: string): string => `<${tag}${attrs}>\n${body.replace(/\s+$/, '')}\n</${tag}>`;

/**
 * The main agent's pack (see the header), or an inbound session's with `inbound`. `threadId`: the thread it is built
 * for, left out of the other threads' turns.
 */
export async function buildPack(deps: PackDeps, i: { agentId: string; threadId?: string | null;
  inbound?: { authorId: string | null } }): Promise<Pack> {
  const { sql } = deps;
  const tree = await readTree(deps.knowledgeDir);
  const parts: string[] = [];
  const items: string[] = [];

  // 1. Identity, the owner card, the index.
  for (const path of ['SOUL.md', 'USER.md', 'MEMORY.md']) {
    const text = tree.files.get(path);
    if (text === undefined) continue;
    parts.push(block('file', ` path="${path}"`, text));
    items.push(path);
  }
  // 2. Every project's `## Now`.
  for (const path of tree.paths.filter((p) => PROJECT_INDEX_RE.test(p))) {
    const now = splitSections(tree.files.get(path) ?? '').find((s) => s.heading?.trim().toLowerCase() === 'now');
    if (!now || now.text.split('\n').slice(1).join('\n').trim() === '') continue;
    parts.push(block('project_now', ` path="${path}"`, now.text));
    items.push(`${path}#${now.section}`);
  }
  // 3. The standing state.
  const commitments = await sql<{ id: string; side: string; text: string; due_at: Date | null; status: string; counterparty: string | null }[]>`
    SELECT c.id::text, c.side, c.text, c.due_at, c.status, coalesce(p.name, c.counterparty_text) AS counterparty
    FROM commitments c LEFT JOIN entities p ON p.id = c.counterparty_id
    WHERE c.status IN ('open', 'overdue')
    ORDER BY c.due_at NULLS LAST, c.id`;
  const stopped = await stoppedInbound(sql);
  if (commitments.length > 0 || stopped.length > 0) {
    const lines: string[] = [];
    if (commitments.length > 0) {
      lines.push('Open commitments (side: who owes it):');
      for (const c of commitments) {
        const due = c.due_at === null ? 'no due date' : `due ${localTime(c.due_at, deps.timeZone)}`;
        lines.push(`- [commitment:${c.id}] ${c.side}${c.counterparty ? ` · ${c.counterparty}` : ''} · ${c.status} · ${due}: ${oneLine(c.text)}`);
        items.push(`commitment:${c.id}`);
      }
    }
    if (stopped.length > 0) {
      lines.push('Inbound items a halt stopped (only the owner hands them back):');
      for (const s of stopped) {
        lines.push(`- [event:${s.event}] ${s.author ?? 'someone'}${s.conversation ? ` (${s.conversation})` : ''}: ${oneLine(s.text ?? '')}`);
        items.push(`event:${s.event}`);
      }
    }
    parts.push(block('standing_state', '', lines.join('\n')));
  }
  // 4. Root notes past the watermark, plus today's and yesterday's, oldest first.
  const today = localDate(deps.now, deps.timeZone);
  const yesterday = localDate(new Date(deps.now.getTime() - 24 * 3_600_000), deps.timeZone);
  const notes = tree.paths.filter((p) => {
    const d = NOTE_RE.exec(p)?.[1];
    return d !== undefined && (d === today || d === yesterday || tree.pastWatermark.has(p));
  }).sort((a, b) => (NOTE_RE.exec(a)?.[1] ?? '').localeCompare(NOTE_RE.exec(b)?.[1] ?? '') || a.localeCompare(b));
  for (const path of notes) {
    parts.push(block('note', ` path="${path}"`, tree.files.get(path) ?? ''));
    items.push(path);
  }
  // 5. The other threads whose note is not committed: open ones, those closed since yesterday, the last one closed.
  const noted = new Set(tree.paths.flatMap((p) => /^notes\/[^/]+\/thread-([0-9a-f-]{36})\.md$/.exec(p)?.[1] ?? []));
  const since = new Date(deps.now.getTime() - 48 * 3_600_000);
  const threads = (await sql<{ id: string; surface: string; opened_at: Date; closed_at: Date | null; last: boolean }[]>`
    WITH t AS (
      SELECT id, surface, opened_at, closed_at FROM threads
      WHERE agent_id = ${i.agentId} AND id IS DISTINCT FROM ${i.threadId ?? null}::uuid
        AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id)),
    last AS (SELECT id FROM t WHERE closed_at IS NOT NULL ORDER BY closed_at DESC, id DESC LIMIT 1)
    SELECT t.*, t.id IN (SELECT id FROM last) AS last FROM t
    WHERE t.closed_at IS NULL OR t.closed_at >= ${since} OR t.id IN (SELECT id FROM last)
    ORDER BY t.opened_at, t.id`)
    .filter((t) => !noted.has(t.id) && (t.closed_at === null || t.last || localDate(t.closed_at, deps.timeZone) >= yesterday));
  for (const t of threads) {
    const turns = await sql<{ id: string; author: 'owner' | 'agent'; text: string }[]>`
      SELECT id::text, author, text FROM messages WHERE thread_id = ${t.id} ORDER BY seq`;
    const state = t.closed_at === null ? `open on ${t.surface}` : `closed ${localTime(t.closed_at, deps.timeZone)}`;
    parts.push(block('thread', ` id="${t.id}" surface="${t.surface}" opened="${localTime(t.opened_at, deps.timeZone)}" state="${state}"`,
      turns.map((m) => `${m.author === 'owner' ? 'OWNER' : 'YOU'}: ${m.text}`).join('\n\n')));
    items.push(...turns.map((m) => m.id));
  }
  // An inbound session: the sender's people/ file.
  if (i.inbound?.authorId) {
    const want = i.inbound.authorId.toLowerCase();
    const path = tree.paths.find((p) => p.startsWith('people/')
      && ENTITY_LINE_RE.exec((tree.files.get(p) ?? '').split('\n', 1)[0] ?? '')?.[1]?.toLowerCase() === want);
    if (path !== undefined) {
      parts.push(block('person', ` path="${path}" sender="true"`, tree.files.get(path) ?? ''));
      items.push(path);
    }
  }
  // 6. The file tree.
  if (tree.paths.length > 0) {
    parts.push(block('tree', '', tree.paths.map((p) => {
      const first = firstLine(tree.files.get(p) ?? '');
      return first === '' ? p : `${p}: ${first}`;
    }).join('\n')));
  }

  const head = [
    `<memory_pack built="${localTime(deps.now, deps.timeZone)}"${tree.commit ? ` knowledge="${tree.commit}"` : ''}>`,
    'What you knew when this conversation began: knowledge/ as committed, the standing state and recent conversations.',
    'Anything newer is in memory_search and in the files themselves.',
  ].join('\n');
  const text = [head, ...parts, '</memory_pack>'].join('\n\n');
  return { text, hash: sha256(text).toString('hex'), commit: tree.commit, items };
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * The thread's frozen pack: the stored one, or one built now and stored (first writer wins, so two attempts of a
 * first turn agree on the bytes). Only for an agent without a repository (the main agent); a Lead's is commit 11's.
 */
export async function threadPack(deps: PackDeps & { sql: Sql }, threadId: string): Promise<Pack> {
  const { sql } = deps;
  const read = async (): Promise<{ agent: string; pack: Pack | null }> => {
    const [t] = await sql<{ agent_id: string; pack: string | null; pack_hash: string | null; pack_commit: string | null;
      pack_items: string[] | null }[]>`
      SELECT agent_id, pack, pack_hash, pack_commit, pack_items FROM threads WHERE id = ${threadId}`;
    if (!t) throw new Error('thread not found');
    return { agent: t.agent_id, pack: t.pack === null || t.pack_hash === null ? null
      : { text: t.pack, hash: t.pack_hash, commit: t.pack_commit, items: t.pack_items ?? [] } };
  };
  const stored = await read();
  if (stored.pack !== null) return stored.pack;
  const p = await buildPack(deps, { agentId: stored.agent, threadId });
  await sql`UPDATE threads SET pack = ${p.text}, pack_hash = ${p.hash}, pack_commit = ${p.commit}, pack_items = ${p.items}::text[]
            WHERE id = ${threadId} AND pack IS NULL`;
  const now = (await read()).pack;
  if (now === null) throw new Error('thread pack not stored');
  return now;
}
