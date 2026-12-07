// The notifier (M3, issue #27; INTERFACE.md §11.3, D-29, D-61; as built: D-184 to D-188). Deterministic, no model.
//
//   notify(input)        a new bot message: the policy decides its final tier, how it is delivered and when; the
//                        row is written (once per proposal / recap / claim / dedup key) and, when due now, delivered
//   deliverDue()         the tick (every outbox pass): rows whose time came are decided again and delivered; items a
//                        hold released together arrive as one stack (a header line, then each card); the per-window
//                        card cap's overflow becomes one summary line
//   decide(item, state)  the pure policy (below), property-tested in test/notifier.property.test.ts
//
// Every bot-originated Telegram message goes through here (C-18): proposal cards, recap and claim cards, system
// alerts, late consult replies, what auto actions did, the held-items stack, the collapse line, the daily brief and
// the paused-cases card.
// The only exemption is the cockpit's direct answer to an owner command or tap. Untrusted text can never buy an
// interrupt: the interrupt rules look at structured facts only (who the sender is, the resolved deadline, a
// system-critical flag set by code).

import type { Db, Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import type { Logger } from '../core/log.js';
import type { Now } from '../core/clock.js';
import { crashPoint } from '../core/crash.js';
import { addDays, DEFAULT_DECISION_WINDOWS, localParts, weekday, zonedTime } from './deadline.js';
import type { NotificationKind, Notifier, Tier } from './ports.js';

export type Mode = 'normal' | 'deep' | 'meeting' | 'off';
export type Delivery = 'now' | 'window' | 'held' | 'collapsed' | 'brief' | 'log';

const MIN = 60_000;
const H = 3_600_000;

/** Interrupts pushed per owner-local day before the rest are downgraded to decide (§11.3) [ASSUMPTION: 3]. */
export const DEFAULT_INTERRUPT_CAP = 3;
/** Decision cards per window before the rest collapse into one line (SEC-08) [ASSUMPTION: 7]. */
export const DEFAULT_WINDOW_CARD_CAP = 7;
/** A held row whose hold has no known end (an owner conversation) is decided again this often. */
export const RECHECK_MS = MIN;

// ─────────────────────────────── the pure policy ───────────────────────────────

export interface PolicyItem {
  /** What the producer suggests; the policy decides (an LLM-suggested interrupt without a rule is a decision). */
  tier: Tier;
  /** Set by code only: halt, budget halt, auth failure, backup or audit-verify failure. */
  systemCritical: boolean;
  /** An item the owner's own action produced just now (the recap of a conversation they ended). */
  ownerInitiated: boolean;
  /** The sender, as a person entity id (never a name from text). */
  senderId: string | null;
  /** The ask's resolved deadline (deadline.ts), for the interrupt-sender rule. */
  deadline: Date | null;
  respondBy: Date | null;
  /** Decided again at its delivery time (a window came, a hold ended): the window rule is already met. */
  due: boolean;
}

export interface OwnerState {
  mode: Mode;
  /** When the current mode ends; null when unknown (an owner conversation): such holds are re-decided every minute. */
  modeEnds: Date | null;
  interruptSenders: ReadonlySet<string>;
  afterHoursOk: ReadonlySet<string>;
  interruptsToday: number;
  interruptCap: number;
  /** The next decision window at or after now; null when no window is configured (decisions then go at once). */
  nextWindow: Date | null;
  /** Decision cards already batched to `nextWindow`. */
  windowCount: number;
  windowCap: number;
}

export interface Decision {
  tier: Tier;
  delivery: Delivery;
  /** When to deliver (`now`/`window`/`held`/`collapsed`); for `brief` and `log`, the decision time. */
  at: Date;
  badges: string[];
  reason: string;
}

export const CAP_BADGE = 'interrupt cap hit';

/** The interrupt rule (§11.3): structured facts only. */
export function qualifiesInterrupt(item: PolicyItem, st: OwnerState, now: Date): string | null {
  if (item.systemCritical) return 'system_critical';
  if (item.senderId !== null && st.interruptSenders.has(item.senderId) && item.deadline !== null
    && item.deadline.getTime() - now.getTime() < 4 * H) return 'interrupt_sender_deadline';
  return null;
}

/**
 * INTERFACE.md §11.3 `deliver()`, as a pure function of the item, the owner's state and the time:
 *   • silent → logged; owner-initiated → now;
 *   • interrupt with a rule → now, unless `off` (held, except system-critical and after-hours-ok senders) or the
 *     day's cap is reached (downgraded to decide with a badge); without a rule → decide;
 *   • decide in deep/meeting whose respond_by − 1 h falls inside the block → pushed then (breaks through);
 *   • deep/meeting/off → held until the mode ends (never broken in `off`);
 *   • decide → the next window, early only if respond_by needs it; over the window's cap → collapsed;
 *   • brief → the next daily brief.
 */
export function decide(item: PolicyItem, st: OwnerState, now: Date): Decision {
  const badges: string[] = [];
  const out = (tier: Tier, delivery: Delivery, at: Date, reason: string): Decision => {
    // A timed delivery whose time has come is a delivery now.
    const timed = delivery === 'window' || delivery === 'held';
    return timed && at.getTime() <= now.getTime()
      ? { tier, delivery: 'now', at: now, badges, reason }
      : { tier, delivery, at, badges, reason };
  };
  if (item.tier === 'silent') return out('silent', 'log', now, 'silent');
  if (item.ownerInitiated) return out(item.tier === 'brief' ? 'brief' : 'decide', item.tier === 'brief' ? 'brief' : 'now', now, 'owner_initiated');

  const holding = st.mode === 'deep' || st.mode === 'meeting' || st.mode === 'off';
  const holdUntil = st.modeEnds ?? new Date(now.getTime() + RECHECK_MS);
  let tier: Tier = item.tier;
  if (tier === 'interrupt') {
    const rule = qualifiesInterrupt(item, st, now);
    if (rule !== null) {
      const afterHours = item.systemCritical || (item.senderId !== null && st.afterHoursOk.has(item.senderId));
      if (st.mode === 'off' && !afterHours) return out('interrupt', 'held', holdUntil, 'held:off');
      if (st.interruptsToday >= st.interruptCap) badges.push(CAP_BADGE);
      else return out('interrupt', 'now', now, `interrupt:${rule}`);
    }
    tier = 'decide';
  }
  if (tier === 'decide') {
    if ((st.mode === 'deep' || st.mode === 'meeting') && item.respondBy !== null
      && item.respondBy.getTime() - H <= holdUntil.getTime()) {
      return out('decide', 'held', new Date(Math.max(now.getTime(), item.respondBy.getTime() - H)), 'respond_by_breaks_through');
    }
    if (holding) return out('decide', 'held', holdUntil, `held:${st.mode}`);
    if (item.due || st.nextWindow === null) return out('decide', 'now', now, item.due ? 'window_reached' : 'no_windows');
    const w = st.nextWindow;
    if (item.respondBy !== null && item.respondBy.getTime() < w.getTime() + 30 * MIN) return out('decide', 'now', now, 'respond_by_before_window');
    if (st.windowCount >= st.windowCap) return { tier: 'decide', delivery: 'collapsed', at: w, badges, reason: 'window_cap' };
    return out('decide', 'window', w, 'window');
  }
  return out('brief', 'brief', now, 'brief');
}

// ─────────────────────────────── owner state (read side) ───────────────────────────────

export interface QuietHours {
  /** Owner-local "HH:MM"; with `end`, a daily off span (it may cross midnight). */
  start?: string;
  end?: string;
  /** Saturday and Sunday are off all day. */
  weekends?: boolean;
}

function hm(s: string | undefined): { h: number; m: number } | null {
  const m = /^(\d{2}):(\d{2})$/.exec(s ?? '');
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h <= 23 && mi <= 59 ? { h, m: mi } : null;
}

/** Whether `at` falls in the static off schedule. */
export function inQuietHours(at: Date, q: QuietHours, tz: string): boolean {
  const l = localParts(at, tz);
  const wd = weekday(l);
  if (q.weekends === true && (wd === 0 || wd === 6)) return true;
  const s = hm(q.start);
  const e = hm(q.end);
  if (!s || !e) return false;
  const t = l.h * 60 + l.mi;
  const a = s.h * 60 + s.m;
  const b = e.h * 60 + e.m;
  return a <= b ? t >= a && t < b : t >= a || t < b;
}

/** The end of the off span `at` is in (the first instant after it that is not off), or null when `at` is not off. */
export function quietUntil(at: Date, q: QuietHours, tz: string): Date | null {
  if (!inQuietHours(at, q, tz)) return null;
  const l = localParts(at, tz);
  const e = hm(q.end) ?? { h: 0, m: 0 };
  // The candidates (each day's end time and midnight), earliest first: the first that is not quiet ends the span.
  const candidates: Date[] = [];
  for (let k = 0; k <= 8; k++) {
    const day = addDays({ y: l.y, m: l.m, d: l.d }, k);
    candidates.push(zonedTime(day, e.h, e.m, tz), zonedTime(day, 0, 0, tz));
  }
  candidates.sort((a, b) => a.getTime() - b.getTime());
  return candidates.find((c) => c.getTime() > at.getTime() && !inQuietHours(c, q, tz)) ?? null;
}

/** The first decision window at or after `at` (owner-local "HH:MM"), or null when none is configured. */
export function nextWindow(at: Date, windows: readonly string[], tz: string): Date | null {
  const hms = windows.map(hm).filter((w): w is { h: number; m: number } => w !== null);
  if (hms.length === 0) return null;
  const l = localParts(at, tz);
  let best: Date | null = null;
  for (let k = 0; k <= 7 && best === null; k++) {
    const day = addDays({ y: l.y, m: l.m, d: l.d }, k);
    for (const w of hms) {
      const t = zonedTime(day, w.h, w.m, tz);
      if (t.getTime() >= at.getTime() && (best === null || t < best)) best = t;
    }
  }
  return best;
}

/** The start of the owner-local day `at` is in. */
export function localDayStart(at: Date, tz: string): Date {
  const l = localParts(at, tz);
  return zonedTime({ y: l.y, m: l.m, d: l.d }, 0, 0, tz);
}

export interface AttentionSettings {
  timeZone: string;
  windows: readonly string[];
  interruptSenders: ReadonlySet<string>;
  afterHoursOk: ReadonlySet<string>;
  /** The `mode` setting: `normal`, or a mode with an end set by `/focus` (or `off` with no end). */
  mode: { mode: Mode; until: Date | null };
  quiet: QuietHours | null;
  interruptCap: number;
  windowCap: number;
}

async function handlesToIds(sql: Db, v: unknown): Promise<Set<string>> {
  const handles = Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
  if (handles.length === 0) return new Set();
  const rows = await sql<{ entity_id: string }[]>`
    SELECT entity_id FROM entity_aliases WHERE alias_kind = 'person' AND value = ANY(${handles}::text[])`;
  return new Set(rows.map((r) => r.entity_id));
}

export function parseModeSetting(v: unknown): { mode: Mode; until: Date | null } {
  const isMode = (m: unknown): m is Mode => m === 'normal' || m === 'deep' || m === 'meeting' || m === 'off';
  if (isMode(v)) return { mode: v, until: null };
  if (v !== null && typeof v === 'object' && isMode((v as { mode?: unknown }).mode)) {
    const u = (v as { until?: unknown }).until;
    const until = typeof u === 'string' && !Number.isNaN(Date.parse(u)) ? new Date(u) : null;
    return { mode: (v as { mode: Mode }).mode, until };
  }
  return { mode: 'normal', until: null };
}

export function parseQuietHours(v: unknown): QuietHours | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const q: QuietHours = {};
  if (typeof o['start'] === 'string' && hm(o['start'])) q.start = o['start'];
  if (typeof o['end'] === 'string' && hm(o['end'])) q.end = o['end'];
  if (o['weekends'] === true) q.weekends = true;
  return (q.start && q.end) || q.weekends ? q : null;
}

