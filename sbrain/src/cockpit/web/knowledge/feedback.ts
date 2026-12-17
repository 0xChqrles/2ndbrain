// Knowledge section (issue #103), part D: the owner flags and corrects what the system remembers.
//
//   GET  /knowledge/feedback            pending flags (waiting for the curator) apart from processed ones; identity
//                                       statements in a section of their own
//   GET  /knowledge/feedback/new        the flag form (`kind=missing|incorrect|stale`, or the identity form `kind=identity`)
//   POST /knowledge/feedback            stores the flag and routes it
//   GET  /knowledge/feedback/item?id=   one flag or correction, its routing and its outcome
//   GET  /knowledge/correct             the correction form: a section (`path`, `section`, `rev`) or a claim (`claim`)
//   POST /knowledge/correct             applies it
//
// Flags go through the existing workflow, never a second store: a row in knowledge_feedback (migration 0049) and one
// dated line under "## To check" of MEMORY.md, or of `projects/<slug>/PROJECT.md` for a project's file
// (orch/knowledge.ts withToCheck), committed with the owner's identity, so the curator reads it as the owner's word
// (orch/curator.ts ownerEdits, D-346, D-357). The line ends with ` · feedback <id>`; the flag is processed once that line
// is gone from the index's To check section at a HEAD that contains the commit that added it: derived from the
// repository, deterministically, when the feedback pages are viewed. An identity flag is the owner's cited statement
// (D-391); it edits no binding.
// A section correction replaces the section's text (splitSections positions) in the working tree and commits that one
// file as the owner's edit, then reindexes. It is refused, with nothing written, when the file at HEAD (or in the working
// tree) is not the one the owner was reading: the owner sees both versions and corrects the newer one. A claim
// correction is gate/claims.ts correctClaim (channel `web`): a confirmed owner claim supersedes it in its lineage.
// No model call anywhere. Only this module's POST handlers write (and the GET pages' settling of processed flags).

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sql } from '../../../core/db.js';
import type { JsonObject } from '../../../core/hash.js';
import { correctClaim } from '../../../gate/claims.js';
import { revParse } from '../../../orch/curator.js';
import { commitPaths, gitRun, indexable, readBlobs, reindex, splitSections, withToCheck } from '../../../orch/knowledge.js';
import { esc, form, plain } from '../html.js';
import { KNOWLEDGE_NOTICES, KnowledgeHttpError, type KnowledgeDeps, type KnowledgeHandler, type KnowledgeRequest,
  type KnowledgeResponse } from './context.js';
import { docLabel, docTitle, isUuid } from './doc.js';
import { a, badge, emptyState, href, knowledgeBody, stamp, stateOf, type State } from './layout.js';

/** This module's stylesheet, appended to the cockpit's (no inline style: CSP). */
export const CSS = `
/* feedback and corrections */
.k-fb-form { max-width: 52rem; margin-bottom: 1.4rem; } .k-fb-form .buttons { margin-top: 1.1rem; }
.k-fb-form label { display: block; margin: 1.1rem 0 .4rem; font: 500 .72rem/1.3 var(--mono); letter-spacing: .08em; text-transform: uppercase; color: var(--fg-3); }
.k-fb-form textarea { font-size: 1rem; }
.k-fb-form textarea.k-fb-text { min-height: 15rem; font: 400 .86rem/1.6 var(--mono); }
.k-fb-form input[type=text] { width: 100%; }
.k-fb-form fieldset { border: 0; padding: 0; margin: .8rem 0; display: flex; flex-wrap: wrap; gap: .4rem; }
.k-fb-form fieldset legend { padding: 0; margin-bottom: .4rem; font: 500 .72rem/1.3 var(--mono); letter-spacing: .08em; text-transform: uppercase; color: var(--fg-3); }
.k-fb-form fieldset label { display: inline-flex; align-items: center; margin: 0; padding: .45rem .7rem; border: 1px solid var(--line-2); border-radius: 2px;
  background: var(--bg-1); font: 500 .86rem/1 var(--sans); letter-spacing: 0; text-transform: none; color: var(--fg-2); cursor: pointer; }
.k-fb-form fieldset label:has(input:checked) { border-color: var(--accent); background: var(--accent-soft); color: var(--fg); }
.k-fb-section { font-size: .86rem; }
.k-fb-versions { display: grid; gap: 1rem; } @media (min-width: 64rem) { .k-fb-versions { grid-template-columns: 1fr 1fr; } }
.k-fb-list { list-style: none; padding: 0; margin: 0; } .k-fb-list li { margin: 0 0 .85rem; }
`;

/** This module's script, appended to the cockpit's single script (no inline script: CSP). */
export const JS = '';

