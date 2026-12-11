// The daily brief (M3, issue #28; INTERFACE.md §11.5, D-62, D-63; as built: D-190 to D-194). Deterministic: the
// selection is SQL and the wording a template (no model call, D-190). French, one item per line, a blank line between
// sections, sized to fit one Telegram message with its buttons (D-358).
//
//   briefTick(deps)        orch's timer: once per owner-local day, at `brief_time` (default 08:30) or as soon as
//                          a focus, meeting or off span that covers it ends; builds the brief and hands it to the
//                          notifier (D-191)
//   buildBrief(deps)       selects and words today's brief and stores it (one per date, idempotent), with its
//                          numbered items; marks the brief-tier notifications it lists
//   sendBrief(deps, id)    the `brief` notification (dedup_key `brief:<id>`), delivered at once: the owner's own
//                          schedule, so owner-initiated for the policy; the hold was applied by briefTick (D-191)
//   briefTap(deps, …)      a button: [ok n] confirms an owner commitment the system recorded silently, [fix n]
//                          rejects it and drops the commitment, [handle n] hands an ask that went to the brief to an
//                          inbound session (D-327), [Confirm k] bulk-confirms the listed bulk-confirmable claims (D-192)
//
// What it covers: everything not listed by an earlier brief (claims, asks), the owner's open commitments due within a
// week or overdue, and counts since the previous brief. Other people's commitments (side 'them') stay tracked for the
// main agent but are not listed (D-359). The lanes' headroom (step 4, D-295) is read and stored
// in the brief's counts but no longer printed (D-358): `sbrain status` and /status show it. The tokens likewise.
// And the "À vérifier" section (D-346): the items under "## To check" in MEMORY.md and each PROJECT.md at the knowledge
// repository's HEAD (contradictions the curator could not settle, files it rewrote, a merge that conflicted twice);
// omitted when there is none. The asks include the unanswered ones the absorb pass found in a source's history
// (event_stages stage `absorb`, the ASK_WINDOW_DAYS before its activation; D-349), once its pass has ended. And
// "Aujourd'hui" (D-366): the rest of today's meetings from the Google calendars (orch/calendar.ts), first.

import { createHash } from 'node:crypto';
import type { Db, Sql } from '../core/db.js';
import type { Now } from '../core/clock.js';
import type { JsonObject } from '../core/hash.js';
import type { Logger } from '../core/log.js';
import { lanesText, readHeadroom, type HeadroomConfig, type LaneHeadroom } from '../llmproxy/headroom.js';
import { bulkConfirmable, confirmClaims, rejectClaims } from '../gate/claims.js';
import type { GateDeps } from '../gate/gateway.js';
import { addDays, localParts, zonedTime } from './deadline.js';
import { agenda, localDay, withWhom } from './calendar.js';
import { toCheckAtHead } from './knowledge.js';
import { enqueueInbound } from './stages.js';
import { effectiveMode, loadAttention, notify } from './notifier.js';
import type { Notifier } from './ports.js';

export const DEFAULT_BRIEF_TIME = '08:30';
/**
 * The brief's text is at most this long (D-358), so that with the synthetic label and the outcome footer it stays one
 * Telegram message (TELEGRAM_TEXT_LIMIT, 4096) carrying its buttons.
 */
export const BRIEF_TEXT_MAX = 3300;
/** Commitments due within this many days are listed [ASSUMPTION: a week, so Wed's brief shows Fri's]. */
export const DUE_HORIZON_DAYS = 7;
/** Items listed per commitment or to-check section before "… et k autres". */
const PER_LIST = 3;
/** Items with their own buttons per brief; the rest wait for the next one. */
const MAX_NEW_COMMITMENTS = 5;
const MAX_ASKS = 3;
const MAX_CONFIRMABLE = 10;
/** An item's text budget, clipped at a word boundary. */
const ITEM_TEXT_MAX = 140;

export interface BriefDeps {
  sql: Sql;
  gate: GateDeps;
  now: Now;
  notifier: Notifier;
  log?: Logger;
  /** The configured lanes whose headroom the brief stores (serve: the lane picker's); absent: the observed lanes. */
  lanes?: HeadroomConfig | null;
  /** The knowledge repository: the "To check" items are read from its HEAD (D-346); absent: none. */
  knowledgeDir?: string | null;
}

/** The brief's deps from orch's. */
export function briefDeps(d: { sql: Sql; gate: GateDeps; now: Now; steps: { notifier: Notifier }; log?: Logger;
  picker?: { pool: HeadroomConfig } | null; knowledgeDir?: string | null }): BriefDeps {
  return { sql: d.sql, gate: d.gate, now: d.now, notifier: d.steps.notifier, ...(d.log ? { log: d.log } : {}),
    ...(d.picker ? { lanes: d.picker.pool } : {}), ...(d.knowledgeDir ? { knowledgeDir: d.knowledgeDir } : {}) };
}

// ─────────────────────────────── content ───────────────────────────────