const posInt = (v: unknown, d: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100 ? v : d);

export async function loadAttention(sql: Db, defaultTimeZone: string): Promise<AttentionSettings> {
  const rows = await sql<{ key: string; value: unknown }[]>`
    SELECT key, value FROM owner_settings WHERE key IN ('time_zone', 'decision_windows', 'interrupt_senders',
      'after_hours_ok', 'mode', 'quiet_hours', 'interrupt_cap', 'window_card_cap')`;
  const get = (k: string): unknown => rows.find((r) => r.key === k)?.value;
  const tz = get('time_zone');
  const windows = get('decision_windows');
  let timeZone = defaultTimeZone;
  if (typeof tz === 'string') {
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz });
      timeZone = tz;
    } catch { /* keep the default */ }
  }
  return {
    timeZone,
    windows: Array.isArray(windows) && windows.every((w) => typeof w === 'string') ? (windows as string[]) : DEFAULT_DECISION_WINDOWS,
    interruptSenders: await handlesToIds(sql, get('interrupt_senders')),
    afterHoursOk: await handlesToIds(sql, get('after_hours_ok')),
    mode: parseModeSetting(get('mode')),
    quiet: parseQuietHours(get('quiet_hours')),
    interruptCap: posInt(get('interrupt_cap'), DEFAULT_INTERRUPT_CAP),
    windowCap: posInt(get('window_card_cap'), DEFAULT_WINDOW_CARD_CAP),
  };
}

