// The daily brief (M3, issue #28; INTERFACE.md §11.5, D-62, D-63; as built: D-190 to D-194). Deterministic: the
// selection is SQL and the wording a template (no model call, D-190). At most 12 lines, then buttons.
//
//   briefTick(deps)        orch's timer: once per owner-local day, at `brief_time` (default 08:30) or as soon as
//                          a focus, meeting or off span that covers it ends; builds the brief and hands it to the
//                          notifier (D-191)
//   buildBrief(deps)       selects and words today's brief and stores it (one per date, idempotent), with its
//                          numbered items; marks the brief-tier notifications it lists
//   sendBrief(deps, id)    the `brief` notification (dedup_key `brief:<id>`), delivered at once: the owner's own
//                          schedule, so owner-initiated for the policy; the hold was applied by briefTick (D-191)
//   briefTap(deps, …)      a button: [ok n] confirms an owner commitment the system recorded silently, [fix n]
//                          rejects it and drops the commitment, [handle n] opens a case for an ask that went to the
//                          brief, [Confirm k] bulk-confirms the listed bulk-confirmable claims (D-192)
//
// What it covers: everything not listed by an earlier brief (claims, asks), the open commitments due within a week
// or overdue (both sides), the pending decisions, and counts since the previous brief. Then the `Lanes:` line (step 4,
// plan B1, D-295): each Claude plan and codex account (binding window, utilization, reset or reserve) and the API lanes'
// spend this month against the cap (llmproxy/headroom.ts, the picker's own inputs and thresholds); omitted when nothing
// was observed, so replay and selftest output stay byte-stable. It replaces the health line's `plan <window> <n>%`.

import { createHash } from 'node:crypto';
import type { Db, Sql } from '../core/db.js';
import type { Now } from '../core/clock.js';
import type { JsonObject } from '../core/hash.js';
import type { Logger } from '../core/log.js';
import { lanesText, readHeadroom, type HeadroomConfig, type LaneHeadroom } from '../llmproxy/headroom.js';
import { bulkConfirmable, confirmClaims, rejectClaims } from '../gate/claims.js';
import type { GateDeps } from '../gate/gateway.js';
import { addDays, localParts, zonedTime } from './deadline.js';
import { enqueue } from './jobs.js';
import { effectiveMode, loadAttention, notify } from './notifier.js';
import type { Notifier } from './ports.js';

export const DEFAULT_BRIEF_TIME = '08:30';
/** §11.5: at most 12 lines (the buttons are not lines). */
export const BRIEF_MAX_LINES = 12;
/** Commitments due within this many days are listed [ASSUMPTION: a week, so Wed's brief shows Fri's]. */
export const DUE_HORIZON_DAYS = 7;
/** Asks older than this are no longer offered (an old implicit ask is not worth a [handle]) [ASSUMPTION]. */
export const ASK_MAX_AGE_DAYS = 7;
/** Items named per line before "+k more". */
const PER_LINE = 3;
/** Items with their own buttons per brief; the rest wait for the next one. */
const MAX_NEW_COMMITMENTS = 5;
const MAX_ASKS = 3;
const MAX_CONFIRMABLE = 10;
const LINE_MAX = 400;
const ITEM_TEXT_MAX = 70;

export interface BriefDeps {
  sql: Sql;
  gate: GateDeps;
  now: Now;
  notifier: Notifier;
  log?: Logger;
  /** The configured lanes and shed policy for the Lanes line (serve: the lane picker's); absent: the observed lanes. */
  lanes?: HeadroomConfig | null;
}

/** The brief's deps from orch's. */
export function briefDeps(d: { sql: Sql; gate: GateDeps; now: Now; steps: { notifier: Notifier }; log?: Logger;
  picker?: { pool: HeadroomConfig } | null }): BriefDeps {
  return { sql: d.sql, gate: d.gate, now: d.now, notifier: d.steps.notifier, ...(d.log ? { log: d.log } : {}),
    ...(d.picker ? { lanes: d.picker.pool } : {}) };
}

// ─────────────────────────────── content ───────────────────────────────

