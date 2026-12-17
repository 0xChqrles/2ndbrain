// The frozen pack (ARCHITECTURE §5.3, §5.5; plan step 4b P1–P7; D-338, D-339, D-340): the part of an agent session's
// context that is built once, by code, and passed byte for byte on every turn of the thread, so the engine's prompt
// cache stays valid. No model call. The live tail (the mode card, the owner's directives) is not in it: it heads every
// user turn (harness/prompt.ts liveTail).
//
// The main agent's pack, most stable first:
//   1. SOUL.md, the Essentials of USER.md (legacy: whole), MEMORY.md;
//   2. every project's `## Now` (projects/<slug>/PROJECT.md);
//   3. the standing state: open commitments both ways, and the inbound items a halt stopped (the heartbeat's);
//   4. the root notes (threads', inbound sessions', missions'; D-343, D-344) past the curator's watermark, plus today's
//      and yesterday's (owner-local), oldest first;
//   5. the turns of the main agent's other threads whose note is not in the repository yet: those still open (on
//      another surface), those closed today or yesterday, and the last one closed (P4);
//   6. the file tree, each file with its first line.
// An inbound session's pack (P5) is the main agent's plus the sender's `people/` file; the item and its conversation
// are in the session's seed (orch/inbound.ts).
//
// A Project Lead's pack (D-339): SOUL.md, the owner card, projects/<slug>/PROJECT.md; the project's open commitments; its
// notes past the project's watermark plus today's and yesterday's; the Lead's other threads whose note is not committed
// (as 5.); the handoffs its thread consumed (P7, D-340): each note with the conversation it came from up to the call;
// the project's file tree.
//
// knowledge/ is read at HEAD from git objects (`git cat-file --batch`, orch/knowledge.ts), never from the working tree:
// a file a running session is half-way through writing never enters a pack. The curator's watermarks are
// `.sbrain/watermarks.json` at HEAD: `{ "root": { "commit": "<sha>" }, "projects/<slug>": { … } }`, the commit whose
// notes the curator has merged (written by code with the merge, orch/curator.ts, D-346); a note added after it is "past the watermark".
// Without one, every note is.
//
// The pack is a host-local cache on the thread (threads.pack, pack_hash, pack_commit, pack_items; migration 0038):
// threadPack builds it at the thread's first turn and returns the stored one after, so a re-run after a crash, a
// `/mode` switch or a later turn gets the same bytes. An inbound session has no thread: its pack is built at activation
// and its ids go into the run's context_manifest.

import type { Db, Sql } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import { projectOfLead } from '../core/agents.js';
import { activeJournal, experienceBlock, experiences, JOURNAL, localDate, shiftDay } from './day.js';
import { profileIds } from '../harness/knowledge.js';
import { directory } from './synthesis.js';
import { stoppedInbound } from './heartbeat.js';
import { compactEvidence, git, indexable, readBlobs, recipientContext, splitSections } from './knowledge.js';

export { localDate } from './day.js';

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

/** "Tue 2026-12-01 10:02 Europe/Paris". */
export function localTime(at: Date, timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]));
  return `${p['weekday']} ${p['year']}-${p['month']}-${p['day']} ${p['hour']}:${p['minute']} ${timeZone}`;
}

export interface Tree {
  commit: string | null;
  /** Every file at HEAD that is memory (no dot directory), sorted. */
  paths: string[];
  files: Map<string, string>;
  /** The scope's notes added after its watermark (all of them without one). */
  pastWatermark: Set<string>;
  /** `.sbrain/watermarks.json` at HEAD, for another scope's (notesPastWatermark). */
  watermarks?: string | undefined;
}

/** A note of the scope (`''`: the root; `projects/<slug>/`: a project), its date in group 1. */
export const noteRe = (scope: string): RegExp => new RegExp(`^${scope}notes/(\\d{4}-\\d{2}-\\d{2})/[^/]+\\.md$`); // scope: no metacharacters
const THREAD_NOTE_RE = /(?:^|\/)notes\/[^/]+\/thread-([0-9a-f-]{36})\.md$/;
const PROJECT_INDEX_RE = /^projects\/([a-z0-9][a-z0-9_-]{0,31})\/PROJECT\.md$/;
const SHA_RE = /^[0-9a-f]{40,64}$/;

const list = (b: Buffer | null): string[] => (b === null ? [] : b.toString('utf8').split('\0').filter((p) => p !== ''));