/**
 * How long an open owner session holds the owner's notifications (the implicit `deep`). Sessions have no expiry
 * (D-317), so a `sbrain chat` that died without closing its session must not hold them for ever: this bounds the
 * hold only (an owner-attention setting, kept), never the session or the agent's work.
 */
export const OWNER_PRESENCE_HOLD_MS = 8 * 3_600_000;

/**
 * An owner conversation in progress (`sbrain chat`, `sbrain attach`, a cockpit thread): an open owner session from
 * the CLI or the app, opened less than OWNER_PRESENCE_HOLD_MS ago. It sets an implicit `deep` for everything else
 * until it ends (§11.3).
 */
async function ownerConversationActive(sql: Db, now: Date): Promise<boolean> {
  const [r] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM sessions
    WHERE priority = 'owner' AND origin_channel IN ('cli', 'web') AND closed_at IS NULL AND revoked_at IS NULL
      AND created_at > ${new Date(now.getTime() - OWNER_PRESENCE_HOLD_MS)}`;
  return (r?.n ?? 0) > 0;
}

/** The effective mode now: an explicit `off` or quiet hours > a focus/meeting setting > an owner conversation > normal. */
export async function effectiveMode(sql: Db, a: AttentionSettings, now: Date): Promise<{ mode: Mode; modeEnds: Date | null; source: string }> {
  const set = a.mode;
  const setActive = set.mode !== 'normal' && (set.until === null || set.until.getTime() > now.getTime());
  if (setActive && set.mode === 'off') return { mode: 'off', modeEnds: set.until, source: 'setting' };
  const quiet = a.quiet ? quietUntil(now, a.quiet, a.timeZone) : null;
  if (quiet !== null) return { mode: 'off', modeEnds: quiet, source: 'quiet_hours' };
  if (setActive) return { mode: set.mode, modeEnds: set.until, source: 'setting' };
  if (await ownerConversationActive(sql, now)) return { mode: 'deep', modeEnds: null, source: 'conversation' };
  return { mode: 'normal', modeEnds: null, source: 'none' };
}

export async function loadOwnerState(sql: Db, a: AttentionSettings, now: Date): Promise<OwnerState & { source: string }> {
  const m = await effectiveMode(sql, a, now);
  const w = nextWindow(now, a.windows, a.timeZone);
  const dayStart = localDayStart(now, a.timeZone);
  const [c] = await sql<{ interrupts: number; in_window: number }[]>`
    SELECT (SELECT count(*)::int FROM notifications WHERE tier = 'interrupt' AND delivery = 'now'
              AND deliver_at >= ${dayStart} AND deliver_at <= ${now}) AS interrupts,
           (SELECT count(*)::int FROM notifications WHERE tier = 'decide' AND delivery = 'window'
              AND deliver_at = ${w}) AS in_window`;
  return { mode: m.mode, modeEnds: m.modeEnds, source: m.source, interruptSenders: a.interruptSenders, afterHoursOk: a.afterHoursOk,
    interruptsToday: c?.interrupts ?? 0, interruptCap: a.interruptCap, nextWindow: w, windowCount: w === null ? 0 : c?.in_window ?? 0,
    windowCap: a.windowCap };
}

// ─────────────────────────────── notify / deliverDue ───────────────────────────────

export interface NotifierDeps {
  sql: Sql;
  now: Now;
  notifier: Notifier;
  /** The gate's time zone, used when the owner setting is missing. */
  timeZone: string;
  log?: Logger;
}

export interface NotifyInput {
  kind: NotificationKind;
  tier: Tier;
  proposalId?: string | null;
  recapId?: string | null;
  claimId?: string | null;
  senderId?: string | null;
  deadline?: Date | null;
  respondBy?: Date | null;
  systemCritical?: boolean;
  ownerInitiated?: boolean;
  /**
   * Plain notifications: what happened, why it matters, what to do (≤ 90 chars each, §11.2); `text`, an agent's own
   * message (kind `agent`), is kept whole up to TEXT_MAX.
   */
  body?: { what: string; why?: string; recommend?: string; text?: string } | null;
  /** Rows without a proposal, recap or claim are written once per (kind, dedupKey). */
  dedupKey?: string | null;
  /**
   * The Telegram forum topic it goes to (`notifications.topic`: an agent id, D-279); null: the cockpit decides (System
   * for system alerts, else the CoS).
   */
  topic?: string | null;
}

interface Row {
  id: string;
  kind: NotificationKind;
  tier: Tier;
  suggested_tier: Tier | null;
  delivery: Delivery;
  deliver_at: Date | null;
  delivered_at: Date | null;
  proposal_id: string | null;
  recap_id: string | null;
  claim_id: string | null;
  sender_id: string | null;
  respond_by: Date | null;
  owner_initiated: boolean;
  system_critical: boolean;
  deadline: Date | null;
  reason: string | null;
}

/** The notifier serializes its decisions: the window and interrupt counts are read and written under one lock. */
const NOTIFIER_LOCK = 0x736e6f74; // 'snot'

const FIELD_MAX = 90;
/** An agent's message to the owner (`notify_owner`): a Telegram message's worth, with room for the header lines. */
export const TEXT_MAX = 3500;
const clip = (s: string | undefined): string | undefined => (s === undefined ? undefined : s.length > FIELD_MAX ? `${s.slice(0, FIELD_MAX - 1)}…` : s);

/**
 * Writes the notification (its policy decision included) and delivers it when it is due now. Idempotent per
 * proposal, recap, claim or dedup key: a second call returns the first row and delivers it if it is still due and
 * undelivered (a crash between the insert and the send).
 */
export async function notify(deps: NotifierDeps, input: NotifyInput): Promise<{ id: string; delivery: Delivery; tier: Tier; delivered: boolean } | null> {
  const now = deps.now();
  const row = await deps.sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${NOTIFIER_LOCK})`;
    const existing = await findExisting(tx, input);
    if (existing) return existing;
    const a = await loadAttention(tx, deps.timeZone);
    const st = await loadOwnerState(tx, a, now);
    const d = decide({ tier: input.tier, systemCritical: input.systemCritical === true, ownerInitiated: input.ownerInitiated === true,
      senderId: input.senderId ?? null, deadline: input.deadline ?? null, respondBy: input.respondBy ?? null, due: false }, st, now);
    const body = input.body ? { what: clip(input.body.what), ...(input.body.why ? { why: clip(input.body.why) } : {}),
      ...(input.body.recommend ? { recommend: clip(input.body.recommend) } : {}),
      ...(input.body.text ? { text: input.body.text.slice(0, TEXT_MAX) } : {}) } as JsonObject : null;
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO notifications (proposal_id, recap_id, claim_id, kind, tier, suggested_tier, delivery, deliver_at, badges,
                                 reason, respond_by, sender_id, body, owner_initiated, system_critical, dedup_key, topic)
      VALUES (${input.proposalId ?? null}, ${input.recapId ?? null}, ${input.claimId ?? null}, ${input.kind}, ${d.tier},
              ${input.tier}, ${d.delivery}, ${d.at}, ${d.badges}::text[], ${`${d.reason}${st.source !== 'none' ? ` (${st.source})` : ''}`.slice(0, 120)},
              ${input.respondBy ?? null}, ${input.senderId ?? null}, ${body === null ? null : tx.json(body)},
              ${input.ownerInitiated === true}, ${input.systemCritical === true}, ${input.dedupKey ?? null}, ${input.topic ?? null})
      ON CONFLICT DO NOTHING RETURNING id`;
    return r ? { id: r.id, delivery: d.delivery, tier: d.tier, delivered_at: null as Date | null } : await findExisting(tx, input);
  });
  if (!row) return null;
  crashPoint('orch.notifier.after_write'); // restart: the caller's re-run finds this row (findExisting), never a second one
  if (row.delivery !== 'now' || row.delivered_at !== null) return { id: row.id, delivery: row.delivery, tier: row.tier, delivered: row.delivered_at !== null };
  const sent = await send(deps, row.id);
  return { id: row.id, delivery: row.delivery, tier: row.tier, delivered: sent };
}

async function findExisting(tx: Db, input: NotifyInput): Promise<{ id: string; delivery: Delivery; tier: Tier; delivered_at: Date | null } | null> {
  const key = input.proposalId ? tx`proposal_id = ${input.proposalId}` : input.recapId ? tx`recap_id = ${input.recapId}`
    : input.claimId ? tx`claim_id = ${input.claimId}` : input.dedupKey ? tx`dedup_key = ${input.dedupKey}` : null;
  if (key === null) return null;
  const [r] = await tx<{ id: string; delivery: Delivery; tier: Tier; delivered_at: Date | null }[]>`
    SELECT id, delivery, tier, delivered_at FROM notifications WHERE kind = ${input.kind} AND ${key}`;
  return r ?? null;
}

/** The notifier's deps from orch's. */
export function notifierDeps(d: { sql: Sql; now: Now; gate: { timeZone: string }; steps: { notifier: Notifier }; log?: Logger })
  : NotifierDeps {
  return { sql: d.sql, now: d.now, notifier: d.steps.notifier, timeZone: d.gate.timeZone, ...(d.log ? { log: d.log } : {}) };
}

/** Delivers a row the policy already decided is due now (a crash re-run, a recap written with its thread close). */
export async function deliverRow(deps: NotifierDeps, id: string): Promise<boolean> {
  return send(deps, id);
}

/** Hands one row to the cockpit; a row the cockpit can't deliver any more (its card died) becomes `log`. */
async function send(deps: NotifierDeps, id: string): Promise<boolean> {
  const [n] = await deps.sql<{ id: string; kind: NotificationKind; tier: Tier; proposal_id: string | null; case_id: string | null }[]>`
    SELECT n.id, n.kind, n.tier, n.proposal_id, p.case_id FROM notifications n LEFT JOIN proposals p ON p.id = n.proposal_id
    WHERE n.id = ${id}`;
  if (!n) return false;
  const r = await deps.notifier.deliver({ id: n.id, kind: n.kind, tier: n.tier, proposalId: n.proposal_id, caseId: n.case_id });
  if (r.status === 'skipped') {
    await deps.sql`UPDATE notifications SET delivery = 'log', reason = left(${`skipped:${r.reason}`}, 120)
      WHERE id = ${id} AND delivered_at IS NULL`;
    deps.log?.info('notification not delivered', { notification: id, reason: r.reason });
    return false;
  }
  return r.status === 'sent';
}

/**
 * The due-delivery tick. Rows whose window came or whose hold ended are decided again (the mode may have changed,
 * the respond_by may now break through) and delivered; two or more released from a hold at once are introduced
 * by one stack line. The per-window cap's overflow, once its window comes, becomes one summary line. Returns the
 * number of rows delivered.
 */
export async function deliverDue(deps: NotifierDeps, limit = 50): Promise<number> {
  const now = deps.now();
  const plan = await deps.sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${NOTIFIER_LOCK})`;
    // A card that died while it waited (decided elsewhere, invalidated, superseded, expired) is logged, not released:
    // it would only be skipped by the cockpit, and it must not count in a stack line.
    await tx`
      UPDATE notifications n SET delivery = 'log', reason = left('skipped:proposal_' || p.status, 120)
      FROM proposals p
      WHERE p.id = n.proposal_id AND n.kind = 'proposal' AND p.status <> 'pending' AND n.delivered_at IS NULL
        AND n.delivery IN ('window', 'held', 'collapsed') AND n.deliver_at <= ${now}`;
    const rows = await tx<Row[]>`
      SELECT n.id, n.kind, n.tier, n.suggested_tier, n.delivery, n.deliver_at, n.delivered_at, n.proposal_id, n.recap_id,
             n.claim_id, n.sender_id, n.respond_by, n.owner_initiated, n.system_critical, n.reason, c.deadline
      FROM notifications n LEFT JOIN proposals p ON p.id = n.proposal_id LEFT JOIN cases c ON c.id = p.case_id
      WHERE n.delivered_at IS NULL AND n.delivery IN ('now', 'window', 'held') AND n.deliver_at <= ${now}
      ORDER BY n.deliver_at, n.id LIMIT ${limit}`;
    if (rows.length === 0) return { deliver: [] as string[], released: [] as string[], heldMode: null as string | null };
    const a = await loadAttention(tx, deps.timeZone);
    const st = await loadOwnerState(tx, a, now);
    const deliver: string[] = [];
    const released: string[] = [];
    for (const r of rows) {
      if (r.delivery === 'now') { deliver.push(r.id); continue; }
      const d = decide({ tier: r.suggested_tier ?? r.tier, systemCritical: r.system_critical, ownerInitiated: r.owner_initiated,
        senderId: r.sender_id, deadline: r.deadline, respondBy: r.respond_by, due: true }, st, now);
      if (d.delivery === 'now') {
        if (d.tier === 'interrupt') st.interruptsToday++;
        await tx`UPDATE notifications SET tier = ${d.tier}, delivery = 'now', deliver_at = ${now},
                   badges = coalesce((SELECT array_agg(DISTINCT b) FROM unnest(badges || ${d.badges}::text[]) b), '{}'),
                   reason = left(${`${d.reason}; was ${r.reason ?? r.delivery}`}, 120) WHERE id = ${r.id}`;
        deliver.push(r.id);
        if (r.delivery === 'held' && !(r.reason ?? '').startsWith('respond_by')) released.push(r.id);
      } else {
        // Still held (the mode was extended) or moved: keep it, with its new time.
        await tx`UPDATE notifications SET tier = ${d.tier}, delivery = ${d.delivery}, deliver_at = ${d.at},
                   reason = left(${`${d.reason} (${st.source})`}, 120) WHERE id = ${r.id}`;
      }
    }
    const heldMode = rows.find((r) => released.includes(r.id))?.reason?.replace(/^held:(\w+).*$/, '$1') ?? null;
    return { deliver, released, heldMode };
  });
  // Released from its window or hold (`delivery = 'now'`, committed) and not yet sent: the next tick delivers it.
  if (plan.deliver.length > 0) crashPoint('orch.notifier.release.after_decide');

  let delivered = 0;
  if (plan.released.length >= 2) {
    const what = `${plan.released.length} items held during ${plan.heldMode === 'off' ? 'off hours' : plan.heldMode === 'meeting' ? 'a meeting' : 'focus'}`;
    const header = await notify(deps, { kind: 'stack', tier: 'decide', ownerInitiated: true, dedupKey: `stack:${plan.released[0]}`,
      body: { what, why: 'They follow, oldest first.' } });
    if (header) await deps.sql`UPDATE notifications SET stack_id = ${header.id} WHERE id = ANY(${plan.released}::uuid[])`;
  }
  for (const id of plan.deliver) {
    try {
      if (await send(deps, id)) delivered++;
    } catch (err) {
      // Left undelivered and due: the next tick tries again.
      deps.log?.warn('delivery failed', { notification: id, error: err instanceof Error ? err.name : 'Error' });
    }
  }
  delivered += await summarizeCollapsed(deps, now);
  return delivered;
}