export const FEEDBACK_KINDS = ['missing', 'incorrect', 'stale', 'identity'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

const KIND_LABEL: Readonly<Record<FeedbackKind, string>> = {
  missing: 'missing from recall', incorrect: 'incorrect', stale: 'out of date', identity: 'identity statement',
};

/**
 * The owner's identity on the commits this module makes: any author email but `sbrain@localhost` is the owner's
 * (orch/curator.ts ownerEdits), so the curator keeps these edits.
 */
export const WEB_OWNER_IDENTITY = ['-c', 'user.name=Owner (web cockpit)', '-c', 'user.email=owner@cockpit.invalid',
  '-c', 'commit.gpgsign=false'] as const;

const TO_CHECK = /^to check$/i;
const PROJECT_RE = /^projects\/([a-z0-9][a-z0-9_-]{0,31})\//;
const SHA_RE = /^[0-9a-f]{7,64}$/i;

// ─────────────────────────────── the rules (pure) ───────────────────────────────

/** A target as written: `path#section`, a path, an id, or anything else (kept as typed). */
export type Target = { kind: 'section'; path: string; section: number } | { kind: 'path'; path: string }
  | { kind: 'id'; id: string } | { kind: 'other'; text: string };

export function parseTarget(raw: string): Target {
  const t = raw.trim();
  if (isUuid(t)) return { kind: 'id', id: t.toLowerCase() };
  const m = /^(.+\.md)#(\d{1,6})$/.exec(t);
  if (m?.[1] && indexable(m[1])) return { kind: 'section', path: m[1], section: Number(m[2]) };
  if (/\.md$/.test(t) && indexable(t) && !t.split('/').includes('..')) return { kind: 'path', path: t };
  return { kind: 'other', text: t };
}

/** The index whose "## To check" gets a flag: the project's PROJECT.md for a path under `projects/<slug>/` (when it exists). */
export function toCheckIndex(target: Target, exists: (path: string) => boolean): string {
  const path = target.kind === 'section' || target.kind === 'path' ? target.path : null;
  const slug = path ? PROJECT_RE.exec(path)?.[1] : undefined;
  const project = slug ? `projects/${slug}/PROJECT.md` : null;
  return project && exists(project) ? project : 'MEMORY.md';
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** The To check line of a flag: dated, the owner's words as typed (on one line), ending with ` · feedback <id>`. */
export function feedbackLine(f: { id: string; kind: FeedbackKind; target: string; revision: string | null; query: string | null;
  note: string | null; date: string }): string {
  const at = f.revision ? ` (as of ${f.revision.slice(0, 12)})` : '';
  const note = f.note && oneLine(f.note) !== '' ? `: ${oneLine(f.note)}` : '';
  const what = f.kind === 'missing'
    ? `the owner says recall missed ${oneLine(f.target)}${f.query ? ` when asked "${oneLine(f.query)}"` : ''}${at}`
    : f.kind === 'identity'
      ? `the owner's statement on the identity of ${oneLine(f.target)} (D-391; no binding changes without it as evidence)`
      : `the owner says ${oneLine(f.target)}${at} is ${f.kind === 'stale' ? 'out of date' : 'incorrect'}`;
  return `- ${f.date}: ${what}${note} · feedback ${f.id}`;
}

/** The lines of a text's "## To check" section (heading excluded); empty when it has none. */
export function toCheckItems(text: string): string[] {
  const s = splitSections(text).find((x) => TO_CHECK.test(x.heading?.trim() ?? ''));
  return s ? s.text.split('\n').slice(1) : [];
}

/**
 * `text` with section `n` (splitSections numbering) replaced by `replacement`; the blank lines that separated it from
 * the next section are kept. Null when the file has no such section. CRLF in the replacement (a browser's textarea)
 * becomes LF.
 */
export function replaceSection(text: string, n: number, replacement: string): string | null {
  const lines = text.split('\n');
  let fenced = false;
  let cur = 0;
  let start = n === 0 ? 0 : -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || !/^##[ \t]+(.+?)[ \t#]*$/.test(line.replace(/\r$/, ''))) continue;
    cur++;
    if (cur === n) start = i;
    else if (cur === n + 1) { end = i; break; }
  }
  if (start < 0 || (n === 0 && end === 0)) return null;
  const segment = lines.slice(start, end).join('\n');
  const kept = segment.replace(/\s+$/, '');
  // The same section splitSections sees: anything else means the two disagree, and nothing is written.
  const ours = splitSections(text).find((s) => s.section === n);
  if (!ours || ours.text.replace(/\r/g, '') !== kept.replace(/\r/g, '')) return null;
  const tail = segment.slice(kept.length);
  const body = replacement.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  return [...lines.slice(0, start), body + tail, ...lines.slice(end)].join('\n');
}

function localDate(at: Date, timeZone: string): string {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const g = (t: string): string => p.find((x) => x.type === t)?.value ?? '';
  return `${g('year')}-${g('month')}-${g('day')}`;
}

const hasRepo = (dir: string | null): dir is string => dir !== null && existsSync(join(dir, '.git'));

// ─────────────────────────────── the writes ───────────────────────────────

export interface FlagInput {
  kind: FeedbackKind;
  target: string;
  revision?: string | null;
  query?: string | null;
  note?: string | null;
  /** The owner's zone, for the To check line's date. */
  timeZone: string;
}

export type FlagResult = { ok: true; id: string; index: string; commit: string } | { ok: false; code: 'k_no_repo' | 'k_flag_empty' | 'k_bad' };

/**
 * Stores a flag and routes it: its To check line written in the working tree and committed as the owner's edit, then the
 * index brought to the new HEAD. A failure after the row was stored takes the row (and the line) back.
 */
export async function flag(deps: KnowledgeDeps, input: FlagInput): Promise<FlagResult> {
  const dir = deps.knowledgeDir;
  if (!hasRepo(dir)) return { ok: false, code: 'k_no_repo' };
  if (!FEEDBACK_KINDS.includes(input.kind)) return { ok: false, code: 'k_bad' };
  const target = oneLine(input.target);
  const note = input.note?.trim() ? input.note.trim() : null;
  const query = input.query?.trim() ? input.query.trim() : null;
  if (target === '') return { ok: false, code: 'k_bad' };
  if (note === null && (input.kind !== 'missing' || query === null)) return { ok: false, code: 'k_flag_empty' };
  const revision = input.revision?.trim() && SHA_RE.test(input.revision.trim()) ? input.revision.trim().toLowerCase() : null;
  const index = toCheckIndex(parseTarget(target), (p) => existsSync(join(dir, p)));
  const [row] = await deps.sql<{ id: string }[]>`
    INSERT INTO knowledge_feedback (kind, target, revision, query, note, created_at)
    VALUES (${input.kind}, ${target}, ${revision}, ${query}, ${note}, ${deps.now()}) RETURNING id::text`;
  if (!row) throw new Error('knowledge_feedback insert returned nothing');
  const abs = join(dir, index);
  const before = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
  const line = feedbackLine({ id: row.id, kind: input.kind, target, revision, query, note, date: localDate(deps.now(), input.timeZone) });
  const after = withToCheck(before ?? '', [line]);
  try {
    writeFileSync(abs, after);
    const commit = await commitPaths(dir, [index], `owner flag (${input.kind}) from the web cockpit: ${index}`,
      { identity: WEB_OWNER_IDENTITY });
    if (commit === null) throw new Error('the flag changed nothing to commit');
    // The result names where the line went, never its words (forget redacts the row's texts and the line, not the result).
    await deps.sql`UPDATE knowledge_feedback SET result = ${deps.sql.json({ index, commit })} WHERE id = ${row.id}`;
    await reindex(deps.sql, dir);
    return { ok: true, id: row.id, index, commit };
  } catch (err) {
    if (existsSync(abs) && readFileSync(abs, 'utf8') === after && (await uncommitted(dir, index))) {
      if (before === null) rmSync(abs, { force: true }); else writeFileSync(abs, before);
    }
    await deps.sql`DELETE FROM knowledge_feedback WHERE id = ${row.id}`;
    throw err;
  }
}

async function uncommitted(dir: string, path: string): Promise<boolean> {
  const r = await gitRun(dir, ['status', '--porcelain=v1', '--', path]);
  return r.code === 0 && r.out.toString('utf8').trim() !== '';
}

/**
 * The pending flags whose To check line is gone at HEAD, HEAD containing the commit that added it (the curator processed
 * it, or the owner removed it). Deterministic, from the repository; reads only, so a GET page can show the state.
 */
export async function processedFeedback(sql: Sql, dir: string | null): Promise<{ ids: string[]; head: string | null }> {
  if (!hasRepo(dir)) return { ids: [], head: null };
  const rows = await sql<{ id: string; index: string; commit: string }[]>`
    SELECT id::text, result->>'index' AS index, result->>'commit' AS commit FROM knowledge_feedback
    WHERE status = 'pending' AND result ? 'index' AND result ? 'commit'`;
  if (rows.length === 0) return { ids: [], head: null };
  const head = await revParse(dir, 'HEAD');
  if (head === null) return { ids: [], head: null };
  const blobs = await readBlobs(dir, head, [...new Set(rows.map((r) => r.index))]);
  const done: string[] = [];
  for (const r of rows) {
    if ((await gitRun(dir, ['merge-base', '--is-ancestor', r.commit, head])).code !== 0) continue;
    const items = toCheckItems(blobs.get(r.index) ?? '');
    if (!items.some((l) => l.includes(`feedback ${r.id}`))) done.push(r.id);
  }
  return { ids: done, head };
}

/**
 * Records `applied` for the flags processedFeedback finds (idempotent). Called by the section's POST handlers only:
 * a GET page shows the derived state and writes nothing.
 */
export async function settleFeedback(sql: Sql, dir: string | null, at: Date): Promise<string[]> {
  const { ids: done, head } = await processedFeedback(sql, dir);
  if (done.length > 0) {
    await sql`UPDATE knowledge_feedback SET status = 'applied', applied_at = ${at},
                result = result || ${sql.json({ processed_head: head })}
              WHERE id = ANY(${done}::uuid[]) AND status = 'pending'`;
  }
  return done;
}

export type SectionCorrection = { ok: true; id: string; commit: string; before: string }
  | { ok: false; code: 'k_conflict'; head: string; live: string | null; working: boolean }
  | { ok: false; code: 'k_no_repo' | 'k_empty' | 'k_unchanged' | 'k_bad' };

/**
 * Replaces section `section` of `path` with `text`, as the owner: refused (nothing written) unless the file at HEAD and
 * in the working tree is the one at `rev`, the revision the owner was reading. Commits that one file with the owner's
 * identity, reindexes, and records the correction (kind `incorrect`, `applied`).
 */
export async function correctSection(deps: KnowledgeDeps, input: { path: string; section: number; rev: string; text: string;
  note?: string | null; query?: string | null }): Promise<SectionCorrection> {
  const dir = deps.knowledgeDir;
  if (!hasRepo(dir)) return { ok: false, code: 'k_no_repo' };
  if (input.text.trim() === '') return { ok: false, code: 'k_empty' };
  const t = parseTarget(`${input.path}#${input.section}`);
  if (t.kind !== 'section') return { ok: false, code: 'k_bad' };
  const rev = SHA_RE.test(input.rev) ? await revParse(dir, input.rev) : null;
  const head = await revParse(dir, 'HEAD');
  if (rev === null || head === null) return { ok: false, code: 'k_bad' };
  const shown = (await readBlobs(dir, rev, [t.path])).get(t.path);
  if (shown === undefined) return { ok: false, code: 'k_bad' };
  const live = (await readBlobs(dir, head, [t.path])).get(t.path) ?? null;
  const abs = join(dir, t.path);
  const working = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
  if (live !== shown || working !== live) return { ok: false, code: 'k_conflict', head, live, working: working !== live };
  const next = replaceSection(shown, t.section, input.text);
  if (next === null) return { ok: false, code: 'k_bad' };
  if (next === shown) return { ok: false, code: 'k_unchanged' };
  writeFileSync(abs, next);
  let commit: string | null;
  try {
    commit = await commitPaths(dir, [t.path], `owner correction from the web cockpit: ${t.path}#${t.section}`,
      { identity: WEB_OWNER_IDENTITY });
  } catch (err) {
    if (readFileSync(abs, 'utf8') === next) writeFileSync(abs, shown);
    throw err;
  }
  if (commit === null) return { ok: false, code: 'k_bad' };
  await reindex(deps.sql, dir);
  const note = input.note?.trim() ? input.note.trim() : null;
  const query = input.query?.trim() ? input.query.trim() : null;
  const at = deps.now();
  const [row] = await deps.sql<{ id: string }[]>`
    INSERT INTO knowledge_feedback (kind, target, revision, query, note, status, result, created_at, applied_at)
    VALUES ('incorrect', ${`${t.path}#${t.section}`}, ${rev}, ${query}, ${note ?? 'corrected in place'}, 'applied',
            ${deps.sql.json({ correction: 'section', path: t.path, section: t.section, before: head, commit })}, ${at}, ${at})
    RETURNING id::text`;
  if (!row) throw new Error('knowledge_feedback insert returned nothing');
  return { ok: true, id: row.id, commit, before: head };
}

export type ClaimCorrection = { ok: true; id: string; claimId: string } | { ok: false; code: 'k_conflict'; current: string | null }
  | { ok: false; code: 'k_empty' | 'k_bad' };

/** The owner corrects a claim from the browser: correctClaim (channel `web`); a claim that is no longer current conflicts. */
export async function correctClaimWeb(deps: KnowledgeDeps, input: { claimId: string; text: string; note?: string | null;
  query?: string | null }): Promise<ClaimCorrection> {
  if (!isUuid(input.claimId)) return { ok: false, code: 'k_bad' };
  if (input.text.trim() === '') return { ok: false, code: 'k_empty' };
  const [c] = await deps.sql<{ current: boolean; head: string | null }[]>`
    SELECT upper_inf(c.recorded) AS current,
           (SELECT h.id::text FROM claims h WHERE h.lineage_id = c.lineage_id AND upper_inf(h.recorded) LIMIT 1) AS head
    FROM claims c WHERE c.id = ${input.claimId}`;
  if (!c) return { ok: false, code: 'k_bad' };
  if (!c.current) return { ok: false, code: 'k_conflict', current: c.head };
  const r = await correctClaim(deps.sql, deps.gate, { claimId: input.claimId, text: input.text.replace(/\r\n?/g, '\n').trim(), channel: 'web' });
  if (!r.ok) return { ok: false, code: 'k_bad' };
  const at = deps.now();
  const [row] = await deps.sql<{ id: string }[]>`
    INSERT INTO knowledge_feedback (kind, target, query, note, status, result, created_at, applied_at)
    VALUES ('incorrect', ${input.claimId}, ${input.query?.trim() || null}, ${input.note?.trim() || 'corrected in place'}, 'applied',
            ${deps.sql.json({ correction: 'claim', claim: r.claimId, supersedes: input.claimId, action: r.actionId })}, ${at}, ${at})
    RETURNING id::text`;
  if (!row) throw new Error('knowledge_feedback insert returned nothing');
  return { ok: true, id: row.id, claimId: r.claimId };
}

// ─────────────────────────────── the pages ───────────────────────────────

interface FeedbackRow {
  id: string;
  kind: FeedbackKind;
  target: string;
  revision: string | null;
  query: string | null;
  note: string | null;
  status: 'pending' | 'applied' | 'dismissed';
  result: JsonObject;
  created_at: Date;
  applied_at: Date | null;
}

const PAGE = 50;

function noticeBlock(code: string): string {
  const n = KNOWLEDGE_NOTICES[code];
  return n ? `<p class="notice ${n.kind}">${esc(n.text)}</p>` : '';
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const short = (sha: string): string => sha.slice(0, 12);

/** A link to what a target names in the explorer, or the target as text. */
function targetLink(raw: string, revision: string | null, state: State): string {
  const t = parseTarget(raw);
  if (t.kind === 'section') return a(href('/knowledge/doc', { path: t.path, section: t.section, rev: revision }, state), esc(`${t.path}#${t.section}`));
  if (t.kind === 'path') return a(href('/knowledge/doc', { path: t.path, rev: revision }, state), esc(t.path));
  if (t.kind === 'id') return a(href('/knowledge/record', { id: t.id }, state), `<code>${esc(t.id)}</code>`);
  return esc(t.text);
}