export interface BriefContent {
  /** Owner-local date, `YYYY-MM-DD`. */
  date: string;
  timeZone: string;
  now: Date;
  since: Date;
  synthetic: boolean;
  decisions: { proposalId: string; what: string; respondBy: Date | null }[];
  /** Open commitments, overdue first, then by due date; `follow` = an undated one whose follow-up is due. */
  dueMe: CommitmentLine[];
  dueThem: CommitmentLine[];
  newCommitments: { claimId: string; commitmentId: string | null; text: string; dueAt: Date | null }[];
  asks: { eventId: string; askIndex: number; who: string | null; text: string; reason: string }[];
  confirmable: { claimId: string; kind: string; text: string }[];
  /** How many of each list did not fit (they wait for the next brief). */
  more: { newCommitments: number; asks: number; confirmable: number };
  counts: {
    unrouted: number;
    /** Inbound messages stored but not read: their sender was over the Q-read quota (R9, D-189). */
    quota: number;
    /** Notifications the notifier routed to the brief (`delivery = 'brief'`), and what the first two were. */
    briefed: number;
    briefedWhat: string[];
    silent: number;
    capHit: number;
    events: number;
    failures: number;
    tokens: number;
    /** The last time a card or alert reached the owner (null: none since `since`). */
    lastNeeded: Date | null;
  };
  /** Each lane's headroom (llmproxy/headroom.ts); the Lanes line is omitted when none was observed. */
  lanes: LaneHeadroom[];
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
  /** The lanes the Lanes line reports (BriefDeps.lanes). */
  lanes?: HeadroomConfig | null;
}