/**
 * knowledge/ at HEAD: every file's text, and the scope's notes past the curator's watermark (`''`: the root, watermark
 * `root`; `projects/<slug>/`: the project's, watermark `projects/<slug>`).
 */
export async function readTree(dir: string | null | undefined, scope = ''): Promise<Tree> {
  const empty: Tree = { commit: null, paths: [], files: new Map(), pastWatermark: new Set() };
  if (!dir) return empty;
  const head = (await git(dir, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']))?.toString('utf8').trim() ?? '';
  if (!SHA_RE.test(head)) return empty;
  const all = list(await git(dir, ['ls-tree', '-r', '-z', '--name-only', head]));
  const paths = all.filter(indexable).sort();
  const files = await readBlobs(dir, head, [...paths, '.sbrain/watermarks.json']);
  const watermarks = files.get('.sbrain/watermarks.json');
  files.delete('.sbrain/watermarks.json');
  const tree: Tree = { commit: head, paths, files, pastWatermark: new Set(), watermarks };
  tree.pastWatermark = await notesPastWatermark(dir, tree, scope);
  return tree;
}

/** The notes of `scope` in `tree` added after that scope's watermark (all of them without one). */
export async function notesPastWatermark(dir: string, tree: Tree, scope: string): Promise<Set<string>> {
  const wm = watermark(tree.watermarks, scope === '' ? 'root' : scope.replace(/\/$/, ''));
  const re = noteRe(scope);
  const notes = tree.paths.filter((p) => re.test(p));
  let merged = new Set<string>();
  if (wm !== null) {
    const at = await git(dir, ['ls-tree', '-r', '-z', '--name-only', wm, '--', `${scope}notes/`]);
    merged = new Set(list(at)); // a watermark git no longer knows: every note is past it
  }
  return new Set(notes.filter((p) => !merged.has(p)));
}

/** The watermark commit of `key` in watermarks.json, or null (missing, malformed). */
export function watermark(json: string | undefined, key: string): string | null {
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
  const at = profileIds(text).length;
  return (lines[at] ?? '').trim();
}

export const block = (tag: string, attrs: string, body: string): string => `<${tag}${attrs}>\n${body.replace(/\s+$/, '')}\n</${tag}>`;


export interface Builder {
  parts: string[];
  items: string[];
}

/** Whole files, when they exist at HEAD. */
export function addFiles(b: Builder, tree: Tree, paths: readonly string[], tag = 'file'): void {
  for (const path of paths) {
    const text = tree.files.get(path);
    if (text === undefined) continue;
    const essentials = path === 'USER.md' ? splitSections(text).find((s) => s.heading === 'Essentials') : undefined;
    b.parts.push(block(tag, ` path="${path}"`, compactEvidence(essentials?.text ?? text)));
    b.items.push(essentials ? `${path}#${essentials.section}` : path);
  }
}

/**
 * Open commitments (all; with `projectId`, one project's, none for null) and, for the main agent, the inbound items a
 * halt stopped.
 */
export async function addStandingState(b: Builder, deps: PackDeps, projectId: string | null | undefined): Promise<void> {
  const { sql } = deps;
  const commitments = await sql<{ id: string; side: string; text: string; due_at: Date | null; status: string; counterparty: string | null }[]>`
    SELECT c.id::text, c.side, c.text, c.due_at, c.status, coalesce(p.name, c.counterparty_text) AS counterparty
    FROM commitments c LEFT JOIN entities p ON p.id = c.counterparty_id
    WHERE c.status IN ('open', 'overdue') AND (${projectId === undefined} OR c.project_id = ${projectId ?? null}::uuid)
    ORDER BY c.due_at NULLS LAST, c.id`;
  const stopped = projectId === undefined ? await stoppedInbound(sql) : [];
  if (commitments.length === 0 && stopped.length === 0) return;
  const lines: string[] = [];
  if (commitments.length > 0) {
    lines.push(projectId === undefined ? 'Open commitments (side: who owes it):' : "The project's open commitments (side: who owes it):");
    for (const c of commitments) {
      const due = c.due_at === null ? 'no due date' : `due ${localTime(c.due_at, deps.timeZone)}`;
      lines.push(`- [commitment:${c.id}] ${c.side}${c.counterparty ? ` · ${c.counterparty}` : ''} · ${c.status} · ${due}: ${oneLine(c.text)}`);
      b.items.push(`commitment:${c.id}`);
    }
  }
  if (stopped.length > 0) {
    lines.push('Inbound items a halt stopped (only the owner hands them back):');
    for (const s of stopped) {
      lines.push(`- [event:${s.event}] ${s.author ?? 'someone'}${s.conversation ? ` (${s.conversation})` : ''}: ${oneLine(s.text ?? '')}`);
      b.items.push(`event:${s.event}`);
    }
  }
  b.parts.push(block('standing_state', '', lines.join('\n')));
}

/**
 * The scope's notes past the watermark, plus today's and yesterday's (owner-local), oldest first. `past`: the scope's
 * notes past its watermark when `tree` was read for another scope; `keep`: only the notes it accepts.
 */
export function addNotes(b: Builder, deps: PackDeps, tree: Tree, scope: string,
  o: { past?: ReadonlySet<string>; keep?: (path: string, text: string) => boolean } = {}): void {
  const re = noteRe(scope);
  const today = localDate(deps.now, deps.timeZone);
  const yesterday = shiftDay(localDate(deps.now, deps.timeZone), -1);
  const notes = tree.paths.filter((p) => {
    const d = re.exec(p)?.[1];
    return d !== undefined && (d === today || d === yesterday || (o.past ?? tree.pastWatermark).has(p))
      && (o.keep === undefined || o.keep(p, tree.files.get(p) ?? ''));
  }).sort((x, y) => (re.exec(x)?.[1] ?? '').localeCompare(re.exec(y)?.[1] ?? '') || x.localeCompare(y));
  addFiles(b, tree, notes, 'note');
}

/** The turns of a thread, oldest first (up to `uptoSeq`). */
async function turnsOf(sql: Db, threadId: string, uptoSeq: number | null = null): Promise<{ id: string; author: 'owner' | 'agent'; text: string }[]> {
  return sql<{ id: string; author: 'owner' | 'agent'; text: string }[]>`
    SELECT id::text, author, text FROM messages WHERE thread_id = ${threadId} AND (${uptoSeq}::int IS NULL OR seq <= ${uptoSeq}::int)
    ORDER BY seq`;
}

const turnsText = (turns: readonly { author: 'owner' | 'agent'; text: string }[], you = 'YOU'): string =>
  turns.map((m) => `${m.author === 'owner' ? 'OWNER' : you}: ${m.text}`).join('\n\n');

/** The agent's other threads whose note is not committed: open ones, those closed since yesterday, the last one closed (P4). */
export async function addOtherThreads(b: Builder, deps: PackDeps, tree: Tree, agentId: string, threadId: string | null | undefined): Promise<void> {
  const { sql } = deps;
  const yesterday = shiftDay(localDate(deps.now, deps.timeZone), -1);
  const noted = new Set(tree.paths.flatMap((p) => THREAD_NOTE_RE.exec(p)?.[1] ?? []));
  const since = new Date(deps.now.getTime() - 48 * 3_600_000);
  const threads = (await sql<{ id: string; surface: string; opened_at: Date; closed_at: Date | null; last: boolean }[]>`
    WITH t AS (
      SELECT id, surface, opened_at, closed_at FROM threads
      WHERE agent_id = ${agentId} AND id IS DISTINCT FROM ${threadId ?? null}::uuid
        AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id)),
    last AS (SELECT id FROM t WHERE closed_at IS NOT NULL ORDER BY closed_at DESC, id DESC LIMIT 1)
    SELECT t.*, t.id IN (SELECT id FROM last) AS last FROM t
    WHERE t.closed_at IS NULL OR t.closed_at >= ${since} OR t.id IN (SELECT id FROM last)
    ORDER BY t.opened_at, t.id`)
    .filter((t) => !noted.has(t.id) && (t.closed_at === null || t.last || localDate(t.closed_at, deps.timeZone) >= yesterday));
  for (const t of threads) {
    const turns = await turnsOf(sql, t.id);
    const state = t.closed_at === null ? `open on ${t.surface}` : `closed ${localTime(t.closed_at, deps.timeZone)}`;
    b.parts.push(block('thread', ` id="${t.id}" surface="${t.surface}" opened="${localTime(t.opened_at, deps.timeZone)}" state="${state}"`,
      turnsText(turns)));
    b.items.push(...turns.map((m) => m.id));
  }
}

/** The file tree (under `prefix`), each file with its first line. */
export function addTree(b: Builder, tree: Tree, prefix = ''): void {
  const paths = tree.paths.filter((p) => p.startsWith(prefix) && !JOURNAL.test(p) && !p.startsWith('archive/'));
  if (paths.length === 0) return;
  b.parts.push(block('tree', '', paths.map((p) => {
    const first = firstLine(tree.files.get(p) ?? '');
    return first === '' ? p : `${p}: ${first}`;
  }).join('\n')));
}

function finish(b: Builder, deps: PackDeps, tree: Tree, intro: readonly string[]): Pack {
  const head = [
    `<memory_pack built="${localTime(deps.now, deps.timeZone)}"${tree.commit ? ` knowledge="${tree.commit}"` : ''}>`,
    ...intro,
  ].join('\n');
  const text = [head, ...b.parts, '</memory_pack>'].join('\n\n');
  return { text, hash: sha256(text).toString('hex'), commit: tree.commit, items: b.items };
}

const MAIN_INTRO = [
  'What you knew when this conversation began: knowledge/ as committed, the standing state and recent conversations.',
  'Anything newer is in memory_search and in the files themselves.',
];

/**
 * The main agent's pack (see the header), or an inbound session's with `inbound`. `threadId`: the thread it is built
 * for, left out of the other threads' turns.
 */
export async function buildPack(deps: PackDeps, i: { agentId: string; threadId?: string | null;
  inbound?: { authorId: string | null; threadKey?: string | null } }): Promise<Pack> {
  const tree = await readTree(deps.knowledgeDir);
  const b: Builder = { parts: [], items: [] };
  // 1. Identity, the owner card, the index.
  addFiles(b, tree, ['SOUL.md', 'USER.md', 'MEMORY.md']);
  // 2. Every project's `## Now`.
  for (const path of tree.paths.filter((p) => PROJECT_INDEX_RE.test(p))) {
    const now = splitSections(tree.files.get(path) ?? '').find((s) => s.heading?.trim().toLowerCase() === 'now');
    if (!now || now.text.split('\n').slice(1).join('\n').trim() === '') continue;
    b.parts.push(block('project_now', ` path="${path}"`, now.text));
    b.items.push(`${path}#${now.section}`);
  }
  // 3. The standing state. 4. Root notes. 5. The other threads whose note is not committed.
  await addStandingState(b, deps, undefined);
  addNotes(b, deps, tree, '');
  await addOtherThreads(b, deps, tree, i.agentId, i.threadId);
  // An inbound session: the sender's people/ file.
  if (i.inbound?.authorId) {
    const id = i.inbound.authorId.toLowerCase();
    const ids = (await directory(deps.sql)).get(id)?.ids ?? [id];
    const path = tree.paths.find((p) => p.startsWith('people/')
      && profileIds(tree.files.get(p) ?? '').some((x) => ids.includes(x)));
    if (path !== undefined) {
      b.parts.push(block('person', ` path="${path}" sender="true"`, recipientContext(tree.files.get(path) ?? '')));
      b.items.push(path);
    }
  }
  // Owner threads receive a delta on each turn. Inbound activations are independent.
  if (i.inbound) {
    const day = localDate(deps.now, deps.timeZone);
    const rows = await experiences(deps.sql, day, deps.timeZone,
      { until: deps.now, compact: true, excludeThread: i.inbound.threadKey ?? null });
    const journal = activeJournal(tree.files, day);
    if (journal.length) b.parts.push(block('journal', '', journal.map((x) => `[${x.id}] ${x.text}`).join('\n')));
    if (rows.length) b.parts.push(experienceBlock(rows, deps.timeZone));
    b.items.push(...journal.map((x) => x.id), ...rows.map((r) => `observation:${r.id}`));
  }
  // 6. The file tree.
  addTree(b, tree);
  return finish(b, deps, tree, MAIN_INTRO);
}

/** A handoff the Lead's thread consumed (D-340). */
export interface PackHandoff {
  id: string;
  fromAgent: string;
  note: string;
  at: Date;
  fromThread: string | null;
  /** The seq of the conversation's message the handoff was made on (its turns up to it go in), or null. */
  uptoSeq: number | null;
}

/**
 * A Project Lead's pack (D-339; see the header). `slug`: the project's alias; `handoffs`: those its thread consumed,
 * oldest first.
 */
export async function buildLeadPack(deps: PackDeps, i: { agentId: string; slug: string; projectId: string | null;
  threadId?: string | null; handoffs?: readonly PackHandoff[] }): Promise<Pack> {
  const scope = `projects/${i.slug}/`;
  const tree = await readTree(deps.knowledgeDir, scope);
  const b: Builder = { parts: [], items: [] };
  addFiles(b, tree, ['SOUL.md', 'USER.md', `${scope}PROJECT.md`]);
  await addStandingState(b, deps, i.projectId);
  addNotes(b, deps, tree, scope);
  await addOtherThreads(b, deps, tree, i.agentId, i.threadId);
  for (const h of i.handoffs ?? []) {
    const turns = h.fromThread === null ? [] : await turnsOf(deps.sql, h.fromThread, h.uptoSeq);
    b.parts.push(block('handoff', ` id="${h.id}" from="${h.fromAgent}" at="${localTime(h.at, deps.timeZone)}"`,
      [`${h.fromAgent} handed this work to you. Its note:`, '', h.note,
        ...(turns.length > 0 ? ['', `The conversation it came from, up to the handoff (${h.fromAgent.toUpperCase()} is the agent):`, '',
          turnsText(turns, h.fromAgent.toUpperCase())] : [])].join('\n')));
    b.items.push(`handoff:${h.id}`, ...turns.map((m) => m.id));
  }
  addTree(b, tree, scope);
  const dir = deps.knowledgeDir ? `${deps.knowledgeDir.replace(/\/$/, '')}/${scope}` : `knowledge/${scope}`;
  return finish(b, deps, tree, [
    `What you knew when this conversation began: the project's memory in knowledge/ as committed (your memory is ${dir};`,
    'the repository\'s CLAUDE.md and AGENTS.md hold its code rules), its open commitments, recent conversations and any',
    'handoff. Anything newer is in memory_search and in the files themselves.',
  ]);
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * The thread's frozen pack: the stored one, or one built now and stored (first writer wins, so two attempts of a
 * first turn agree on the bytes). A Project Lead's thread consumes the Lead's pending handoffs first (D-340): claimed
 * for this thread in their own transaction, so a retry after a failed build finds them again and another thread does
 * not.
 */
export async function threadPack(deps: PackDeps & { sql: Sql }, threadId: string): Promise<Pack> {
  const { sql } = deps;
  const read = async (): Promise<{ agent: string; projectId: string | null; pack: Pack | null }> => {
    const [t] = await sql<{ agent_id: string; project_id: string | null; pack: string | null; pack_hash: string | null;
      pack_commit: string | null; pack_items: string[] | null }[]>`
      SELECT agent_id, project_id, pack, pack_hash, pack_commit, pack_items FROM threads WHERE id = ${threadId}`;
    if (!t) throw new Error('thread not found');
    return { agent: t.agent_id, projectId: t.project_id, pack: t.pack === null || t.pack_hash === null ? null
      : { text: t.pack, hash: t.pack_hash, commit: t.pack_commit, items: t.pack_items ?? [] } };
  };
  const stored = await read();
  if (stored.pack !== null) return stored.pack;
  const slug = projectOfLead(stored.agent);
  let p: Pack;
  if (slug === null) {
    p = await buildPack(deps, { agentId: stored.agent, threadId });
  } else {
    const handoffs = await sql<{ id: string; from_agent: string; note: string; created_at: Date; from_thread: string | null;
      upto_seq: number | null }[]>`
      UPDATE handoffs h SET consumed_by = ${threadId}, consumed_at = coalesce(h.consumed_at, now())
      WHERE h.to_agent = ${stored.agent} AND (h.consumed_by IS NULL OR h.consumed_by = ${threadId})
      RETURNING h.id::text, h.from_agent, h.note, h.created_at, h.from_thread::text,
        (SELECT m.seq FROM messages m WHERE m.id = h.upto_message) AS upto_seq`;
    handoffs.sort((x, y) => x.created_at.getTime() - y.created_at.getTime() || x.id.localeCompare(y.id));
    p = await buildLeadPack(deps, { agentId: stored.agent, slug, projectId: stored.projectId, threadId,
      handoffs: handoffs.map((h) => ({ id: h.id, fromAgent: h.from_agent, note: h.note, at: h.created_at, fromThread: h.from_thread,
        uptoSeq: h.upto_seq })) });
  }
  await sql`UPDATE threads SET pack = ${p.text}, pack_hash = ${p.hash}, pack_commit = ${p.commit}, pack_items = ${p.items}::text[]
            WHERE id = ${threadId} AND pack IS NULL`;
  const now = (await read()).pack;
  if (now === null) throw new Error('thread pack not stored');
  return now;
}
