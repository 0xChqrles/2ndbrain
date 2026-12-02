// The owner's attention commands in the Telegram chat (INTERFACE.md §11.4, D-30; as built: D-187). Pure parsing
// here; cockpit.ts applies them through the gate (setOwnerSetting), which audits every change.
//
//   /focus 2h | 90m | until 15:30 | off     a deep-focus block (held items arrive as one stack when it ends)
//   /quiet 19:00-08:00 [weekends] | off     the static off schedule (only interrupts from after-hours senders)
//   /windows 09:30,13:30,17:30              the decision windows
//   /vip remove <handle>                    stop interrupts from a sender (adding one is a loosening: CLI only)
//
// Each one either tightens the owner's attention or only moves when items arrive; none adds an interrupt path, so
// all of them are allowed from Telegram. Adding an interrupt or after-hours sender, or raising a cap, is a
// loosening and needs the CLI (`sbrain settings`).

import { addDays, localParts, zonedTime } from '../orch/deadline.js';

export type FocusCommand = { kind: 'focus'; until: Date } | { kind: 'focus_off' };
export type QuietCommand = { kind: 'quiet'; value: { start?: string; end?: string; weekends?: boolean } | null };
export type WindowsCommand = { kind: 'windows'; value: string[] };
export type ParseError = { kind: 'error'; message: string };

/** Longest focus block one command sets [ASSUMPTION: 12 h; a day off is the `off` schedule's job]. */
export const MAX_FOCUS_MS = 12 * 3_600_000;

const HM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseFocus(arg: string, now: Date, timeZone: string): FocusCommand | ParseError {
  const a = arg.trim().toLowerCase();
  if (a === 'off' || a === 'end' || a === 'stop') return { kind: 'focus_off' };
  let ms: number | null = null;
  const d = /^(?:(\d{1,2})h)?(?:(\d{1,3})m(?:in)?)?$/.exec(a === '' ? '2h' : a);
  if (d && (d[1] !== undefined || d[2] !== undefined)) ms = (Number(d[1] ?? 0) * 60 + Number(d[2] ?? 0)) * 60_000;
  const u = /^until\s+(\d{1,2}):(\d{2})$/.exec(a);
  if (u) {
    const h = Number(u[1]);
    const m = Number(u[2]);
    if (h > 23 || m > 59) return { kind: 'error', message: 'Use /focus until HH:MM (24 h).' };
    const l = localParts(now, timeZone);
    let t = zonedTime({ y: l.y, m: l.m, d: l.d }, h, m, timeZone);
    if (t.getTime() <= now.getTime()) t = zonedTime(addDays({ y: l.y, m: l.m, d: l.d }, 1), h, m, timeZone);
    ms = t.getTime() - now.getTime();
  }
  if (ms === null || ms <= 0) return { kind: 'error', message: 'Use /focus 2h, /focus 90m, /focus until 15:30 or /focus off.' };
  if (ms > MAX_FOCUS_MS) return { kind: 'error', message: 'A focus block is at most 12 h; the off schedule (/quiet) covers longer.' };
  return { kind: 'focus', until: new Date(now.getTime() + ms) };
}

export function parseQuiet(arg: string): QuietCommand | ParseError {
  const a = arg.trim().toLowerCase();
  if (a === 'off' || a === 'none') return { kind: 'quiet', value: null };
  const parts = a.split(/\s+/).filter(Boolean);
  const weekends = parts.includes('weekends');
  const spans = parts.filter((p) => p !== 'weekends');
  if (spans.length > 1 || parts.filter((p) => p === 'weekends').length > 1) {
    return { kind: 'error', message: 'Use /quiet 19:00-08:00 [weekends], /quiet weekends or /quiet off.' };
  }
  const span = spans[0];
  if (span === undefined) {
    return weekends ? { kind: 'quiet', value: { weekends: true } }
      : { kind: 'error', message: 'Use /quiet 19:00-08:00 [weekends], /quiet weekends or /quiet off.' };
  }
  const m = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(span);
  if (!m || !HM.test(m[1] ?? '') || !HM.test(m[2] ?? '') || m[1] === m[2]) {
    return { kind: 'error', message: 'Use /quiet 19:00-08:00 [weekends], /quiet weekends or /quiet off.' };
  }
  return { kind: 'quiet', value: { start: m[1] ?? '', end: m[2] ?? '', ...(weekends ? { weekends: true } : {}) } };
}

export function parseWindows(arg: string): WindowsCommand | ParseError {
  const ws = arg.split(/[\s,]+/).filter(Boolean);
  if (ws.length === 0 || ws.length > 8 || !ws.every((w) => HM.test(w))) {
    return { kind: 'error', message: 'Use /windows 09:30,13:30,17:30 (one to eight times, 24 h).' };
  }
  return { kind: 'windows', value: [...new Set(ws)].sort() };
}

/** "Fri 4 Dec 15:30" in the owner's zone. */
export function shortLocal(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit',
    minute: '2-digit', hourCycle: 'h23' }).format(at).replace(',', '');
}