export interface BriefContent {
  /** Owner-local date, `YYYY-MM-DD`. */
  date: string;
  timeZone: string;
  now: Date;
  since: Date;
  synthetic: boolean;
  /** The owner's open commitments (side 'me'), in commitmentOrder; `follow` = an undated one whose follow-up is due. */
  dueMe: CommitmentLine[];
  newCommitments: { claimId: string; commitmentId: string | null; text: string; dueAt: Date | null }[];
  asks: { eventId: string; askIndex: number; who: string | null; text: string; reason: string }[];
  confirmable: { claimId: string; kind: string; text: string }[];
  /** How many of each list did not fit (they wait for the next brief). */
  more: { newCommitments: number; asks: number; confirmable: number };
  counts: {
    unrouted: number;
    /** Notifications the notifier routed to the brief (`delivery = 'brief'`), and what the first two were. */
    briefed: number;
    briefedWhat: string[];
    silent: number;
    events: number;
    failures: number;
    tokens: number;
    /** The last time a card or alert reached the owner (null: none since `since`). */
    lastNeeded: Date | null;
  };
  /** Each lane's headroom (llmproxy/headroom.ts): stored in the brief's counts, not printed (D-358). */
  lanes: LaneHeadroom[];
  /** The "To check" items at the knowledge repository's HEAD (D-346); absent or empty: no section. */
  toCheck?: string[];
  /** Today's meetings not over yet (D-366), in order; absent or empty: no section. */
  today?: TodayLine[];
}

/** One meeting of the "Aujourd'hui" section. */
export interface TodayLine {
  /** `10:00–11:00`, or `Toute la journée`. */
  when: string;
  title: string;
  with: string | null;
  /** The owner has not answered (`needsAction`) or answered maybe (`tentative`). */
  answer: 'pending' | 'maybe' | null;
}

export interface CommitmentLine {
  commitmentId: string;
  text: string;
  who: string | null;
  dueAt: Date | null;
  overdue: boolean;
  follow: boolean;
}

interface Marks {
  date: string;
  timeZone: string;
  now: Date;
  since: Date;
  sinceDb: Date;
  /** The lanes whose headroom the brief stores (BriefDeps.lanes). */
  lanes?: HeadroomConfig | null;
  /** The "To check" items, read from the knowledge repository before the brief's transaction (D-346). */
  toCheck?: string[];
}

function isoDate(at: Date, tz: string): string {
  const l = localParts(at, tz);
  return `${String(l.y).padStart(4, '0')}-${String(l.m).padStart(2, '0')}-${String(l.d).padStart(2, '0')}`;
}

function endOfLocalDay(at: Date, tz: string, plusDays = 0): Date {
  const l = localParts(at, tz);
  return zonedTime(addDays({ y: l.y, m: l.m, d: l.d }, plusDays + 1), 0, 0, tz);
}

/** The marks a brief built now covers: since the previous brief, or the last 24 h. */
async function marks(sql: Db, now: Date, timeZone: string): Promise<Marks> {
  const [prev] = await sql<{ built_at: Date; created_at: Date }[]>`
    SELECT built_at, created_at FROM briefs WHERE local_date < ${isoDate(now, timeZone)}::date ORDER BY local_date DESC LIMIT 1`;
  const [db] = await sql<{ now: Date }[]>`SELECT now() AS now`;
  const dbNow = db?.now ?? new Date();
  return { date: isoDate(now, timeZone), timeZone, now,
    since: prev?.built_at ?? new Date(now.getTime() - 86_400_000),
    sinceDb: prev?.created_at ?? new Date(dbNow.getTime() - 86_400_000) };
}

