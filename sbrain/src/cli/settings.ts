// `sbrain settings …` (M3; INTERFACE.md §11.4, D-30, D-187): the owner's attention settings from the CLI, the strong
// channel. Telegram can tighten (/focus, /quiet, /windows, /vip remove); a loosening (a new interrupt or after-hours
// sender, a higher cap) is made here. Every write goes through the gate's setOwnerSetting (allowlist, audit).
//
//   sbrain settings show                  every attention setting and the effective mode now
//   sbrain settings set <key> <json>      e.g. set interrupt_senders '["alex"]', set quiet_hours '{"start":"19:00","end":"08:00"}'

import type { Sql } from '../core/db.js';
import type { JsonValue } from '../core/hash.js';
import { OWNER_SETTING_KEYS, setOwnerSetting, type OwnerSettingKey } from '../gate/settings.js';
import { effectiveMode, loadAttention, parseModeSetting, parseQuietHours } from '../orch/notifier.js';

export const SETTINGS_USAGE = `usage: sbrain settings show
       sbrain settings set <key> <json value>
keys: ${OWNER_SETTING_KEYS.join(', ')}`;

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const HANDLE = /^[a-z][a-z0-9_-]{0,39}$/;
const handles = (v: JsonValue): boolean => Array.isArray(v) && v.every((h) => typeof h === 'string' && HANDLE.test(h));
const cap = (v: JsonValue): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100;

/** Shape checks per key: a malformed value is refused here rather than ignored by the reader later. */
export function validSetting(key: OwnerSettingKey, v: JsonValue): string | null {
  switch (key) {
    case 'time_zone':
      try {
        if (typeof v !== 'string') return 'a time zone name';
        new Intl.DateTimeFormat('en', { timeZone: v });
        return null;
      } catch {
        return 'an IANA time zone, e.g. Europe/Paris';
      }
    case 'decision_windows':
      return Array.isArray(v) && v.length >= 1 && v.length <= 8 && v.every((w) => typeof w === 'string' && HM.test(w)) ? null
        : 'one to eight "HH:MM" times';
    case 'interrupt_senders':
    case 'after_hours_ok':
      return handles(v) ? null : 'a list of person handles';
    case 'mode':
      return v === 'normal' || parseModeSetting(v).mode !== 'normal' ? null : '"normal" or {"mode": "deep|meeting|off", "until": ISO time}';
    case 'quiet_hours': {
      // Exactly what the reader understands: nothing it would silently drop.
      const want = 'null or {"start": "HH:MM", "end": "HH:MM", "weekends": true|false} (start and end together, or weekends alone)';
      if (v === null) return null;
      if (typeof v !== 'object' || Array.isArray(v)) return want;
      const o = v as Record<string, JsonValue>;
      if (Object.keys(o).some((k) => !['start', 'end', 'weekends'].includes(k))) return want;
      if (('start' in o) !== ('end' in o)) return want;
      if ('start' in o && (typeof o['start'] !== 'string' || !HM.test(o['start']) || typeof o['end'] !== 'string' || !HM.test(o['end'])
        || o['start'] === o['end'])) return want;
      if ('weekends' in o && typeof o['weekends'] !== 'boolean') return want;
      return parseQuietHours(v) !== null ? null : want;
    }
    case 'interrupt_cap':
    case 'window_card_cap':
      return cap(v) ? null : 'an integer from 0 to 100';
    case 'brief_time':
      return typeof v === 'string' && HM.test(v) ? null : '"HH:MM"';
    case 'sender_quota':
      return v !== null && typeof v === 'object' && !Array.isArray(v)
        && Object.entries(v).every(([k, n]) => (k === 'known' || k === 'unverified') && cap(n as JsonValue)) ? null
        : '{"known": n, "unverified": n}';
    case 'undated_followup':
      return null;
  }
}

/** Whether a change adds a way to reach the owner (D-187): such changes are made here, never from Telegram. */
export function isLoosening(key: OwnerSettingKey, from: JsonValue | null, to: JsonValue): boolean {
  if (key === 'interrupt_senders' || key === 'after_hours_ok') {
    const before = new Set(Array.isArray(from) ? from : []);
    return Array.isArray(to) && to.some((h) => !before.has(h));
  }
  if (key === 'interrupt_cap' || key === 'window_card_cap') return typeof to === 'number' && (typeof from !== 'number' || to > from);
  return false;
}

export async function runSettings(argv: readonly string[], sql: Sql, defaultTz: string, out: (l: string) => void,
  err: (l: string) => void): Promise<number> {
  const [sub, key, raw] = argv;
  if (sub === 'show') {
    const rows = await sql<{ key: string; value: JsonValue; updated_at: Date }[]>`SELECT key, value, updated_at FROM owner_settings ORDER BY key`;
    for (const r of rows) out(`${r.key} = ${JSON.stringify(r.value)}  (${r.updated_at.toISOString().slice(0, 16)})`);
    const a = await loadAttention(sql, defaultTz);
    const m = await effectiveMode(sql, a, new Date());
    out(`effective mode now: ${m.mode}${m.modeEnds ? ` until ${m.modeEnds.toISOString()}` : ''} (${m.source})`);
    return 0;
  }
  if (sub !== 'set' || key === undefined || raw === undefined) {
    err(SETTINGS_USAGE);
    return 64;
  }
  if (!(OWNER_SETTING_KEYS as readonly string[]).includes(key)) {
    err(`not an attention setting: ${key} (security settings live in system/policy, D-60)`);
    return 64;
  }
  let value: JsonValue;
  try {
    value = JSON.parse(raw) as JsonValue;
  } catch {
    err('the value must be JSON, e.g. \'["alex"]\' or \'"09:00"\'');
    return 64;
  }
  const k = key as OwnerSettingKey;
  const bad = validSetting(k, value);
  if (bad !== null) {
    err(`${k}: expected ${bad}`);
    return 64;
  }
  const [prev] = await sql<{ value: JsonValue }[]>`SELECT value FROM owner_settings WHERE key = ${k}`;
  const r = await setOwnerSetting(sql, { key: k, value, actor: 'owner:cli', channel: 'cli',
    change: isLoosening(k, prev?.value ?? null, value) ? 'loosen' : 'tighten' });
  if (!r.ok) {
    err(`not changed: ${r.reason}`);
    return 1;
  }
  out(`${k}: ${JSON.stringify(r.previous)} → ${JSON.stringify(value)}`);
  return 0;
}