function statusBadge(r: FeedbackRow): string {
  if (r.status === 'applied') return str(r.result['correction']) ? badge('corrected', 'ok') : badge('processed', 'ok');
  if (r.status === 'dismissed') return badge('dismissed', 'muted');
  return badge('waiting for the curator', 'warn');
}

function rowItem(r: FeedbackRow, tz: string, state: State): string {
  const note = r.note ? `<div>${plain(r.note)}</div>` : '';
  const q = r.query ? `<div class="meta">Question: ${esc(r.query)}</div>` : '';
  return `<li class="item">${badge(KIND_LABEL[r.kind] ?? r.kind, r.kind === 'identity' ? 'info' : 'muted')}${statusBadge(r)}
<span class="meta">${esc(stamp(r.created_at, tz))}</span>
<div>${a(href('/knowledge/feedback/item', { id: r.id }, state), 'Details', 'data-k-item')} · ${targetLink(r.target, r.revision, state)}</div>${q}${note}</li>`;
}

/** A pending row the repository shows as processed (processedFeedback), presented as applied without being written. */
function derived(r: FeedbackRow, processed: { ids: string[]; head: string | null }): FeedbackRow {
  return r.status === 'pending' && processed.ids.includes(r.id)
    ? { ...r, status: 'applied', result: { ...r.result, processed_head: processed.head } } : r;
}

