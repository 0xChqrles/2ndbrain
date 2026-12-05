// The gate-owned attention settings (INTERFACE.md §11.4; issue #12): the seed (`sbrain sim seed`) and the owner's
// changes. A seed only fills what is absent, so re-seeding never undoes the owner's tuning. Every write is audited.
// Attention settings are just settings (INTERFACE v2): no tighten/loosen split, any owner channel may set any key
// (D-256).

import type { Sql } from '../core/db.js';
import type { JsonValue } from '../core/hash.js';
import { audit } from './gateway.js';

/**
 * The attention keys (§11.4): what the notifier reads. Plus `ask_actions` (D-258): the action types (or `"*"`) whose
 * case proposals the owner wants to see as a card before they run, the one `ask` the owner can set until owner rules
 * exist (D-241, D-247). Absent or empty: every proposal executes at once. Plus `muted_conversations` (D-262): the
 * conversation keys orch stores but never triages (`sbrain route mute`). Plus `heartbeat_minutes` (D-281): the interval
 * between CoS heartbeats, 30 to 60 (default 45). Plus `lane_budgets` (D-290): the API lanes' dollar caps per day and
 * month, which the metering proxy checks at admission (llmproxy/prices.ts).
 */
export const OWNER_SETTING_KEYS = ['time_zone', 'decision_windows', 'interrupt_senders', 'after_hours_ok', 'mode',
  'undated_followup', 'quiet_hours', 'interrupt_cap', 'window_card_cap', 'brief_time', 'sender_quota', 'ask_actions',
  'muted_conversations', 'heartbeat_minutes', 'lane_budgets'] as const;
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