/** Selects what the brief says. Read-only. */
export async function selectBrief(sql: Db, m: Marks): Promise<BriefContent> {
  const { now, timeZone: tz } = m;
  const domains = new Set<string>();

  const newCommitments = await sql<{ id: string; commitment_id: string | null; text: string; due_at: Date | null; domain: string }[]>`
    SELECT c.id, k.id AS commitment_id, c.text, k.due_at, c.domain FROM claims c LEFT JOIN commitments k ON k.claim_id = c.id
    WHERE c.kind = 'commitment' AND c.status = 'observed' AND c.origin = 'owner' AND upper_inf(c.recorded)
      AND coalesce(c.attrs->>'side', 'me') = 'me'
      AND NOT EXISTS (SELECT 1 FROM brief_items i WHERE i.claim_id = c.id)
    ORDER BY c.created_at, c.id`;
  const newIds = new Set(newCommitments.map((c) => c.commitment_id).filter((x): x is string => x !== null));

  const horizon = endOfLocalDay(now, tz, DUE_HORIZON_DAYS);
  const today = endOfLocalDay(now, tz);
  // Only the owner's: other people's commitments (side 'them') are tracked, not listed (D-359).
  const open = await sql<{ id: string; text: string; due_at: Date | null; followup_at: Date | null;
    who: string | null; domain: string }[]>`
    SELECT k.id, k.text, k.due_at, k.followup_at, k.domain,
           coalesce(cp.name, (SELECT a.name FROM events ev JOIN entities a ON a.id = ev.author_id
                              WHERE ev.thread_key = k.thread_key AND k.thread_key IS NOT NULL AND ev.direction = 'in'
                              ORDER BY ev.occurred_at, ev.id LIMIT 1),
                    k.counterparty_text) AS who
    FROM commitments k LEFT JOIN entities cp ON cp.id = k.counterparty_id
    WHERE k.status IN ('open', 'overdue') AND k.side = 'me'
      AND ((k.due_at IS NOT NULL AND k.due_at < ${horizon}) OR (k.due_at IS NULL AND k.followup_at IS NOT NULL AND k.followup_at < ${today}))
    ORDER BY coalesce(k.due_at, k.followup_at), k.id`;
  const line = (k: (typeof open)[number]): CommitmentLine => ({ commitmentId: k.id, text: k.text, who: k.who, dueAt: k.due_at,
    overdue: k.due_at !== null && k.due_at.getTime() < now.getTime(), follow: k.due_at === null });
  const listed = open.filter((k) => !newIds.has(k.id));
  for (const k of listed) domains.add(k.domain);
  const dueMe = commitmentOrder(listed.map(line));

  const asks = await sql<{ event_id: string; ask_index: number; who: string | null; text: string | null; reason: string; domain: string }[]>`
    SELECT s.event_id, (a->>'index')::int AS ask_index, au.name AS who,
           coalesce(a->>'text', s.result #>> ARRAY['output', 'asks', a->>'index', 'text']) AS text, a->>'reason' AS reason, e.domain
    FROM event_stages s JOIN events e ON e.id = s.event_id LEFT JOIN entities au ON au.id = e.author_id
    CROSS JOIN LATERAL jsonb_array_elements(coalesce(s.result->'asks', '[]'::jsonb)) a
    WHERE s.stage IN ('qread', 'absorb') AND a->>'triage' = 'brief'
      -- An ask to someone else or to the group is not the owner's (D-359): triaged 'none' since, skipped when stored before.
      AND coalesce(a->>'reason', '') NOT IN ('addressee:other', 'addressee:group')
      AND NOT EXISTS (SELECT 1 FROM brief_items i WHERE i.event_id = s.event_id AND i.ask_index = (a->>'index')::int)
      -- An unanswered ask from history (D-349): in the first brief after its source's absorb pass ended.
      AND (s.stage = 'qread' OR NOT EXISTS (SELECT 1 FROM jobs j WHERE j.task = 'absorb' AND j.status IN ('queued', 'running')
                                             AND j.payload->>'source' = e.source_id))
    ORDER BY e.occurred_at, s.event_id, (a->>'index')::int`;

  const confirmable = (await sql<{ id: string; kind: string; origin: string; status: string; text: string; domain: string }[]>`
    SELECT c.id, c.kind, c.origin, c.status, c.text, c.domain FROM claims c
    WHERE upper_inf(c.recorded) AND c.status IN ('observed', 'inferred', 'proposed') AND c.origin = 'owner'
      AND c.kind IN ('decision', 'preference', 'question')
      AND NOT EXISTS (SELECT 1 FROM brief_items i WHERE i.claim_id = c.id)
    ORDER BY c.created_at, c.id`).filter(bulkConfirmable);

  const [c] = await sql<{ unrouted: number; briefed: number; silent: number; events: number; failures: number;
    tokens: string; last_needed: Date | null }[]>`
    SELECT
      (SELECT count(*)::int FROM events e JOIN event_stages r ON r.event_id = e.id AND r.stage = 'route'
        WHERE e.direction = 'in' AND e.occurred_at >= ${m.since} AND r.result->>'next' = 'qread'
          AND r.result->>'project_id' IS NULL) AS unrouted,
      (SELECT count(*)::int FROM notifications WHERE delivery = 'brief' AND briefed_at IS NULL) AS briefed,
      (SELECT count(*)::int FROM notifications WHERE delivery = 'log' AND created_at >= ${m.sinceDb}
        AND coalesce(reason, '') NOT LIKE 'skipped:%') AS silent,
      (SELECT count(*)::int FROM events WHERE occurred_at >= ${m.since} AND occurred_at <= ${now}) AS events,
      (SELECT count(*)::int FROM jobs WHERE status = 'failed' AND updated_at >= ${m.sinceDb}) AS failures,
      (SELECT coalesce(sum(tokens), 0)::text FROM ledger WHERE kind = 'settle' AND at >= ${m.sinceDb}) AS tokens,
      (SELECT max(delivered_at) FROM notifications WHERE delivered_at IS NOT NULL AND delivered_at >= ${m.since}
        AND kind IN ('system', 'agent')) AS last_needed`;
  const briefedWhat = (await sql<{ what: string | null }[]>`
    SELECT coalesce(n.body->>'what', n.kind) AS what FROM notifications n
    WHERE n.delivery = 'brief' AND n.briefed_at IS NULL ORDER BY n.created_at, n.id LIMIT 2`).map((r) => clipWords(r.what ?? '', 60));
  // Plan windows reset on real time, like the picker's reads: the wall clock, not the dev sim clock.
  const lanes = await readHeadroom(sql, m.lanes ?? {});
  const hm = (d: Date): string => fmt(tz, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, 'fr-FR').format(d);
  const meetings: TodayLine[] = (await agenda(sql, now, localDay(now, tz).to)).map((i) => ({
    when: i.allDay ? 'Toute la journée' : `${hm(i.start)}–${hm(i.end)}`, title: i.title, with: withWhom(i),
    answer: i.selfResponse === 'needsAction' ? 'pending' : i.selfResponse === 'tentative' ? 'maybe' : null }));

  for (const x of [...newCommitments, ...asks, ...confirmable]) domains.add(x.domain);
  return {
    date: m.date, timeZone: tz, now, since: m.since,
    synthetic: domains.has('synthetic'),
    dueMe,
    newCommitments: newCommitments.slice(0, MAX_NEW_COMMITMENTS).map((k) => ({ claimId: k.id, commitmentId: k.commitment_id, text: k.text,
      dueAt: k.due_at })),
    asks: asks.slice(0, MAX_ASKS).map((a) => ({ eventId: a.event_id, askIndex: a.ask_index, who: a.who, text: a.text ?? '(no text)',
      reason: a.reason })),
    confirmable: confirmable.slice(0, MAX_CONFIRMABLE).map((x) => ({ claimId: x.id, kind: x.kind, text: x.text })),
    more: { newCommitments: Math.max(0, newCommitments.length - MAX_NEW_COMMITMENTS), asks: Math.max(0, asks.length - MAX_ASKS),
      confirmable: Math.max(0, confirmable.length - MAX_CONFIRMABLE) },
    counts: { unrouted: c?.unrouted ?? 0, briefed: c?.briefed ?? 0, briefedWhat, silent: c?.silent ?? 0,
      events: c?.events ?? 0, failures: c?.failures ?? 0, tokens: Number(c?.tokens ?? 0),
      lastNeeded: c?.last_needed ?? null },
    lanes,
    ...(m.toCheck && m.toCheck.length > 0 ? { toCheck: m.toCheck } : {}),
    ...(meetings.length > 0 ? { today: meetings } : {}),
  };
}

