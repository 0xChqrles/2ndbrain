// The notifier (M3, issue #27; INTERFACE.md §11.3, D-29, D-61; as built: D-184 to D-188). Deterministic, no model.
//
//   notify(input)        a new bot message: the policy decides its final tier, how it is delivered and when; the
//                        row is written (once per proposal / recap / claim / dedup key) and, when due now, delivered
//   deliverDue()         the tick (every outbox pass): rows whose time came are decided again and delivered; items a
//                        hold released together arrive as one stack (a header line, then each card)
//   decide(item, state)  the pure policy (below), property-tested in test/notifier.property.test.ts
//
// Every bot-originated Telegram message goes through here (C-18): recap and claim cards, system alerts, an agent's own
// message, the held-items stack and the daily brief.
// The only exemption is the cockpit's direct answer to an owner command or tap. An interrupt is granted by a
// structured rule (who the sender is, the resolved deadline, a system-critical flag set by code) or by an agent's own
// call (notify_owner urgent, D-322). No daily interrupt cap and no per-window card cap (D-322): the owner's modes,
// quiet hours and windows decide when, never whether.

import type { Db, Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import type { Logger } from '../core/log.js';
import type { Now } from '../core/clock.js';
import { crashPoint } from '../core/crash.js';
import { getAutonomy } from '../gate/settings.js';
import { addDays, DEFAULT_DECISION_WINDOWS, localParts, weekday, zonedTime } from './deadline.js';
import type { NotificationKind, Notifier, Tier } from './ports.js';

export type Mode = 'normal' | 'deep' | 'meeting' | 'off';
/** `collapsed` is only on rows from before D-322 (the per-window card cap); deliverDue releases them. */
export type Delivery = 'now' | 'window' | 'held' | 'collapsed' | 'brief' | 'log';

const MIN = 60_000;
const H = 3_600_000;

/** A held row whose hold has no known end (an owner conversation) is decided again this often. */
export const RECHECK_MS = MIN;

// ─────────────────────────────── the pure policy ───────────────────────────────

export interface PolicyItem {
  /**
   * What the producer suggests; the policy decides. An interrupt suggested by an agent (`byAgent`) is honoured; one
   * derived from inbound text (a proposal card's deadline or claimed urgency) needs a rule.
   */
  tier: Tier;
  /** The item is an agent's own message (kind `agent`): its tier is the agent's call (D-322). */
  byAgent: boolean;
  /** Set by code only: halt, budget halt, auth failure, backup failure. */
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
  /** The next decision window at or after now; null when no window is configured (decisions then go at once). */
  nextWindow: Date | null;
}

export interface Decision {
  tier: Tier;
  delivery: Delivery;
  /** When to deliver (`now`/`window`/`held`); for `brief` and `log`, the decision time. */
  at: Date;
  badges: string[];
  reason: string;
}

/** The interrupt rule (§11.3): structured facts, or an agent's own call. */
export function qualifiesInterrupt(item: PolicyItem, st: OwnerState, now: Date): string | null {
  if (item.systemCritical) return 'system_critical';
  if (item.byAgent) return 'agent';
  if (item.senderId !== null && st.interruptSenders.has(item.senderId) && item.deadline !== null
    && item.deadline.getTime() - now.getTime() < 4 * H) return 'interrupt_sender_deadline';
  return null;
}

/**
 * INTERFACE.md §11.3 `deliver()`, as a pure function of the item, the owner's state and the time:
 *   • silent → logged; owner-initiated → now;
 *   • interrupt with a rule (or from an agent) → now, unless `off` (held, except system-critical and after-hours-ok
 *     senders); without a rule → decide;
 *   • decide in deep/meeting whose respond_by − 1 h falls inside the block → pushed then (breaks through);
 *   • deep/meeting/off → held until the mode ends (never broken in `off`);
 *   • decide → the next window, early only if respond_by needs it;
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
      return out('interrupt', 'now', now, `interrupt:${rule}`);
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

export interface AttentionSettings {
  timeZone: string;
  windows: readonly string[];
  interruptSenders: ReadonlySet<string>;
  afterHoursOk: ReadonlySet<string>;
  /** The `mode` setting: `normal`, or a mode with an end set by `/focus` (or `off` with no end). */
  mode: { mode: Mode; until: Date | null };
  quiet: QuietHours | null;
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

export async function loadAttention(sql: Db, defaultTimeZone: string): Promise<AttentionSettings> {
  const rows = await sql<{ key: string; value: unknown }[]>`
    SELECT key, value FROM owner_settings WHERE key IN ('time_zone', 'decision_windows', 'interrupt_senders',
      'after_hours_ok', 'mode', 'quiet_hours')`;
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
  return { mode: m.mode, modeEnds: m.modeEnds, source: m.source, interruptSenders: a.interruptSenders, afterHoursOk: a.afterHoursOk,
    nextWindow: nextWindow(now, a.windows, a.timeZone) };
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
   * message (kind `agent`), is kept whole (the cockpit splits it into as many Telegram messages as it takes, D-319).
   * `session`: the agent session that wrote it (notify_owner), so a re-run of its activation is told; `items`: the
   * event ids a halt-stopped list names (D-327, D-328). Neither is shown.
   */
  body?: { what: string; why?: string; recommend?: string; text?: string; session?: string; items?: string[] } | null;
  /** Rows without a proposal, recap or claim are written once per (kind, dedupKey). */
  dedupKey?: string | null;
  /**
   * The Telegram forum topic it goes to (`notifications.topic`: an agent id, D-279); null: the cockpit decides (System
   * for system alerts, else the main agent's).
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
  reason: string | null;
}

/**
 * Pull mode (D-427): an agent's own note (kind `agent`) written by a background session is logged, not delivered. A
 * background session is a heartbeat wake, or an inbound session the owner did not start: one the owner started (a
 * brief ask they tapped Handle on, or a message that stopped a send they had asked for) reaches them as before. Notes
 * from owner turns, missions and their reports, and every other kind (system alerts, send failures, review cards,
 * recaps) are untouched. `n` is the notifications row.
 */
function backgroundNote(tx: Db) {
  return tx`n.kind = 'agent' AND EXISTS (
    SELECT 1 FROM runs r WHERE r.session_id::text = n.body->>'session'
      AND (r.trigger_kind = 'heartbeat'
        OR (r.trigger_kind = 'inbound'
          AND NOT EXISTS (SELECT 1 FROM brief_items b WHERE b.event_id = r.trigger_ref AND b.outcome = 'handled')
          AND NOT EXISTS (SELECT 1 FROM event_stages s WHERE s.event_id = r.trigger_ref AND s.stage = 'normalize'
                            AND jsonb_array_length(coalesce(s.result->'invalidated', '[]'::jsonb)) > 0))))`;
}

/**
 * In pull mode, the undelivered rows among `ids` written by a background session become `log` (a brief's too: it
 * would come back in the next brief); or, for deliverDue, every such row it would deliver by then (the rows it
 * selects, never the brief's, which keep `delivered_at` null for ever and would be scanned on every tick).
 */
async function logBackgroundNotes(tx: Db, which: { ids: string[] } | { dueBy: Date }): Promise<string[]> {
  if (await getAutonomy(tx) !== 'pull') return [];
  const rows = await tx<{ id: string }[]>`
    UPDATE notifications n SET delivery = 'log', reason = 'pull'
    WHERE n.delivered_at IS NULL
      AND ${'ids' in which ? tx`n.id = ANY(${which.ids}::uuid[]) AND n.delivery IN ('now', 'window', 'held', 'collapsed', 'brief')`
        : tx`n.deliver_at <= ${which.dueBy} AND n.delivery IN ('now', 'window', 'held', 'collapsed')`}
      AND ${backgroundNote(tx)}
    RETURNING n.id`;
  return rows.map((r) => r.id);
}

/** The notifier serializes its decisions (one row per key, the stack line written once) under one lock. */
const NOTIFIER_LOCK = 0x736e6f74; // 'snot'

const FIELD_MAX = 90;
const clip = (s: string | undefined): string | undefined => (s === undefined ? undefined : s.length > FIELD_MAX ? `${s.slice(0, FIELD_MAX - 1)}…` : s);

/**
 * Writes the notification (its policy decision included) and delivers it when it is due now. Idempotent per
 * proposal, recap, claim or dedup key: a second call returns the first row and delivers it if it is still due and
 * undelivered (a crash between the insert and the send).
 */
export async function notify(deps: NotifierDeps, input: NotifyInput): Promise<{ id: string; delivery: Delivery; tier: Tier; delivered: boolean } | null> {
  const now = deps.now();
  const insert = async (tx: Db): Promise<{ id: string; delivery: Delivery; tier: Tier; delivered_at: Date | null } | null> => {
    const a = await loadAttention(tx, deps.timeZone);
    const st = await loadOwnerState(tx, a, now);
    const d = decide({ tier: input.tier, byAgent: input.kind === 'agent', systemCritical: input.systemCritical === true,
      ownerInitiated: input.ownerInitiated === true,
      senderId: input.senderId ?? null, deadline: input.deadline ?? null, respondBy: input.respondBy ?? null, due: false }, st, now);
    const body = input.body ? { what: clip(input.body.what), ...(input.body.why ? { why: clip(input.body.why) } : {}),
      ...(input.body.recommend ? { recommend: clip(input.body.recommend) } : {}),
      ...(input.body.text ? { text: input.body.text } : {}), ...(input.body.session ? { session: input.body.session } : {}),
      ...(input.body.items ? { items: input.body.items } : {}) } as JsonObject : null;
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO notifications (proposal_id, recap_id, claim_id, kind, tier, suggested_tier, delivery, deliver_at, badges,
                                 reason, respond_by, sender_id, body, owner_initiated, system_critical, dedup_key, topic)
      VALUES (${input.proposalId ?? null}, ${input.recapId ?? null}, ${input.claimId ?? null}, ${input.kind}, ${d.tier},
              ${input.tier}, ${d.delivery}, ${d.at}, ${d.badges}::text[], ${`${d.reason}${st.source !== 'none' ? ` (${st.source})` : ''}`.slice(0, 120)},
              ${input.respondBy ?? null}, ${input.senderId ?? null}, ${body === null ? null : tx.json(body)},
              ${input.ownerInitiated === true}, ${input.systemCritical === true}, ${input.dedupKey ?? null}, ${input.topic ?? null})
      ON CONFLICT DO NOTHING RETURNING id`;
    return r ? { id: r.id, delivery: d.delivery, tier: d.tier, delivered_at: null } : await findExisting(tx, input);
  };
  const row = await deps.sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${NOTIFIER_LOCK})`;
    const r = await findExisting(tx, input) ?? await insert(tx);
    // Pull mode (D-427): a background session's note is logged instead (also one an earlier attempt left undelivered).
    if (r && input.kind === 'agent' && (await logBackgroundNotes(tx, { ids: [r.id] })).length > 0) return { ...r, delivery: 'log' as const };
    return r;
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
  const [n] = await deps.sql<{ id: string; kind: NotificationKind; tier: Tier; proposal_id: string | null }[]>`
    SELECT n.id, n.kind, n.tier, n.proposal_id FROM notifications n WHERE n.id = ${id}`;
  if (!n) return false;
  const r = await deps.notifier.deliver({ id: n.id, kind: n.kind, tier: n.tier, proposalId: n.proposal_id });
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
 * by one stack line. Rows collapsed by the per-window card cap before D-322 are released like a window's. Returns the
 * number of rows delivered.
 */
export async function deliverDue(deps: NotifierDeps, limit = 50): Promise<number> {
  const now = deps.now();
  const plan = await deps.sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${NOTIFIER_LOCK})`;
    // Pull mode (D-427): background sessions' notes that came due (or were written before the switch) are logged.
    const logged = await logBackgroundNotes(tx, { dueBy: now });
    if (logged.length > 0) deps.log?.info('notifications logged: pull mode', { count: logged.length });
    const rows = await tx<Row[]>`
      SELECT n.id, n.kind, n.tier, n.suggested_tier, n.delivery, n.deliver_at, n.delivered_at, n.proposal_id, n.recap_id,
             n.claim_id, n.sender_id, n.respond_by, n.owner_initiated, n.system_critical, n.reason
      FROM notifications n
      WHERE n.delivered_at IS NULL AND n.delivery IN ('now', 'window', 'held', 'collapsed') AND n.deliver_at <= ${now}
      ORDER BY n.deliver_at, n.id LIMIT ${limit}`;
    if (rows.length === 0) return { deliver: [] as string[], released: [] as string[], heldMode: null as string | null };
    const a = await loadAttention(tx, deps.timeZone);
    const st = await loadOwnerState(tx, a, now);
    const deliver: string[] = [];
    const released: string[] = [];
    for (const r of rows) {
      if (r.delivery === 'now') { deliver.push(r.id); continue; }
      const d = decide({ tier: r.suggested_tier ?? r.tier, byAgent: r.kind === 'agent', systemCritical: r.system_critical,
        ownerInitiated: r.owner_initiated,
        senderId: r.sender_id, deadline: null, respondBy: r.respond_by, due: true }, st, now);
      if (d.delivery === 'now') {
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
  return delivered;
}