async function listPage(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const processed = await processedFeedback(deps.sql, deps.knowledgeDir);
  const state = stateOf(req.url);
  const offset = Math.max(0, Number.parseInt(req.url.searchParams.get('offset') ?? '0', 10) || 0);
  const waiting = await deps.sql<FeedbackRow[]>`
    SELECT id::text, kind, target, revision, query, note, status, result, created_at, applied_at FROM knowledge_feedback
    WHERE status = 'pending' ORDER BY created_at, id`;
  const pending = waiting.filter((r) => !processed.ids.includes(r.id));
  const settledNow = waiting.filter((r) => processed.ids.includes(r.id)).map((r) => derived(r, processed));
  const done = await deps.sql<FeedbackRow[]>`
    SELECT id::text, kind, target, revision, query, note, status, result, created_at, applied_at FROM knowledge_feedback
    WHERE status <> 'pending' ORDER BY coalesce(applied_at, created_at) DESC, id DESC LIMIT ${PAGE + 1} OFFSET ${offset}`;
  const tz = req.timeZone;
  const list = (rows: FeedbackRow[]): string => `<ul class="k-fb-list">${rows.map((r) => rowItem(r, tz, state)).join('')}</ul>`;
  const flags = pending.filter((r) => r.kind !== 'identity');
  const identity = pending.filter((r) => r.kind === 'identity');
  const more = done.length > PAGE;
  const shown = [...(offset === 0 ? settledNow : []), ...done.slice(0, PAGE)];
  const pager = [offset > 0 ? a(href('/knowledge/feedback', { offset: Math.max(0, offset - PAGE) || null }, state), 'Newer') : '',
    more ? a(href('/knowledge/feedback', { offset: offset + PAGE }, state), 'Older') : ''].filter(Boolean).join(' · ');
  const repo = hasRepo(deps.knowledgeDir) ? '' : `<p class="meta">${esc(KNOWLEDGE_NOTICES['k_no_repo']?.text ?? '')}</p>`;
  const main = `<h1>Feedback</h1>${repo}
<p>${a(href('/knowledge/feedback/new', {}, state), 'Flag something')} · ${a(href('/knowledge/feedback/new', { kind: 'identity' }, state), 'State who someone is')}</p>
<h2>Waiting for the curator (${flags.length})</h2>
<p class="meta">Each flag is a line under "To check" in the index, committed as your edit. It counts as processed once the curator (or you) removed that line.</p>
${flags.length > 0 ? list(flags) : emptyState('Nothing waiting', 'Flag an entry from its page, or a recall result from the recall inspector.')}
<h2>Identity statements waiting (${identity.length})</h2>
<p class="meta">Your statement of who a profile is (D-391). It does not change any binding by itself: the curator reads it as your cited word.</p>
${identity.length > 0 ? list(identity) : emptyState('None waiting', 'Open a person and choose "State who this is" when two profiles are, or are not, the same person.')}
<h2>Processed and corrected</h2>
${shown.length > 0 ? list(shown) : emptyState('Nothing processed yet', 'Corrections appear here at once; flags once the curator processed them.')}
${pager ? `<p>${pager}</p>` : ''}`;
  return { kind: 'page', title: 'Feedback', body: knowledgeBody('feedback', state, main) };
}