// ─────────────────────────────── wording (a template, D-190, D-358) ───────────────────────────────

export interface BriefItem {
  n: number;
  kind: 'new_commitment' | 'ask' | 'confirmable';
  claimId?: string;
  commitmentId?: string | null;
  eventId?: string;
  askIndex?: number;
}

export interface RenderedBrief {
  text: string;
  items: BriefItem[];
}

const fmt = (tz: string, o: Intl.DateTimeFormatOptions, locale = 'en-GB'): Intl.DateTimeFormat =>
  new Intl.DateTimeFormat(locale, { timeZone: tz, ...o });
export function dayLabel(at: Date, tz: string): string {
  return fmt(tz, { weekday: 'short', day: 'numeric', month: 'short' }).format(at).replace(',', '');
}
export function dayTime(at: Date, tz: string): string {
  return fmt(tz, { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at).replace(',', '');
}

/** "sam. 28 nov." in the owner's time zone; the year is added when it is not `thisYear`'s ("mar. 18 mars 2025"). */
export function jourFr(at: Date, tz: string, thisYear?: Date): string {
  const year = thisYear !== undefined && fmt(tz, { year: 'numeric' }, 'fr-FR').format(at) !== fmt(tz, { year: 'numeric' }, 'fr-FR').format(thisYear);
  return fmt(tz, { weekday: 'short', day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) }, 'fr-FR').format(at);
}
/** "mar. 20:14" in the owner's time zone. */
export function heureFr(at: Date, tz: string): string {
  return fmt(tz, { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, 'fr-FR').format(at);
}
/** "mercredi 9 décembre", the heading's date. */
export function dateLongueFr(at: Date, tz: string): string {
  return fmt(tz, { weekday: 'long', day: 'numeric', month: 'long' }, 'fr-FR').format(at);
}

/** Whitespace collapsed; past `max` characters, cut at the last word boundary before it, with an ellipsis. */
export function clipWords(s: string, max = ITEM_TEXT_MAX): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max); // max - 1 characters of text and the ellipsis still fit
  const cut = head.lastIndexOf(' ', max - 1);
  const words = cut > 0 ? head.slice(0, cut) : head.slice(0, max - 1); // one word longer than max: no boundary to keep
  return `${words.replace(/[\s,;:.·—–-]+$/u, '')}…`;
}

/** French plural for a count (0 and 1 are singular). */
const plural = (n: number, one: string, many: string): string => `${n} ${n > 1 ? many : one}`;

const REASON: Readonly<Record<string, string>> = { unanswered: "sans réponse, d'avant sbrain", unverified_sender: 'expéditeur non vérifié',
  implicit: 'implicite', 'addressee:owner_likely': 'sans doute pour toi' };
const CLAIM_KIND: Readonly<Record<string, string>> = { decision: 'décision', preference: 'préférence', question: 'question' };

const MONTH_MS = 30 * 86_400_000;