/** The per-window cap's overflow (SEC-08): once its window comes, one line says how many more and from whom. */
async function summarizeCollapsed(deps: NotifierDeps, now: Date): Promise<number> {
  const groups = await deps.sql<{ at: Date; ids: string[]; senders: string[] }[]>`
    SELECT n.deliver_at AS at, array_agg(n.id ORDER BY n.id)::text[] AS ids,
           array_agg(coalesce(e.name, 'unknown sender') ORDER BY n.id)::text[] AS senders
    FROM notifications n LEFT JOIN entities e ON e.id = n.sender_id
    WHERE n.delivery = 'collapsed' AND n.collapsed_into IS NULL AND n.deliver_at <= ${now}
    GROUP BY n.deliver_at ORDER BY n.deliver_at`;
  let n = 0;
  for (const g of groups) {
    const counts = new Map<string, number>();
    for (const s of g.senders) counts.set(s, (counts.get(s) ?? 0) + 1);
    const from = [...counts].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([s, k]) => `${s} (${k})`).join(', ');
    const line = await notify(deps, { kind: 'collapse', tier: 'decide', ownerInitiated: true, dedupKey: `collapse:${g.at.toISOString()}`,
      body: { what: `${g.ids.length} more decision card${g.ids.length === 1 ? '' : 's'} this window, from ${from}`,
        why: 'Over the per-window card cap.', recommend: 'Open them in the cockpit or with sbrain status.' } });
    if (!line) continue;
    await deps.sql`UPDATE notifications SET collapsed_into = ${line.id} WHERE id = ANY(${g.ids}::uuid[])`;
    if (line.delivered) n++;
  }
  return n;
}