async function itemPage(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const id = req.url.searchParams.get('id') ?? '';
  if (!isUuid(id)) throw new KnowledgeHttpError(404, 'not found');
  const [stored] = await deps.sql<FeedbackRow[]>`
    SELECT id::text, kind, target, revision, query, note, status, result, created_at, applied_at FROM knowledge_feedback WHERE id = ${id}`;
  if (!stored) throw new KnowledgeHttpError(404, 'not found');
  const r = derived(stored, await processedFeedback(deps.sql, deps.knowledgeDir));
  const state = stateOf(req.url);
  const tz = req.timeZone;
  const res = r.result;
  const rows: [string, string][] = [['Kind', esc(KIND_LABEL[r.kind] ?? r.kind)], ['Status', statusBadge(r)],
    ['About', targetLink(r.target, r.revision, state)], ['Recorded', esc(stamp(r.created_at, tz))]];
  if (r.revision) rows.push(['Revision read', `<code>${esc(short(r.revision))}</code>`]);
  if (r.query) rows.push(['Question', esc(r.query)]);
  if (r.note) rows.push(['Your words', plain(r.note)]);
  if (r.applied_at) rows.push([r.status === 'dismissed' ? 'Dismissed' : 'Processed', esc(stamp(r.applied_at, tz))]);
  const links: string[] = [];
  const correction = str(res['correction']);
  const commit = str(res['commit']);
  const index = str(res['index']);
  if (correction === 'section' && commit) {
    const path = str(res['path']) ?? '';
    rows.push(['Commit', `<code>${esc(short(commit))}</code> (your edit)`]);
    links.push(a(href('/knowledge/history', { path, a: str(res['before']), b: commit }, state), 'See the change'));
    links.push(a(href('/knowledge/doc', { path, section: typeof res['section'] === 'number' ? res['section'] : null, rev: null }, state), 'Open the entry'));
  } else if (correction === 'claim') {
    const claim = str(res['claim']);
    if (claim) {
      rows.push(['New claim', a(href('/knowledge/record', { id: claim }, state), `<code>${esc(claim)}</code>`)]);
      links.push(a(href('/knowledge/record', { id: claim }, state), 'Open the new claim'));
    }
  } else if (index && commit) {
    rows.push(['Routed to', `${a(href('/knowledge/doc', { path: index, rev: null }, state), esc(index))}, "To check" (commit <code>${esc(short(commit))}</code>, your edit)`]);
    const line = hasRepo(deps.knowledgeDir) ? toCheckItems((await readBlobs(deps.knowledgeDir, 'HEAD', [index])).get(index) ?? '')
      .find((l) => l.includes(`feedback ${r.id}`)) : undefined;
    if (line) rows.push(['Line at HEAD', `<code>${esc(line)}</code>`]);
    if (str(res['processed_head'])) rows.push(['Gone from To check at', `<code>${esc(short(str(res['processed_head']) ?? ''))}</code>`]);
    links.push(a(href('/knowledge/history', { path: index }, state), 'History of the index'));
  }
  const q = r.query ?? await recallQuestion(deps, r.target);
  if (q) links.push(a(href('/knowledge/recall', { q }, state), 'Repeat the recall check'));
  links.push(a(href('/knowledge/feedback', {}, state), 'All feedback'));
  const main = `<h1>Feedback · ${esc(KIND_LABEL[r.kind] ?? r.kind)}</h1>
<dl class="k-fb-dl">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>
<p>${links.join(' · ')}</p>`;
  return { kind: 'page', title: 'Feedback', body: knowledgeBody('feedback', state, main) };
}