/**
 * The order commitments are listed in: overdue first, the most recently due first (so year-old ones fall to the
 * end); then the upcoming ones by due date; then the undated ones whose follow-up is due. Stable.
 */
export function commitmentOrder(ks: readonly CommitmentLine[]): CommitmentLine[] {
  const rank = (k: CommitmentLine): number => (k.overdue ? 0 : k.follow || k.dueAt === null ? 2 : 1);
  return [...ks].sort((a, b) => rank(a) - rank(b)
    || (rank(a) === 0 ? (b.dueAt?.getTime() ?? 0) - (a.dueAt?.getTime() ?? 0) : rank(a) === 1 ? (a.dueAt?.getTime() ?? 0) - (b.dueAt?.getTime() ?? 0) : 0));
}

const normName = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** Whether an ask's text already names its author in its first words ("Greg (to the channel): …"). */
function namesWho(text: string, who: string): boolean {
  const name = normName(who).split(/[^\p{L}\p{N}]+/u).find((w) => w !== '');
  if (!name) return false;
  return normName(text).split(/[^\p{L}\p{N}]+/u).filter((w) => w !== '').slice(0, 4).includes(name);
}

/** A to-check item: a leading ISO date ("2026-12-08: …", after an optional project slug) reads "8 déc. : …". */
function toCheckText(t: string, now: Date, tz: string): string {
  const m = /^((?:[\w-]+: )?)(\d{4})-(\d{2})-(\d{2}):\s*/.exec(t.trim());
  if (!m) return t;
  const at = new Date(Date.UTC(Number(m[2]), Number(m[3]) - 1, Number(m[4]), 12));
  if (Number.isNaN(at.getTime())) return t;
  const sameYear = Number(m[2]) === Number(fmt(tz, { year: 'numeric' }, 'en-GB').format(now));
  const day = fmt('UTC', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) }, 'fr-FR').format(at);
  return `${m[1]}${day} : ${t.trim().slice(m[0].length)}`;
}

/** How much the wording shows: items per commitment and to-check list, and each item's text budget. */
interface Fit {
  perList: number;
  textMax: number;
}
/** Tried in order until the brief fits BRIEF_TEXT_MAX: fewer listed items first, then shorter item texts. */
const FITS: readonly Fit[] = [{ perList: PER_LIST, textMax: ITEM_TEXT_MAX }, { perList: 2, textMax: ITEM_TEXT_MAX },
  { perList: 1, textMax: ITEM_TEXT_MAX }, { perList: 1, textMax: 100 }, { perList: 1, textMax: 70 }, { perList: 1, textMax: 45 }];

/**
 * The brief's text and numbered items. Pure, French (D-358): a heading, then one section per kind of item, a blank
 * line between sections, one item per line; empty sections are omitted. Items with buttons are numbered `n.` at the
 * start of their line, and the buttons say the same number. The commitment and to-check lists show up to three
 * items, then "… et k autres"; the whole text fits BRIEF_TEXT_MAX (one Telegram message with its buttons), listing
 * fewer of those items first, then shorter texts, never a word cut.
 */
export function renderBrief(b: BriefContent): RenderedBrief {
  let last: RenderedBrief | null = null;
  for (const fit of FITS) {
    last = renderFit(b, fit);
    if (last.text.length <= BRIEF_TEXT_MAX) return last;
  }
  return last as RenderedBrief;
}

