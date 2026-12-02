// Seeding the gate-owned attention settings and known recipients (`sbrain sim seed`; issue #12). Owner changes
// to these go through gate actions (INTERFACE.md §11.4, later milestones); a seed only fills what is absent, so
// re-seeding never undoes the owner's tuning. Both writes are audited.

import type { Sql } from '../core/db.js';
import type { JsonValue } from '../core/hash.js';
import { audit } from './gateway.js';

/** The attention-key allowlist (§11.4): nothing security-relevant lives in owner_settings. */
export const OWNER_SETTING_KEYS = ['time_zone', 'decision_windows', 'interrupt_senders', 'after_hours_ok', 'mode',
  'undated_followup', 'quiet_hours', 'interrupt_cap', 'window_card_cap', 'brief_time', 'sender_quota'] as const;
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

/** Marks recipients as known (via 'seed'), so a first send to them is not a new-recipient floor. */
export async function seedKnownRecipients(sql: Sql, recipients: readonly string[], actor = 'seed'): Promise<number> {
  for (const r of recipients) {
    if (!/^[a-z]+:[^\s]{1,200}$/.test(r)) throw new Error('invalid recipient');
  }
  return sql.begin(async (tx) => {
    let n = 0;
    for (const r of recipients) {
      const rows = await tx`INSERT INTO known_recipients (recipient, via) VALUES (${r}, 'seed') ON CONFLICT DO NOTHING RETURNING recipient`;
      n += rows.length;
    }
    if (n > 0) await audit(tx, { actor, event: 'known_recipients.seed', payload: { count: n } });
    return n;
  });
}

/**
 * Which way a change goes (INTERFACE.md §11.4, D-30, D-60): a tightening (fewer interrupt paths, a focus block, more
 * quiet hours) is applied at once from any owner channel; a loosening (a new interrupt or after-hours sender, a
 * higher cap, an earlier end of focus is not one: ending a hold only lets held items through) needs the CLI in M3
 * (D-187). Keys not listed here are CLI-only.
 */
export type SettingChange = 'tighten' | 'loosen';

export interface SetOwnerSettingInput {
  key: OwnerSettingKey;
  value: JsonValue;
  /** `owner:telegram`, `owner:cli`, `owner:web`. */
  actor: string;
  /** The channel the owner used; a loosening from Telegram is refused. */
  channel: 'telegram' | 'cli' | 'web';
  change: SettingChange;
}

export type SetOwnerSettingResult = { ok: true; previous: JsonValue | null } | { ok: false; reason: string };

/**
 * Writes one attention setting (the only write path for owner_settings besides the seed), audited with its old and
 * new value. Security-relevant keys are not settable here at all (the allowlist), and a loosening needs the CLI or
 * the paired app (D-187).
 */
export async function setOwnerSetting(sql: Sql, input: SetOwnerSettingInput): Promise<SetOwnerSettingResult> {
  if (!(OWNER_SETTING_KEYS as readonly string[]).includes(input.key)) return { ok: false, reason: 'key_not_allowed' };
  if (input.change === 'loosen' && input.channel === 'telegram') return { ok: false, reason: 'loosening_needs_cli' };
  return sql.begin(async (tx) => {
    const [prev] = await tx<{ value: JsonValue }[]>`SELECT value FROM owner_settings WHERE key = ${input.key} FOR UPDATE`;
    await tx`
      INSERT INTO owner_settings (key, value, updated_at) VALUES (${input.key}, ${tx.json(input.value)}, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    await audit(tx, { actor: input.actor, event: `owner_settings.${input.change}`,
      payload: { key: input.key, channel: input.channel, from: prev?.value ?? null, to: input.value } });
    return { ok: true, previous: prev?.value ?? null };
  });
}

/** The current value of one setting, or null. */
export async function getOwnerSetting(sql: Sql, key: OwnerSettingKey): Promise<JsonValue | null> {
  const [r] = await sql<{ value: JsonValue }[]>`SELECT value FROM owner_settings WHERE key = ${key}`;
  return r?.value ?? null;
}