/** The question to repeat after a correction: the entry's section heading or title (from the index), else the claim's text. */
async function recallQuestion(deps: KnowledgeDeps, raw: string): Promise<string | null> {
  const t = parseTarget(raw);
  if (t.kind === 'section' || t.kind === 'path') {
    const rows = await deps.sql<{ section: number; heading: string | null; text: string }[]>`
      SELECT section, heading, text FROM knowledge_files WHERE path = ${t.path} ORDER BY section`;
    const title = docTitle(rows.map((x) => x.text).join('\n\n'));
    const heading = t.kind === 'section' ? rows.find((x) => x.section === t.section)?.heading ?? null : null;
    const label = docLabel(t.path, title);
    return heading && heading !== label ? `${label} ${heading}` : label;
  }
  if (t.kind === 'id') {
    const [c] = await deps.sql<{ text: string }[]>`SELECT text FROM claims WHERE id = ${t.id}`;
    return c?.text ?? null;
  }
  return null;
}

/** The flag form (GET /knowledge/feedback/new, and again with what was typed when a POST is refused). */
function flagForm(req: KnowledgeRequest, v: { kind: string; target: string; rev: string; q: string; note: string }, notice = '')
  : KnowledgeResponse {
  const state = stateOf(req.url);
  const identity = v.kind === 'identity';
  const kinds = (['missing', 'incorrect', 'stale'] as const).map((k) =>
    `<label><input type="radio" name="kind" value="${k}"${v.kind === k || (v.kind === '' && k === 'incorrect') ? ' checked' : ''}> ${esc(KIND_LABEL[k])}</label>`).join('');
  const inner = identity
    ? `<input type="hidden" name="kind" value="identity">
<label for="k-fb-target">Profile or account</label><input id="k-fb-target" type="text" name="target" value="${esc(v.target)}" required
 placeholder="people/name.md, or an entity id">
<label for="k-fb-note">Your statement</label><textarea id="k-fb-note" name="note" required
 placeholder="e.g. people/a.md and people/b.md are the same person; or: they are two different people">${esc(v.note)}</textarea>`
    : `<fieldset><legend class="k-sr">What is wrong</legend>${kinds}</fieldset>
<label for="k-fb-target">About</label><input id="k-fb-target" type="text" name="target" value="${esc(v.target)}" required
 placeholder="path#section, a path, or a record or claim id">
<label for="k-fb-q">The question asked (for something missing from recall)</label><input id="k-fb-q" type="text" name="q" value="${esc(v.q)}">
<label for="k-fb-note">What is wrong, in your words</label><textarea id="k-fb-note" name="note">${esc(v.note)}</textarea>`;
  const rev = v.rev ? `<input type="hidden" name="rev" value="${esc(v.rev)}"><p class="meta">Revision you were reading: <code>${esc(short(v.rev))}</code></p>` : '';
  const main = `<h1>${identity ? 'State who someone is' : 'Flag something'}</h1>${notice}
<p class="meta">${identity
    ? 'A shared name, file name or conversation is never evidence of identity: your statement is. It is listed for the curator under "To check"; no binding changes by itself.'
    : 'Your flag is listed for the curator under "To check" in the index (committed as your edit). The curator processes it; you see it here until then.'}</p>
${form('/knowledge/feedback', req.csrf, `${inner}${rev}<div class="buttons"><button class="primary" type="submit">Save</button></div>`, 'k-fb-form')}
<p>${a(href('/knowledge/feedback', {}, state), 'All feedback')}</p>`;
  return { kind: 'page', status: notice ? 400 : 200, title: identity ? 'Identity statement' : 'Flag', body: knowledgeBody('feedback', state, main) };
}

async function flagPost(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const b = req.body ?? new URLSearchParams();
  const v = { kind: b.get('kind') ?? '', target: b.get('target') ?? '', rev: b.get('rev') ?? '', q: b.get('q') ?? '', note: b.get('note') ?? '' };
  if (!(FEEDBACK_KINDS as readonly string[]).includes(v.kind)) return flagForm(req, v, noticeBlock('k_bad'));
  const r = await flag(deps, { kind: v.kind as FeedbackKind, target: v.target, revision: v.rev, query: v.q, note: v.note, timeZone: req.timeZone });
  if (!r.ok) return flagForm(req, v, noticeBlock(r.code));
  return { kind: 'redirect', to: href('/knowledge/feedback/item', { id: r.id, n: v.kind === 'identity' ? 'k_identity_flagged' : 'k_flagged' }) };
}