function renderFit(b: BriefContent, fit: Fit): RenderedBrief {
  const tz = b.timeZone;
  const clip = (s: string): string => clipWords(s, fit.textMax);
  const items: BriefItem[] = [];
  let n = 0;
  const sections: string[][] = [[`Brief du ${dateLongueFr(b.now, tz)}`]];
  const section = (title: string, count: number, lines: string[]): void => {
    if (count > 0) sections.push([`${title} (${count})`, ...lines]);
  };

  const oldBefore = b.now.getTime() - MONTH_MS;
  const commitments = (ks: readonly CommitmentLine[]): string[] => {
    const all = commitmentOrder(ks);
    const shown = all.slice(0, fit.perList);
    const hidden = all.slice(shown.length);
    const lines = shown.map((k) => `• ${clip(k.text)}${k.who ? ` — ${k.who}` : ''} · `
      + `${k.overdue && k.dueAt ? `en retard depuis le ${jourFr(k.dueAt, tz, b.now)}` : k.follow || !k.dueAt ? 'à faire' : `pour le ${jourFr(k.dueAt, tz, b.now)}`}`);
    if (hidden.length > 0) {
      const old = hidden.filter((k) => k.overdue && k.dueAt !== null && k.dueAt.getTime() < oldBefore).length;
      lines.push(`… et ${plural(hidden.length, 'autre', 'autres')}${old > 0 ? `, dont ${old} en retard de plus d'un mois` : ''}`);
    }
    return lines;
  };
  const later = (k: number): string[] => (k > 0 ? [`… et ${plural(k, 'autre', 'autres')} aux prochains briefs`] : []);

  // Every meeting of the day is listed: it is the day's plan (D-366).
  const today = b.today ?? [];
  section("📅 Aujourd'hui", today.length, today.map((t) => `• ${t.when} · ${clip(t.title)}${t.with ? ` — avec ${clipWords(t.with, 60)}` : ''}`
    + `${t.answer === 'pending' ? ' (pas encore répondu)' : t.answer === 'maybe' ? ' (peut-être)' : ''}`));

  section('📌 À faire de ton côté', b.dueMe.length, commitments(b.dueMe));
  section('✍️ Tes nouveaux engagements, à valider', b.newCommitments.length > 0 ? b.newCommitments.length + b.more.newCommitments : 0, [
    ...b.newCommitments.map((k) => {
      items.push({ n: ++n, kind: 'new_commitment', claimId: k.claimId, commitmentId: k.commitmentId });
      return `${n}. ${clip(k.text)} · ${k.dueAt ? jourFr(k.dueAt, tz, b.now) : 'sans date'}`;
    }),
    ...later(b.more.newCommitments)]);
  section('❓ Demandes peut-être pour toi', b.asks.length > 0 ? b.asks.length + b.more.asks : 0, [
    ...b.asks.map((a) => {
      items.push({ n: ++n, kind: 'ask', eventId: a.eventId, askIndex: a.askIndex });
      const who = a.who && !namesWho(a.text, a.who) ? `${a.who} : ` : '';
      return `${n}. ${who}${clip(a.text)} · ${REASON[a.reason] ?? a.reason}`;
    }),
    ...later(b.more.asks)]);
  // Every listed claim is shown: the one button confirms them all.
  section('✅ À confirmer', b.confirmable.length > 0 ? b.confirmable.length + b.more.confirmable : 0, [
    ...b.confirmable.map((c) => {
      items.push({ n: ++n, kind: 'confirmable', claimId: c.claimId });
      return `• ${CLAIM_KIND[c.kind] ?? c.kind} : ${clip(c.text)}`;
    }),
    ...later(b.more.confirmable)]);
  const toCheck = b.toCheck ?? [];
  section('🔎 À vérifier', toCheck.length, [...toCheck.slice(0, fit.perList).map((t) => `• ${clip(toCheckText(t, b.now, tz))}`),
    ...(toCheck.length > fit.perList ? [`… et ${plural(toCheck.length - fit.perList, 'autre', 'autres')}`] : [])]);

  const c = b.counts;
  const what = c.briefedWhat.map((w) => clipWords(w, 60));
  const also = [
    c.briefed > 0 ? `${c.briefed} ${c.briefed > 1 ? 'notifications gardées' : 'notification gardée'} pour le brief`
      + `${what.length > 0 ? ` (${what.join(' ; ')}${c.briefed > what.length ? ' ; …' : ''})` : ''}` : null,
    c.unrouted > 0 ? `${plural(c.unrouted, 'message non classé', 'messages non classés')}` : null,
    c.silent > 0 ? `${plural(c.silent, 'traité', 'traités')} en silence` : null,
  ].filter((x): x is string => x !== null);
  if (also.length > 0) sections.push([`Aussi : ${also.join(' · ')}`]);
  // Lanes and plan tokens are not printed (D-358): `sbrain status` and /status show the lanes.
  sections.push([`Rien n'a eu besoin de toi depuis ${heureFr(c.lastNeeded ?? b.since, tz)} · `
    + `${plural(c.events, 'événement', 'événements')}, ${plural(c.failures, 'échec', 'échecs')}`]);
  return { text: sections.map((s) => s.join('\n')).join('\n\n'), items };
}

export function briefHash(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

// ─────────────────────────────── build / send / schedule ───────────────────────────────

const BRIEF_LOCK = 0x73627266; // 'sbrf'

export interface BuiltBrief {
  id: string;
  created: boolean;
  text: string;
}

/**
 * Today's brief (owner-local date), built once: a second call returns the stored one. The brief-tier notifications
 * it lists are marked `briefed_at` in the same transaction.
 */
export async function buildBrief(deps: Pick<BriefDeps, 'sql' | 'gate' | 'now' | 'lanes' | 'knowledgeDir'>): Promise<BuiltBrief> {
  const now = deps.now();
  const toCheck = await toCheckAtHead(deps.knowledgeDir); // git, outside the transaction
  return deps.sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${BRIEF_LOCK})`;
    const a = await loadAttention(tx, deps.gate.timeZone);
    const date = isoDate(now, a.timeZone);
    const [existing] = await tx<{ id: string; card_text: string }[]>`SELECT id, card_text FROM briefs WHERE local_date = ${date}::date`;
    if (existing) return { id: existing.id, created: false, text: existing.card_text };
    const m = { ...(await marks(tx, now, a.timeZone)), lanes: deps.lanes ?? null, toCheck };
    const content = await selectBrief(tx, m);
    const r = renderBrief(content);
    const counts = { ...content.counts, synthetic: content.synthetic, lastNeeded: content.counts.lastNeeded?.toISOString() ?? null,
      lanes: lanesText(content.lanes, a.timeZone) } as unknown as JsonObject;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO briefs (local_date, time_zone, since, built_at, since_db, card_text, rendered_hash, counts)
      VALUES (${date}::date, ${a.timeZone}, ${m.since}, ${now}, ${m.sinceDb}, ${r.text}, ${briefHash(r.text)}, ${tx.json(counts)})
      RETURNING id`;
    if (!row) throw new Error('brief insert failed');
    for (const i of r.items) {
      await tx`
        INSERT INTO brief_items (brief_id, n, kind, claim_id, commitment_id, event_id, ask_index)
        VALUES (${row.id}, ${i.n}, ${i.kind}, ${i.claimId ?? null}, ${i.commitmentId ?? null},
                ${i.eventId ?? null}, ${i.askIndex ?? null})`;
    }
    await tx`UPDATE notifications SET briefed_at = ${now} WHERE delivery = 'brief' AND briefed_at IS NULL`;
    return { id: row.id, created: true, text: r.text };
  });
}

