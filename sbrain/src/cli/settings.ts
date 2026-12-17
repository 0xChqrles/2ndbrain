// `sbrain settings …` (M3; INTERFACE.md §11.4, D-30, D-187): the owner's attention settings from the CLI. Telegram
// has commands for some keys (/focus, /quiet, /windows, /vip add|remove); every key is set here. No tighten/loosen split
// (INTERFACE v2, D-256). Every write goes through the gate's setOwnerSetting (known keys, audit).
//
//   sbrain settings show                  every attention setting and the effective mode now
//   sbrain settings set <key> <json>      e.g. set interrupt_senders '["alex"]', set quiet_hours '{"start":"19:00","end":"08:00"}'

import type { Sql } from '../core/db.js';
import type { JsonValue } from '../core/hash.js';
import { getSendMode, OWNER_SETTING_KEYS, setOwnerSetting, setSendMode, type OwnerSettingKey } from '../gate/settings.js';
import { effectiveMode, loadAttention, parseModeSetting, parseQuietHours } from '../orch/notifier.js';

export const SETTINGS_USAGE = `usage: sbrain settings show
       sbrain settings set <key> <json value>
keys: ${OWNER_SETTING_KEYS.join(', ')}`;

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const HANDLE = /^[a-z][a-z0-9_-]{0,39}$/;
/** A connector's conversation key: `sim:runtime`, `slack:T0…:C0…`, `telegram:-100…`. */
export const CONVERSATION_KEY = /^[a-z][a-z0-9_]*:[A-Za-z0-9:_.@#-]{1,190}$/; // gcal keys carry a calendar id (an address), whatsapp keys a JID
const handles = (v: JsonValue): boolean => Array.isArray(v) && v.every((h) => typeof h === 'string' && HANDLE.test(h));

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
      return Array.isArray(v) && v.length >= 1 && v.every((w) => typeof w === 'string' && HM.test(w)) ? null
        : 'one or more "HH:MM" times';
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
    case 'brief_time':
      return typeof v === 'string' && (HM.test(v) || v === 'off') ? null : '"HH:MM" or "off"';
    case 'curator_time':
      return typeof v === 'string' && HM.test(v) ? null : '"HH:MM"';
    case 'undated_followup':
      return null;
    case 'send_mode':
      return v === 'review' || v === 'auto' ? null : '"review" or "auto"';
    case 'autonomy':
      return v === 'pull' || v === 'push' ? null : '"pull" or "push"';
    case 'heartbeat_minutes':
      return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? null : 'a whole number of minutes, 1 or more';
    case 'rollover_ratio':
      return typeof v === 'number' && v > 0 && v <= 1 ? null : 'a fraction of the context window, above 0 and at most 1 (e.g. 0.6)';
    case 'muted_conversations':
      return Array.isArray(v) && v.every((k) => typeof k === 'string' && CONVERSATION_KEY.test(k)) ? null
        : 'a list of conversation keys (e.g. ["telegram:-1001234567890", "slack:T0123:C0456"])';
  }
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
    err(`not an attention setting: ${key}`);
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
  const r = await setOwnerSetting(sql, { key: k, value, actor: 'owner:cli', channel: 'cli' });
  if (!r.ok) {
    err(`not changed: ${r.reason}`);
    return 1;
  }
  out(`${k}: ${JSON.stringify(r.previous)} → ${JSON.stringify(value)}`);
  return 0;
}

export const SEND_MODE_USAGE = 'usage: sbrain send-mode [review|auto]   (no argument: print it)';

/**
 * `sbrain send-mode [review|auto]` (D-353): review puts every message to someone else on a card for the owner (Telegram
 * and the web inbox); auto sends at once. No argument prints the mode. The same setting as /send in Telegram.
 */
export async function runSendMode(argv: readonly string[], sql: Sql, out: (l: string) => void, err: (l: string) => void): Promise<number> {
  const [mode, extra] = argv;
  if (mode === undefined) {
    out(await getSendMode(sql));
    return 0;
  }
  if ((mode !== 'review' && mode !== 'auto') || extra !== undefined) {
    err(SEND_MODE_USAGE);
    return 64;
  }
  const r = await setSendMode(sql, mode, 'cli');
  if (!r.ok) {
    err(`not changed: ${r.reason}`);
    return 1;
  }
  out(`send mode: ${mode}`);
  return 0;
}