/** The correction form for a section (GET /knowledge/correct?path=&section=&rev=) or a claim (`claim=`). */
async function correctPage(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const p = req.url.searchParams;
  const state = stateOf(req.url);
  const claim = p.get('claim');
  if (claim) return claimForm(deps, req, claim, null, '');
  const path = p.get('path') ?? '';
  const section = Number.parseInt(p.get('section') ?? '', 10);
  if (path === '' || !Number.isInteger(section) || section < 0) {
    const main = `<h1>Correct an entry</h1>${emptyState('Nothing selected', 'Open an entry and choose "Correct" on the section to change, or "Correct" on a claim.')}`;
    return { kind: 'page', title: 'Correct', body: knowledgeBody('feedback', state, main) };
  }
  const dir = deps.knowledgeDir;
  if (!hasRepo(dir)) {
    const main = `<h1>Correct an entry</h1>${noticeBlock('k_no_repo')}`;
    return { kind: 'page', status: 409, title: 'Correct', body: knowledgeBody('feedback', state, main) };
  }
  const t = parseTarget(`${path}#${section}`);
  if (t.kind !== 'section') throw new KnowledgeHttpError(404, 'not found');
  const head = await revParse(dir, 'HEAD');
  const revRaw = p.get('rev');
  const rev = revRaw && SHA_RE.test(revRaw) ? await revParse(dir, revRaw) : head;
  if (rev === null || head === null) throw new KnowledgeHttpError(404, 'no such revision');
  const blobs = await readBlobs(dir, rev, [t.path]);
  const text = blobs.get(t.path);
  const s = text === undefined ? undefined : splitSections(text).find((x) => x.section === t.section);
  if (text === undefined || !s) throw new KnowledgeHttpError(404, 'no such section at this revision');
  const live = rev === head ? text : (await readBlobs(dir, head, [t.path])).get(t.path) ?? null;
  return sectionForm(req, { path: t.path, section: t.section, rev, head, text: s.text, stale: live !== text, q: p.get('q') ?? '', note: '' }, '');
}

function sectionForm(req: KnowledgeRequest, v: { path: string; section: number; rev: string; head: string; text: string; stale: boolean;
  q: string; note: string }, notice: string, status = 200): KnowledgeResponse {
  const state = stateOf(req.url);
  const label = v.rev === v.head ? 'live (HEAD)' : `revision ${short(v.rev)}`;
  const warn = v.stale ? `<p class="notice error">This is not the live version: the entry changed since revision <code>${esc(short(v.rev))}</code>.
A correction made here will be refused. ${a(href('/knowledge/correct', { path: v.path, section: v.section, rev: v.head }, state), 'Correct the live version')}</p>` : '';
  const main = `<h1>Correct ${esc(v.path)}#${v.section}</h1>${notice}${warn}
<p class="meta">${badge(label, v.rev === v.head ? 'ok' : 'warn')} The section's text is replaced as you write it, committed as your edit (the curator keeps it), and the index is rebuilt.</p>
${form('/knowledge/correct', req.csrf, `<input type="hidden" name="path" value="${esc(v.path)}"><input type="hidden" name="section" value="${v.section}">
<input type="hidden" name="rev" value="${esc(v.rev)}"><input type="hidden" name="q" value="${esc(v.q)}">
<label for="k-fb-text">Section text</label><textarea id="k-fb-text" class="k-fb-text" name="text" required>${esc(v.text)}</textarea>
<label for="k-fb-note">Why (optional, kept with the correction)</label><textarea id="k-fb-note" name="note">${esc(v.note)}</textarea>
<div class="buttons"><button class="primary" type="submit">Commit the correction</button></div>`, 'k-fb-form')}
<p>${a(href('/knowledge/doc', { path: v.path, section: v.section, rev: v.rev === v.head ? null : v.rev }, state), 'Back to the entry')} · ${
  a(href('/knowledge/feedback/new', { kind: 'incorrect', target: `${v.path}#${v.section}`, rev: v.rev }, state), 'Flag it for the curator instead')}</p>`;
  return { kind: 'page', status, title: 'Correct', body: knowledgeBody('feedback', state, main) };
}

async function claimForm(deps: KnowledgeDeps, req: KnowledgeRequest, claimId: string, typed: string | null, notice: string, status = 200)
  : Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  if (!isUuid(claimId)) throw new KnowledgeHttpError(404, 'not found');
  const [c] = await deps.sql<{ kind: string; status: string; text: string; current: boolean; head: string | null }[]>`
    SELECT c.kind, c.status, c.text, upper_inf(c.recorded) AS current,
           (SELECT h.id::text FROM claims h WHERE h.lineage_id = c.lineage_id AND upper_inf(h.recorded) LIMIT 1) AS head
    FROM claims c WHERE c.id = ${claimId}`;
  if (!c) throw new KnowledgeHttpError(404, 'not found');
  const stale = !c.current
    ? `<p class="notice error">This version is no longer current (${esc(c.status)}).${c.head ? ` ${a(href('/knowledge/correct', { claim: c.head }, state), 'Correct the current version')}` : ''}</p>` : '';
  const main = `<h1>Correct a claim</h1>${notice}${stale}
<p>${badge(c.kind, 'info')}${badge(c.status, c.current ? 'ok' : 'muted')} ${a(href('/knowledge/record', { id: claimId }, state), 'Open the claim')}</p>
<div class="k-fb-section">${esc(c.text)}</div>
<p class="meta">Your text becomes a confirmed claim in your own words; it supersedes this one in the same lineage.</p>
${form('/knowledge/correct', req.csrf, `<input type="hidden" name="claim" value="${esc(claimId)}"><input type="hidden" name="q" value="${esc(req.url.searchParams.get('q') ?? '')}">
<label for="k-fb-text">What it should say</label><textarea id="k-fb-text" name="text" required>${esc(typed ?? c.text)}</textarea>
<label for="k-fb-note">Why (optional)</label><textarea id="k-fb-note" name="note"></textarea>
<div class="buttons"><button class="primary" type="submit">Correct the claim</button></div>`, 'k-fb-form')}`;
  return { kind: 'page', status, title: 'Correct', body: knowledgeBody('feedback', state, main) };
}