/** Hands the brief to the notifier (once per brief); delivered at once (see briefTick for the hold). */
export async function sendBrief(deps: BriefDeps, briefId: string): Promise<{ notificationId: string; delivered: boolean } | null> {
  const r = await notify({ sql: deps.sql, now: deps.now, notifier: deps.notifier, timeZone: deps.gate.timeZone,
    ...(deps.log ? { log: deps.log } : {}) },
  // The owner's own scheduled digest: owner-initiated, so the policy neither batches it to a window nor counts it as
  // an interrupt. Holds (focus, meeting, off) are applied before this, by briefTick (D-191).
  { kind: 'brief', tier: 'decide', ownerInitiated: true, dedupKey: `brief:${briefId}` });
  return r ? { notificationId: r.id, delivered: r.delivered } : null;
}

/** Builds today's brief if needed and hands it to the notifier. The CLI's `--send` and the replay `brief` step. */
export async function briefNow(deps: BriefDeps): Promise<BuiltBrief & { notificationId: string | null; delivered: boolean }> {
  const b = await buildBrief(deps);
  const s = await sendBrief(deps, b.id);
  return { ...b, notificationId: s?.notificationId ?? null, delivered: s?.delivered ?? false };
}

/** `brief_time`: "HH:MM" (default 08:30), or "off": no daily brief (D-371). */
function briefTimeOf(v: unknown): { h: number; m: number } | null {
  if (v === 'off') return null;
  const m = typeof v === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v) : null;
  return m ? { h: Number(m[1]), m: Number(m[2]) } : { h: 8, m: 30 };
}

/**
 * The scheduler (orch's sweep timer). Once per owner-local day, from `brief_time` on: when a focus, meeting or off
 * span covers that time, the brief waits until it ends (a weekend's off schedule skips the weekend: Monday's brief
 * covers since Friday's). A brief built but never handed over (a crash in between) is handed over on the next tick.
 * Returns the brief id when one was handed over now.
 */
