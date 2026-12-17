// The gate-owned attention settings (INTERFACE.md §11.4; issue #12): the seed (`sbrain sim seed`) and the owner's
// changes. A seed only fills what is absent, so re-seeding never undoes the owner's tuning. Every write is audited.
// Attention settings are just settings (INTERFACE v2): no tighten/loosen split, any owner channel may set any key
// (D-256).

import type { Db, Sql } from '../core/db.js';
import type { JsonValue } from '../core/hash.js';
import { audit } from './gateway.js';

/**
 * The attention keys (§11.4): what the notifier reads. `ask_actions` (D-258) is gone (D-318: no approval cards); a
 * row left stored is read by nothing. Plus `muted_conversations` (D-262): the
 * conversation keys orch stores but never triages (`sbrain route set <conversation> mute`). Plus `heartbeat_minutes` (D-281): the interval
 * between heartbeats, any positive number of minutes (default 45; D-322). `interrupt_cap` and `window_card_cap`
 * are gone (D-322: no interrupt or per-window card cap); a row left stored is read by nothing. `lane_budgets` (D-290) is gone (D-316: no spend cap); a row left
 * stored is read by nothing. `sender_quota` (D-189) is gone (D-321: no Q-read quota); migration 0027 deletes its row.
 * Plus `rollover_ratio` (D-345): how full an owner thread's context may get before its next turn starts a fresh session
 * from a part note (default 0.6): a quality trigger, not a budget. Plus `curator_time` (D-346): when the knowledge curator
 * runs each owner-local night, "HH:MM" (default 03:30). Plus `send_mode` (D-353): `"review"` (absent: review) puts every
 * message to a person on a card the owner sends, edits, redoes or drops (gate/review.ts); `"auto"` sends at once.
 * Plus `autonomy` (D-427): `"pull"` means agents act when the owner asks: no inbound session for an ask, no heartbeat
 * wake, no Q-read of other people's messages, and background sessions' notes are logged, not delivered (owner
 * attention, not a limit: an agent the owner starts works as before); absent or `"push"` is the behaviour before it.
 */
export const OWNER_SETTING_KEYS = ['time_zone', 'decision_windows', 'interrupt_senders', 'after_hours_ok', 'mode',
  'undated_followup', 'quiet_hours', 'brief_time',
  'muted_conversations', 'heartbeat_minutes', 'rollover_ratio', 'curator_time', 'send_mode', 'autonomy'] as const;
export type OwnerSettingKey = (typeof OWNER_SETTING_KEYS)[number];

/** Inserts the settings that are not set yet; returns the keys it wrote. Unknown keys are refused. */
export async function seedOwnerSettings(sql: Sql, settings: Readonly<Partial<Record<OwnerSettingKey, JsonValue>>>,
  actor = 'seed'): Promise<string[]> {
  const entries = Object.entries(settings);
  for (const [k] of entries) {
    if (!(OWNER_SETTING_KEYS as readonly string[]).includes(k)) throw new Error(`owner setting not allowed: ${k}`);
  }
  return sql.begin(async (tx) => {
    const written: string[] = [];
    for (const [key, value] of entries) {
      const rows = await tx`
        INSERT INTO owner_settings (key, value) VALUES (${key}, ${tx.json(value as JsonValue)})
        ON CONFLICT (key) DO NOTHING RETURNING key`;
      if (rows.length > 0) written.push(key);
    }
    if (written.length > 0) await audit(tx, { actor, event: 'owner_settings.seed', payload: { keys: written } });
    return written;
  });
}

export interface SetOwnerSettingInput {
  key: OwnerSettingKey;
  value: JsonValue;
  /** `owner:telegram`, `owner:cli`, `owner:web`. */
  actor: string;
  /** The channel the owner used (audited). */
  channel: 'telegram' | 'cli' | 'web';
}

export type SetOwnerSettingResult = { ok: true; previous: JsonValue | null } | { ok: false; reason: string };

/**
 * Writes one attention setting (the only write path for owner_settings besides the seed), audited with its old and
 * new value. Only the known attention keys are settable (a schema of what the notifier reads).
 */
export async function setOwnerSetting(sql: Sql, input: SetOwnerSettingInput): Promise<SetOwnerSettingResult> {
  if (!(OWNER_SETTING_KEYS as readonly string[]).includes(input.key)) return { ok: false, reason: 'key_not_allowed' };
  return sql.begin(async (tx) => {
    const [prev] = await tx<{ value: JsonValue }[]>`SELECT value FROM owner_settings WHERE key = ${input.key} FOR UPDATE`;
    await tx`
      INSERT INTO owner_settings (key, value, updated_at) VALUES (${input.key}, ${tx.json(input.value)}, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    await audit(tx, { actor: input.actor, event: 'owner_settings.set',
      payload: { key: input.key, channel: input.channel, from: prev?.value ?? null, to: input.value } });
    return { ok: true, previous: prev?.value ?? null };
  });
}

/** The current value of one setting, or null. */
export async function getOwnerSetting(sql: Sql, key: OwnerSettingKey): Promise<JsonValue | null> {
  const [r] = await sql<{ value: JsonValue }[]>`SELECT value FROM owner_settings WHERE key = ${key}`;
  return r?.value ?? null;
}

export type SendMode = 'review' | 'auto';
export const SEND_MODES: readonly SendMode[] = ['review', 'auto'];

/** The owner's send mode (D-353): `auto` only when set so; absent or anything else is `review`. */
export async function getSendMode(sql: Db): Promise<SendMode> {
  const [r] = await sql<{ value: JsonValue }[]>`SELECT value FROM owner_settings WHERE key = 'send_mode'`;
  return r?.value === 'auto' ? 'auto' : 'review';
}

export type Autonomy = 'pull' | 'push';

/** Who starts the agents (D-427): `pull` only when set exactly so; absent or anything else is `push`. */
export async function getAutonomy(sql: Db): Promise<Autonomy> {
  const [r] = await sql<{ value: JsonValue }[]>`SELECT value FROM owner_settings WHERE key = 'autonomy'`;
  return r?.value === 'pull' ? 'pull' : 'push';
}

/** Switches the send mode (`/send`, the web cockpit, `sbrain send-mode`): audited like every owner setting. */
export async function setSendMode(sql: Sql, mode: SendMode, channel: SetOwnerSettingInput['channel']): Promise<SetOwnerSettingResult> {
  return setOwnerSetting(sql, { key: 'send_mode', value: mode, actor: `owner:${channel}`, channel });
}