const clip = (s: string, n = ITEM_TEXT_MAX): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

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

  const decisions = await sql<{ id: string; what: string; respond_by: Date | null; domain: string }[]>`
    SELECT p.id, p.what, p.respond_by, s.domain FROM proposals p JOIN sessions s ON s.id = p.session_id
    WHERE p.status = 'pending' ORDER BY p.respond_by NULLS LAST, p.created_at`;
  for (const d of decisions) domains.add(d.domain);

  const newCommitments = await sql<{ id: string; commitment_id: string | null; text: string; due_at: Date | null; domain: string }[]>`
    SELECT c.id, k.id AS commitment_id, c.text, k.due_at, c.domain FROM claims c LEFT JOIN commitments k ON k.claim_id = c.id
    WHERE c.kind = 'commitment' AND c.status = 'observed' AND c.origin = 'owner' AND upper_inf(c.recorded)
      AND coalesce(c.attrs->>'side', 'me') = 'me'
      AND NOT EXISTS (SELECT 1 FROM brief_items i WHERE i.claim_id = c.id)
    ORDER BY c.created_at, c.id`;
  const newIds = new Set(newCommitments.map((c) => c.commitment_id).filter((x): x is string => x !== null));

  const horizon = endOfLocalDay(now, tz, DUE_HORIZON_DAYS);
  const today = endOfLocalDay(now, tz);
  const open = await sql<{ id: string; side: 'me' | 'them'; text: string; due_at: Date | null; followup_at: Date | null;
    who: string | null; domain: string }[]>`
    SELECT k.id, k.side, k.text, k.due_at, k.followup_at, k.domain,
           coalesce(cp.name, (SELECT e.name FROM cases cs JOIN entities e ON e.id = cs.sender_id
                              WHERE cs.thread_key = k.thread_key AND k.thread_key IS NOT NULL ORDER BY cs.created_at LIMIT 1),
                    k.counterparty_text) AS who
    FROM commitments k LEFT JOIN entities cp ON cp.id = k.counterparty_id
    WHERE k.status IN ('open', 'overdue')
      AND ((k.due_at IS NOT NULL AND k.due_at < ${horizon}) OR (k.due_at IS NULL AND k.followup_at IS NOT NULL AND k.followup_at < ${today}))
    ORDER BY coalesce(k.due_at, k.followup_at), k.id`;
  const line = (k: (typeof open)[number]): CommitmentLine => ({ commitmentId: k.id, text: k.text, who: k.who, dueAt: k.due_at,
    overdue: k.due_at !== null && k.due_at.getTime() < now.getTime(), follow: k.due_at === null });
  const listed = open.filter((k) => !newIds.has(k.id));
  for (const k of listed) domains.add(k.domain);
  const byOverdue = (a: CommitmentLine, b: CommitmentLine): number => Number(b.overdue) - Number(a.overdue);
  const dueMe = listed.filter((k) => k.side === 'me').map(line).sort(byOverdue);
  const dueThem = listed.filter((k) => k.side === 'them').map(line).sort(byOverdue);

  const askAge = new Date(now.getTime() - ASK_MAX_AGE_DAYS * 86_400_000);
  const asks = await sql<{ event_id: string; ask_index: number; who: string | null; text: string | null; reason: string; domain: string }[]>`
    SELECT s.event_id, (a->>'index')::int AS ask_index, au.name AS who,
           s.result #>> ARRAY['output', 'asks', a->>'index', 'text'] AS text, a->>'reason' AS reason, e.domain
    FROM event_stages s JOIN events e ON e.id = s.event_id LEFT JOIN entities au ON au.id = e.author_id
    CROSS JOIN LATERAL jsonb_array_elements(coalesce(s.result->'asks', '[]'::jsonb)) a
    WHERE s.stage = 'qread' AND a->>'triage' = 'brief' AND e.occurred_at >= ${askAge}
      AND NOT EXISTS (SELECT 1 FROM brief_items i WHERE i.event_id = s.event_id AND i.ask_index = (a->>'index')::int)
    ORDER BY e.occurred_at, s.event_id, (a->>'index')::int`;

  const confirmable = (await sql<{ id: string; kind: string; origin: string; status: string; text: string; domain: string }[]>`
    SELECT c.id, c.kind, c.origin, c.status, c.text, c.domain FROM claims c
    WHERE upper_inf(c.recorded) AND c.status IN ('observed', 'inferred', 'proposed') AND c.origin = 'owner'
      AND c.kind IN ('decision', 'preference', 'question')
      AND NOT EXISTS (SELECT 1 FROM brief_items i WHERE i.claim_id = c.id)
    ORDER BY c.created_at, c.id`).filter(bulkConfirmable);

  const [c] = await sql<{ unrouted: number; quota: number; briefed: number; silent: number; cap_hit: number; events: number; failures: number;
    tokens: string; last_needed: Date | null }[]>`
    SELECT
      (SELECT count(*)::int FROM events e JOIN event_stages r ON r.event_id = e.id AND r.stage = 'route'
        WHERE e.direction = 'in' AND e.occurred_at >= ${m.since} AND r.result->>'next' = 'qread'
          AND r.result->>'project_id' IS NULL) AS unrouted,
      (SELECT count(*)::int FROM events e JOIN event_stages r ON r.event_id = e.id AND r.stage = 'route'
        WHERE e.occurred_at >= ${m.since} AND r.result->>'next' = 'sender_quota') AS quota,
      (SELECT count(*)::int FROM notifications WHERE delivery = 'brief' AND briefed_at IS NULL) AS briefed,
      (SELECT count(*)::int FROM notifications WHERE delivery = 'log' AND created_at >= ${m.sinceDb}
        AND coalesce(reason, '') NOT LIKE 'skipped:%') AS silent,
      (SELECT count(*)::int FROM notifications WHERE badges @> ARRAY['interrupt cap hit'] AND created_at >= ${m.sinceDb}) AS cap_hit,
      (SELECT count(*)::int FROM events WHERE occurred_at >= ${m.since} AND occurred_at <= ${now}) AS events,
      (SELECT count(*)::int FROM jobs WHERE status = 'failed' AND updated_at >= ${m.sinceDb}) AS failures,
      (SELECT coalesce(sum(tokens), 0)::text FROM ledger WHERE kind = 'settle' AND at >= ${m.sinceDb}) AS tokens,
      (SELECT max(delivered_at) FROM notifications WHERE delivered_at IS NOT NULL AND delivered_at >= ${m.since}
        AND kind IN ('proposal', 'system', 'consult_late')) AS last_needed`;
  const briefedWhat = (await sql<{ what: string | null }[]>`
    SELECT coalesce(n.body->>'what', p.what, n.kind) AS what FROM notifications n LEFT JOIN proposals p ON p.id = n.proposal_id
    WHERE n.delivery = 'brief' AND n.briefed_at IS NULL ORDER BY n.created_at, n.id LIMIT 2`).map((r) => clip(r.what ?? '', 50));
  // Plan windows reset on real time, like the picker's reads: the wall clock, not the dev sim clock.
  const lanes = await readHeadroom(sql, m.lanes ?? {});

  for (const x of [...newCommitments, ...asks, ...confirmable]) domains.add(x.domain);
  return {
    date: m.date, timeZone: tz, now, since: m.since,
    synthetic: domains.has('synthetic'),
    decisions: decisions.map((d) => ({ proposalId: d.id, what: d.what, respondBy: d.respond_by })),
    dueMe, dueThem,
    newCommitments: newCommitments.slice(0, MAX_NEW_COMMITMENTS).map((k) => ({ claimId: k.id, commitmentId: k.commitment_id, text: k.text,
      dueAt: k.due_at })),
    asks: asks.slice(0, MAX_ASKS).map((a) => ({ eventId: a.event_id, askIndex: a.ask_index, who: a.who, text: a.text ?? '(no text)',
      reason: a.reason })),
    confirmable: confirmable.slice(0, MAX_CONFIRMABLE).map((x) => ({ claimId: x.id, kind: x.kind, text: x.text })),
    more: { newCommitments: Math.max(0, newCommitments.length - MAX_NEW_COMMITMENTS), asks: Math.max(0, asks.length - MAX_ASKS),
      confirmable: Math.max(0, confirmable.length - MAX_CONFIRMABLE) },
    counts: { unrouted: c?.unrouted ?? 0, quota: c?.quota ?? 0, briefed: c?.briefed ?? 0, briefedWhat, silent: c?.silent ?? 0, capHit: c?.cap_hit ?? 0,
      events: c?.events ?? 0, failures: c?.failures ?? 0, tokens: Number(c?.tokens ?? 0),
      lastNeeded: c?.last_needed ?? null },
    lanes,
  };
}