export async function briefTick(deps: BriefDeps): Promise<string | null> {
  const now = deps.now();
  const a = await loadAttention(deps.sql, deps.gate.timeZone);
  const [setting] = await deps.sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'brief_time'`;
  const t = briefTimeOf(setting?.value);
  if (!t) return null;
  const l = localParts(now, a.timeZone);
  if (now.getTime() < zonedTime({ y: l.y, m: l.m, d: l.d }, t.h, t.m, a.timeZone).getTime()) return null;
  const date = isoDate(now, a.timeZone);
  const [b] = await deps.sql<{ id: string; sent: boolean }[]>`
    SELECT b.id, EXISTS (SELECT 1 FROM notifications n WHERE n.kind = 'brief' AND n.dedup_key = 'brief:' || b.id::text) AS sent
    FROM briefs b WHERE b.local_date = ${date}::date`;
  if (b?.sent) return null;
  if (!b) {
    const mode = await effectiveMode(deps.sql, a, now);
    if (mode.mode !== 'normal') return null; // held: the next tick after the span ends builds it
  }
  const built = b ? { id: b.id } : await buildBrief(deps);
  await sendBrief(deps, built.id);
  deps.log?.info('brief', { brief: built.id, date });
  return built.id;
}

// ─────────────────────────────── taps (D-192) ───────────────────────────────

export type BriefAction = 'ok' | 'fix' | 'handle' | 'confirm';

export type BriefTapResult =
  | { ok: true; message: string }
  | { ok: false; reason: 'not_found' | 'stale_brief' | 'no_such_item' | 'already_decided' | 'wrong_button'; message: string };

/**
 * One button on a brief, bound to its hash: `ok`/`fix` on a new owner commitment, `handle` on an ask, `confirm`
 * (item 0) on the brief's bulk-confirmable claims. The gate does the claim changes (confirmClaims / rejectClaims with
 * their own checks); an item is decided once. Its actions are idempotent, so a tap repeated before its outcome is
 * recorded changes nothing more.
 */
export async function briefTap(deps: Pick<BriefDeps, 'sql' | 'gate' | 'now'>, input: { briefId: string; n: number;
  action: BriefAction; hash8: string; channel: 'telegram' | 'cli' | 'web' }): Promise<BriefTapResult> {
  const { sql } = deps;
  const [b] = await sql<{ rendered_hash: Buffer }[]>`SELECT rendered_hash FROM briefs WHERE id = ${input.briefId}`;
  if (!b) return { ok: false, reason: 'not_found', message: 'Unknown brief. Nothing changed.' };
  if (!b.rendered_hash.toString('hex').startsWith(input.hash8)) {
    return { ok: false, reason: 'stale_brief', message: 'This brief is out of date. Nothing changed.' };
  }
  const now = deps.now();
  const mark = async (ns: readonly number[], outcome: 'confirmed' | 'rejected' | 'handled' | 'skipped'): Promise<number> => {
    const r = await sql`UPDATE brief_items SET outcome = ${outcome}, decided_at = ${now}
      WHERE brief_id = ${input.briefId} AND n = ANY(${[...ns]}::smallint[]) AND outcome IS NULL`;
    return r.count;
  };
  if (input.action === 'confirm') {
    const rows = await sql<{ n: number; claim_id: string }[]>`
      SELECT n, claim_id FROM brief_items WHERE brief_id = ${input.briefId} AND kind = 'confirmable' AND outcome IS NULL ORDER BY n`;
    if (rows.length === 0) return { ok: false, reason: 'already_decided', message: 'Already confirmed. Nothing changed.' };
    const out = await confirmClaims(sql, deps.gate, { claimIds: rows.map((r) => r.claim_id), bulk: true, channel: input.channel,
      ref: input.briefId });
    const done = rows.filter((r) => out.confirmed[r.claim_id] !== undefined);
    await mark(done.map((r) => r.n), 'confirmed');
    await mark(rows.filter((r) => !done.includes(r)).map((r) => r.n), 'skipped');
    const skipped = rows.length - done.length;
    return { ok: true, message: `Confirmed ${done.length}${skipped > 0 ? ` (${skipped} need their own tap)` : ''}.` };
  }
  const [item] = await sql<{ kind: string; claim_id: string | null; commitment_id: string | null; event_id: string | null;
    ask_index: number | null; outcome: string | null }[]>`
    SELECT kind, claim_id, commitment_id, event_id, ask_index, outcome FROM brief_items WHERE brief_id = ${input.briefId} AND n = ${input.n}`;
  if (!item) return { ok: false, reason: 'no_such_item', message: 'Unknown item. Nothing changed.' };
  if (item.outcome !== null) return { ok: false, reason: 'already_decided', message: `Already ${item.outcome}. Nothing changed.` };
  const want = input.action === 'handle' ? 'ask' : 'new_commitment';
  if (item.kind !== want) return { ok: false, reason: 'wrong_button', message: 'That button does not fit this item. Nothing changed.' };

  if (input.action === 'ok') {
    const out = await confirmClaims(sql, deps.gate, { claimIds: [item.claim_id as string], bulk: false, channel: input.channel,
      ref: input.briefId });
    const ok = out.confirmed[item.claim_id as string] !== undefined;
    await mark([input.n], ok ? 'confirmed' : 'skipped');
    return { ok: true, message: ok ? `Commitment ${input.n} confirmed.` : `Commitment ${input.n} could not be confirmed (it changed).` };
  }
  if (input.action === 'fix') {
    await rejectClaims(sql, deps.gate, { claimIds: [item.claim_id as string], channel: input.channel, ref: input.briefId });
    await sql`UPDATE commitments SET status = 'dropped' WHERE claim_id = ${item.claim_id} AND status IN ('open', 'overdue')`;
    await mark([input.n], 'rejected');
    return { ok: true, message: `Commitment ${input.n} dropped. Say it again in your own words to record the right one.` };
  }
  // handle: the owner's tap hands the ask that went to the brief to an inbound session of the main agent (D-327).
  await sql.begin(async (tx) => {
    await tx`UPDATE brief_items SET outcome = 'handled', decided_at = ${now}
             WHERE brief_id = ${input.briefId} AND n = ${input.n} AND outcome IS NULL`;
    await enqueueInbound(tx, item.event_id as string);
  });
  return { ok: true, message: `Ask ${input.n}: the main agent is on it.` };
}

/** A brief and its items, as the cockpit renders it (also after taps). */
export interface StoredBrief {
  id: string;
  text: string;
  renderedHash: string;
  synthetic: boolean;
  items: { n: number; kind: BriefItem['kind']; outcome: string | null }[];
}

export async function getBrief(sql: Db, briefId: string): Promise<StoredBrief | null> {
  const [b] = await sql<{ id: string; card_text: string; rendered_hash: Buffer; counts: JsonObject }[]>`
    SELECT id, card_text, rendered_hash, counts FROM briefs WHERE id = ${briefId}`;
  if (!b) return null;
  const items = await sql<{ n: number; kind: BriefItem['kind']; outcome: string | null }[]>`
    SELECT n, kind, outcome FROM brief_items WHERE brief_id = ${briefId} ORDER BY n`;
  return { id: b.id, text: b.card_text, renderedHash: b.rendered_hash.toString('hex'), synthetic: b.counts['synthetic'] === true, items };
}