async function correctPost(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  const b = req.body ?? new URLSearchParams();
  const text = b.get('text') ?? '';
  const note = b.get('note');
  const query = b.get('q');
  const claim = b.get('claim');
  if (claim) {
    const r = await correctClaimWeb(deps, { claimId: claim, text, note, query });
    if (r.ok) return { kind: 'redirect', to: href('/knowledge/feedback/item', { id: r.id, n: 'k_claim_corrected' }) };
    return claimForm(deps, req, claim, text, noticeBlock(r.code), r.code === 'k_conflict' ? 409 : 400);
  }
  const path = b.get('path') ?? '';
  const section = Number.parseInt(b.get('section') ?? '', 10);
  const rev = b.get('rev') ?? '';
  if (!Number.isInteger(section) || section < 0) return { kind: 'redirect', to: href('/knowledge/correct', { path, n: 'k_bad' }) };
  const r = await correctSection(deps, { path, section, rev, text, note, query });
  if (r.ok) return { kind: 'redirect', to: href('/knowledge/feedback/item', { id: r.id, n: 'k_corrected' }) };
  if (r.code === 'k_conflict') return conflictPage(deps, req, { path, section, rev, head: r.head, live: r.live, working: r.working, text, q: query ?? '' });
  const head = hasRepo(deps.knowledgeDir) ? await revParse(deps.knowledgeDir, 'HEAD') : null;
  if (r.code === 'k_no_repo' || head === null) {
    return { kind: 'page', status: 409, title: 'Correct', body: knowledgeBody('feedback', stateOf(req.url), `<h1>Correct an entry</h1>${noticeBlock('k_no_repo')}`) };
  }
  return sectionForm(req, { path, section, rev: SHA_RE.test(rev) ? rev : head, head, text, stale: false, q: query ?? '', note: note ?? '' },
    noticeBlock(r.code), 400);
}

/** A refused correction: the section as the owner read it and as it is now, the diff, and the owner's text to apply again. */
async function conflictPage(deps: KnowledgeDeps, req: KnowledgeRequest, v: { path: string; section: number; rev: string; head: string;
  live: string | null; working: boolean; text: string; q: string }): Promise<KnowledgeResponse> {
  const state = stateOf(req.url);
  const dir = deps.knowledgeDir ?? '';
  const shownText = SHA_RE.test(v.rev) ? (await readBlobs(dir, v.rev, [v.path])).get(v.path) : undefined;
  const sec = (text: string | null | undefined): string => {
    const s = text == null ? undefined : splitSections(text).find((x) => x.section === v.section);
    return s ? `<div class="k-fb-section">${esc(s.text)}</div>` : '<p class="meta">This section does not exist in that version.</p>';
  };
  const working = v.working ? '<p class="meta">The file also has edits not committed yet (a session may be writing it): try again in a moment.</p>' : '';
  const main = `<h1>Correct ${esc(v.path)}#${v.section}</h1>${noticeBlock('k_conflict')}${working}
<div class="k-fb-versions"><div><h2>What you were reading (revision <code>${esc(short(v.rev))}</code>)</h2>${sec(shownText)}</div>
<div><h2>Now (live, <code>${esc(short(v.head))}</code>)</h2>${sec(v.live)}</div></div>
<p>${a(href('/knowledge/history', { path: v.path, a: v.rev, b: v.head, diff: 1 }, state), 'See the diff')}</p>
<h2>Your text, to apply to the live version</h2>
${form('/knowledge/correct', req.csrf, `<input type="hidden" name="path" value="${esc(v.path)}"><input type="hidden" name="section" value="${v.section}">
<input type="hidden" name="rev" value="${esc(v.head)}"><input type="hidden" name="q" value="${esc(v.q)}">
<label for="k-fb-text">Section text</label><textarea id="k-fb-text" class="k-fb-text" name="text" required>${esc(v.text)}</textarea>
<label for="k-fb-note">Why (optional)</label><textarea id="k-fb-note" name="note"></textarea>
<div class="buttons"><button class="primary" type="submit">Commit against the live version</button></div>`, 'k-fb-form')}`;
  return { kind: 'page', status: 409, title: 'Correction refused', body: knowledgeBody('feedback', state, main) };
}

export const routes: KnowledgeHandler = async (deps, req) => {
  const path = req.path.replace(/\/+$/, '');
  // Only POSTs record what the repository shows as processed; GET pages derive it and write nothing.
  if (req.method === 'POST' && (path === '/knowledge/feedback' || path === '/knowledge/correct')) {
    await settleFeedback(deps.sql, deps.knowledgeDir, deps.now());
  }
  if (path === '/knowledge/feedback') return req.method === 'POST' ? flagPost(deps, req) : listPage(deps, req);
  if (path === '/knowledge/feedback/new' && req.method === 'GET') {
    const p = req.url.searchParams;
    return flagForm(req, { kind: p.get('kind') ?? '', target: p.get('target') ?? '', rev: p.get('rev') ?? '', q: p.get('q') ?? '', note: '' });
  }
  if (path === '/knowledge/feedback/item' && req.method === 'GET') return itemPage(deps, req);
  if (path === '/knowledge/correct') return req.method === 'POST' ? correctPost(deps, req) : correctPage(deps, req);
  if (path.startsWith('/knowledge/feedback/') || path.startsWith('/knowledge/correct/')) throw new KnowledgeHttpError(404, 'not found');
  return null;
};