// ─────────────────────────────── wording (a template, D-190) ───────────────────────────────

export interface BriefItem {
  n: number;
  kind: 'decision' | 'new_commitment' | 'ask' | 'confirmable';
  proposalId?: string;
  claimId?: string;
  commitmentId?: string | null;
  eventId?: string;
  askIndex?: number;
}

export interface RenderedBrief {
  text: string;
  items: BriefItem[];
}

const fmt = (tz: string, o: Intl.DateTimeFormatOptions): Intl.DateTimeFormat =>
  new Intl.DateTimeFormat('en-GB', { timeZone: tz, ...o });
export function dayLabel(at: Date, tz: string): string {
  return fmt(tz, { weekday: 'short', day: 'numeric', month: 'short' }).format(at).replace(',', '');
}
export function dayTime(at: Date, tz: string): string {
  return fmt(tz, { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at).replace(',', '');
}

function tokensLabel(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

const REASON: Readonly<Record<string, string>> = { unverified_sender: 'unverified sender', implicit: 'implicit',
  'addressee:owner_likely': 'probably for you', 'addressee:group': 'to the group', 'addressee:other': 'to someone else' };

/** Lists up to PER_LINE entries, then "+k more". */
function listed(parts: string[], extra = 0): string {
  const shown = parts.slice(0, PER_LINE);
  const more = parts.length - shown.length + extra;
  return `${shown.join('; ')}${more > 0 ? `; +${more} more` : ''}`;
}

/**
 * The brief's text and numbered items. Pure. Lines are omitted when empty; there are never more than 12. Items with
 * buttons are numbered `[n]` in the text, and the buttons say the same number.
 */
export function renderBrief(b: BriefContent): RenderedBrief {
  const tz = b.timeZone;
  const items: BriefItem[] = [];
  let n = 0;
  const lines: string[] = [`Brief · ${dayLabel(b.now, tz)}`];

  if (b.decisions.length > 0) {
    // Only the decisions the text shows are items (they carry no button); the rest wait on their own cards. Numbering
    // every pending card would overflow brief_items.n (1–99) with a large backlog.
    for (const d of b.decisions.slice(0, PER_LINE)) items.push({ n: ++n, kind: 'decision', proposalId: d.proposalId });
    lines.push(`Decide (${b.decisions.length}): ${listed(b.decisions.map((d) => `${clip(d.what)}${d.respondBy ? ` (by ${dayTime(d.respondBy, tz)})` : ''}`))}`);
  }
  const cline = (k: CommitmentLine): string => `${k.overdue ? 'OVERDUE ' : ''}${clip(k.text, 60)}${k.who ? ` (${k.who})` : ''}`
    + ` · ${k.follow ? 'follow up' : dayLabel(k.dueAt as Date, tz)}`;
  if (b.dueMe.length > 0) lines.push(`Due from you (${b.dueMe.length}): ${listed(b.dueMe.map(cline))}`);
  if (b.dueThem.length > 0) lines.push(`Waiting on them (${b.dueThem.length}): ${listed(b.dueThem.map(cline))}`);
  if (b.newCommitments.length > 0) {
    const parts = b.newCommitments.map((k) => {
      items.push({ n: ++n, kind: 'new_commitment', claimId: k.claimId, commitmentId: k.commitmentId });
      return `[${n}] ${clip(k.text, 60)} · ${k.dueAt ? dayLabel(k.dueAt, tz) : 'undated'}`;
    });
    lines.push(`New commitments you made (${b.newCommitments.length + b.more.newCommitments}): ${parts.join('; ')}`
      + `${b.more.newCommitments > 0 ? `; +${b.more.newCommitments} more next time` : ''}`);
  }
  if (b.asks.length > 0) {
    const parts = b.asks.map((a) => {
      items.push({ n: ++n, kind: 'ask', eventId: a.eventId, askIndex: a.askIndex });
      return `[${n}] ${a.who ?? 'someone'}: "${clip(a.text, 60)}" (${REASON[a.reason] ?? a.reason})`;
    });
    lines.push(`Asks that may be for you (${b.asks.length + b.more.asks}): ${parts.join('; ')}${b.more.asks > 0 ? `; +${b.more.asks} more next time` : ''}`);
  }
  if (b.confirmable.length > 0) {
    const parts = b.confirmable.map((c) => {
      items.push({ n: ++n, kind: 'confirmable', claimId: c.claimId });
      return `${c.kind}: ${clip(c.text, 50)}`;
    });
    lines.push(`To confirm (${b.confirmable.length}): ${listed(parts, b.more.confirmable)}`);
  }
  const c = b.counts;
  const also = [
    c.briefed > 0 ? `${c.briefed} held for the brief${c.briefedWhat.length > 0 ? ` (${c.briefedWhat.join('; ')}${c.briefed > c.briefedWhat.length ? '; …' : ''})` : ''}` : null,
    c.capHit > 0 ? `${c.capHit} over the interrupt cap` : null,
    c.silent > 0 ? `${c.silent} handled silently` : null,
    c.unrouted > 0 ? `${c.unrouted} unrouted` : null,
    c.quota > 0 ? `${c.quota} not read (sender over quota)` : null,
  ].filter((x): x is string => x !== null);
  if (also.length > 0) lines.push(`Also: ${also.join(' · ')}`);
  const lanes = lanesText(b.lanes, tz);
  if (lanes !== null) lines.push(`Lanes: ${lanes}`);
  const health = [`${c.events} event${c.events === 1 ? '' : 's'}`, `${c.failures} failure${c.failures === 1 ? '' : 's'}`,
    `${tokensLabel(c.tokens)} plan tokens`].join(', ');
  const head = b.decisions.length > 0 ? `${b.decisions.length} decision${b.decisions.length === 1 ? '' : 's'} waiting`
    : `Nothing needed you since ${dayTime(c.lastNeeded ?? b.since, tz)}`;
  lines.push(`${head} · ${health}`);
  const text = lines.slice(0, BRIEF_MAX_LINES).map((l) => (l.length > LINE_MAX ? `${l.slice(0, LINE_MAX - 1)}…` : l)).join('\n');
  return { text, items };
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
export async function buildBrief(deps: Pick<BriefDeps, 'sql' | 'gate' | 'now' | 'lanes'>): Promise<BuiltBrief> {
  const now = deps.now();
  return deps.sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${BRIEF_LOCK})`;
    const a = await loadAttention(tx, deps.gate.timeZone);
    const date = isoDate(now, a.timeZone);
    const [existing] = await tx<{ id: string; card_text: string }[]>`SELECT id, card_text FROM briefs WHERE local_date = ${date}::date`;
    if (existing) return { id: existing.id, created: false, text: existing.card_text };
    const m = { ...(await marks(tx, now, a.timeZone)), lanes: deps.lanes ?? null };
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
        INSERT INTO brief_items (brief_id, n, kind, proposal_id, claim_id, commitment_id, event_id, ask_index)
        VALUES (${row.id}, ${i.n}, ${i.kind}, ${i.proposalId ?? null}, ${i.claimId ?? null}, ${i.commitmentId ?? null},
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

function briefTimeOf(v: unknown): { h: number; m: number } {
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
  // handle: the owner's tap is what lets an ask that went to the brief open a case (askHandledFromBrief).
  await sql.begin(async (tx) => {
    await tx`UPDATE brief_items SET outcome = 'handled', decided_at = ${now}
             WHERE brief_id = ${input.briefId} AND n = ${input.n} AND outcome IS NULL`;
    await enqueue(tx, 'case.open', { event_id: item.event_id as string, ask: item.ask_index as number },
      { jobKey: `event:${item.event_id}:case:${item.ask_index}` });
  });
  return { ok: true, message: `Ask ${input.n}: a case is open; its card follows.` };
}

/** Whether the owner tapped [handle] on this ask in a brief: case.open then accepts an ask the triage sent there. */
export async function askHandledFromBrief(sql: Db, eventId: string, askIndex: number): Promise<boolean> {
  const [r] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM brief_items
    WHERE kind = 'ask' AND event_id = ${eventId} AND ask_index = ${askIndex} AND outcome = 'handled'`;
  return (r?.n ?? 0) > 0;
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
