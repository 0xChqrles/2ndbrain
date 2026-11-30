// Seeding the gate-owned attention settings and known recipients (`sbrain sim seed`; issue #12). Owner changes
// to these go through gate actions (INTERFACE.md §11.4, later milestones); a seed only fills what is absent, so
// re-seeding never undoes the owner's tuning. Both writes are audited.

import type { Sql } from '../core/db.js';
import type { JsonValue } from '../core/hash.js';
import { audit } from './gateway.js';

/** The attention-key allowlist (§11.4): nothing security-relevant lives in owner_settings. */
export const OWNER_SETTING_KEYS = ['time_zone', 'decision_windows', 'interrupt_senders', 'after_hours_ok', 'mode',
  'undated_followup'] as const;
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
