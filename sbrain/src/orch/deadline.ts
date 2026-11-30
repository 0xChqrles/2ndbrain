// deadline.ts: an ask's due text → an instant (ARCHITECTURE.md §7.6, D-75; issue #8). Pure and deterministic: same
// text, reference instant and time zone → same answer. No model ever produces a date.
//
// Rules (EN and FR, accents and case ignored; the 100-phrase fixture in test/fixtures/deadline/ is the spec):
//   • The whole phrase must be understood (coverage check): leading fillers ("by", "before", "d'ici", "avant",
//     "pour", "au plus tard", …) and trailing ones ("at the latest", "au plus tard", "please") are dropped, and
//     every other word must belong to the parse. Anything left over → unparsed, never a guess.
//   • No hour stated → end of business day, 18:00 owner-local ("by Friday" → Fri 18:00).
//   • A part of the day means its end: morning/matin and noon/midi 12:00, afternoon/après-midi and EOD/COB/fin de
//     journée 18:00, evening/tonight/ce soir 21:00, midnight/minuit 23:59.
//   • A weekday is its coming occurrence: today counts while the resolved time is still ahead, otherwise next week.
//     "next Friday" / "vendredi prochain" is the coming Friday too, but never today. "Friday next week" is the
//     Friday of the next ISO week.
//   • "end of week" / "fin de semaine" / "this week" → the coming Friday; "next week" → next Monday; "end of next
//     week" → the Friday after next Monday; "end of month" / "fin du mois" → the month's last day.
//   • "le 15" / "the 15th" → the next 15th; a date without a year → its next occurrence; a weekday given with a
//     date must agree with it.
//   • "in 3 days" / "dans 3 jours" / "sous 48h" → +N days at 18:00 (+N hours or minutes: exact); "business days" /
//     "jours ouvrés" skip weekends.
//   • A time with no day ("by 5pm", "avant midi") is today, or tomorrow once it has passed.
//   • ASAP, "soon", "before the demo", numeric dates like 04/12 (EN/FR ambiguous) → unparsed.

export type Deadline =
  | { status: 'resolved'; at: Date; hourStated: boolean; text: string }
  | { status: 'unparsed'; text: string };

export interface DeadlineOptions {
  /** End of the business day, owner-local (default 18:00). */
  endOfDay?: { h: number; m: number };
}

// ─────────────────────────────── civil dates in a time zone ───────────────────────────────

export interface Civil {
  y: number;
  m: number; // 1–12
  d: number;
}

interface LocalParts extends Civil {
  h: number;
  mi: number;
  s: number;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric',
      minute: 'numeric', second: 'numeric', hourCycle: 'h23' });
    fmtCache.set(timeZone, f);
  }
  return f;
}

export function localParts(at: Date, timeZone: string): LocalParts {
  const p: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(at)) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return { y: p['year'] ?? 0, m: p['month'] ?? 0, d: p['day'] ?? 0, h: (p['hour'] ?? 0) % 24, mi: p['minute'] ?? 0, s: p['second'] ?? 0 };
}

/** `YYYY-MM-DDTHH:MM`, the owner-local wall time of an instant (no zone): the form the draft check takes. */
export function localIsoMinute(at: Date, timeZone: string): string {
  const l = localParts(at, timeZone);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(l.y, 4)}-${p(l.m)}-${p(l.d)}T${p(l.h)}:${p(l.mi)}`;
}

function offsetMs(at: Date, timeZone: string): number {
  const l = localParts(at, timeZone);
  const asUtc = Date.UTC(l.y, l.m - 1, l.d, l.h, l.mi, l.s);
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant of a local wall-clock time. In a DST gap the time is pushed forward; in an overlap, the first one. */
export function zonedTime(c: Civil, h: number, mi: number, timeZone: string): Date {
  const guess = Date.UTC(c.y, c.m - 1, c.d, h, mi);
  // The offsets a day either side: equal on most days; around a DST switch, try both and keep what reads back.
  const before = offsetMs(new Date(guess - 86_400_000), timeZone);
  const after = offsetMs(new Date(guess + 86_400_000), timeZone);
  const candidates = [...new Set([guess - before, guess - after])].sort((a, b) => a - b);
  for (const t of candidates) {
    const l = localParts(new Date(t), timeZone);
    if (l.y === c.y && l.m === c.m && l.d === c.d && l.h === h && l.mi === mi) return new Date(t);
  }
  return new Date(guess - before); // in a gap: the same wall time on the old offset, i.e. pushed forward
}

export function addDays(c: Civil, n: number): Civil {
  const t = new Date(Date.UTC(c.y, c.m - 1, c.d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** 0 = Sunday … 6 = Saturday. */
export function weekday(c: Civil): number {
  return new Date(Date.UTC(c.y, c.m - 1, c.d)).getUTCDay();
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function addMonths(y: number, m: number, n: number): { y: number; m: number } {
  const i = y * 12 + (m - 1) + n;
  return { y: Math.floor(i / 12), m: (i % 12) + 1 };
}

function cmpCivil(a: Civil, b: Civil): number {
  return a.y - b.y || a.m - b.m || a.d - b.d;
}

// ─────────────────────────────── vocabulary ───────────────────────────────

const WEEKDAYS: Readonly<Record<string, number>> = {
  sunday: 0, sun: 0, dimanche: 0, monday: 1, mon: 1, lundi: 1, tuesday: 2, tue: 2, tues: 2, mardi: 2,
  wednesday: 3, wed: 3, mercredi: 3, thursday: 4, thu: 4, thur: 4, thurs: 4, jeudi: 4, friday: 5, fri: 5, vendredi: 5,
  saturday: 6, sat: 6, samedi: 6,
};
const MONTHS: Readonly<Record<string, number>> = {
  january: 1, jan: 1, janvier: 1, janv: 1, february: 2, feb: 2, fevrier: 2, fevr: 2, fev: 2, march: 3, mar: 3, mars: 3,
  april: 4, apr: 4, avril: 4, avr: 4, may: 5, mai: 5, june: 6, jun: 6, juin: 6, july: 7, jul: 7, juillet: 7, juil: 7,
  august: 8, aug: 8, aout: 8, september: 9, sept: 9, sep: 9, septembre: 9, october: 10, oct: 10, octobre: 10,
  november: 11, nov: 11, novembre: 11, december: 12, dec: 12, decembre: 12,
};
const NUMBERS: Readonly<Record<string, number>> = {
  a: 1, an: 1, one: 1, un: 1, une: 1, two: 2, deux: 2, three: 3, trois: 3, four: 4, quatre: 4, five: 5, cinq: 5,
  six: 6, seven: 7, sept: 7, eight: 8, huit: 8, nine: 9, neuf: 9, ten: 10, dix: 10, fifteen: 15, quinze: 15,
  'a couple of': 2, 'a few': 3, 'quelques': 3,
};

const WD = Object.keys(WEEKDAYS).join('|');
const MON = Object.keys(MONTHS).join('|');
const NUM = `\\d{1,3}|${Object.keys(NUMBERS).sort((a, b) => b.length - a.length).join('|')}`;
const ORD = '(\\d{1,2})(?:st|nd|rd|th|er|e)?';

/** Leading words that carry no date. Longest first. `duration` marks prefixes after which "2h" means two hours. */
const LEAD: readonly { re: RegExp; duration?: true; at?: true }[] = [
  { re: /^no later than / }, { re: /^not later than / }, { re: /^at the latest by / }, { re: /^au plus tard / },
  { re: /^at the latest / }, { re: /^d'ici (a )?/, duration: true }, { re: /^jusqu'a / }, { re: /^within /, duration: true },
  { re: /^dans /, duration: true }, { re: /^sous /, duration: true }, { re: /^in /, duration: true },
  { re: /^en /, duration: true }, { re: /^before / }, { re: /^avant / }, { re: /^until / }, { re: /^till / },
  { re: /^by / }, { re: /^due / }, { re: /^for / }, { re: /^pour / }, { re: /^on / }, { re: /^ideally / },
  // "a"/"à" only before a time: "in a week" keeps its article.
  { re: /^idealement / }, { re: /^at /, at: true }, { re: /^a (?=\d|midi|minuit)/, at: true }, { re: /^vers /, at: true },
  { re: /^around /, at: true },
];
const TRAIL: readonly RegExp[] = [
  / at the latest$/, / au plus tard$/, / latest$/, / max$/, / maximum$/, / please$/, / pls$/, / stp$/, / svp$/,
  / if possible$/, / si possible$/, / ideally$/,
];
const CONNECTOR = /^(?:at|a|on|le|de|du|en|in|vers|around|@|by|the|dans)$/;

const NONE = /^(?:asap|as soon as possible|des que possible|au plus vite|au plus tot|urgent|urgently|soon|bientot|quickly|rapidement|whenever|when you can|quand tu peux|quand vous pouvez|later|plus tard|tbd|n\/a)$/;

// ─────────────────────────────── parse ───────────────────────────────

export function normalizePhrase(text: string): string {
  return text
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[‘’ʼ`]/g, "'")
    .replace(/\b([ap])\.m\.?/g, '$1m')
    .replace(/\b(jusqu'|d'ici )au /g, '$1a le ')
    .replace(/[,;!?()"«»]|\.(?!\d)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface TimeOfDay {
  h: number;
  m: number;
  stated: boolean;
}

interface Ctx {
  today: Civil;
  ref: Date;
  tz: string;
  eod: TimeOfDay;
}

/** A day expression: picks the civil date given the time it will be paired with (so "today" can roll over). */
type DayPick = (time: TimeOfDay) => Civil | null;

export function resolveDeadline(text: string, ref: Date, timeZone: string, opts: DeadlineOptions = {}): Deadline {
  const unparsed: Deadline = { status: 'unparsed', text };
  if (text.length > 200) return unparsed;
  const eod = { h: opts.endOfDay?.h ?? 18, m: opts.endOfDay?.m ?? 0, stated: false };
  let s = normalizePhrase(text);
  let duration = false;
  let hadAt = false;
  for (let changed = true; changed;) {
    changed = false;
    for (const lead of LEAD) {
      const m = lead.re.exec(s);
      if (m && m[0].length < s.length) {
        s = s.slice(m[0].length).trim();
        duration ||= lead.duration === true;
        hadAt ||= lead.at === true;
        changed = true;
        break;
      }
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const re of TRAIL) {
      if (re.test(s)) {
        s = s.replace(re, '').trim();
        changed = true;
      }
    }
  }
  if (s === '' || NONE.test(s)) return unparsed;

  const l = localParts(ref, timeZone);
  const ctx: Ctx = { today: { y: l.y, m: l.m, d: l.d }, ref, tz: timeZone, eod };

  const rel = relative(s, ctx, duration);
  if (rel) return { status: 'resolved', at: rel.at, hourStated: rel.stated, text };

  const tokens = s.split(' ');
  const attempts: { day: string; time: string; bareOk: boolean }[] = [{ day: s, time: '', bareOk: false }, { day: '', time: s, bareOk: hadAt }];
  for (let k = 1; k < tokens.length; k++) {
    const left = tokens.slice(0, k);
    const right = tokens.slice(k);
    for (const [day, time, timeFirst] of [[left, right, false], [right, left, true]] as const) {
      // A connector may sit between the two halves ("friday at 3pm", "3pm on friday", "vendredi en fin de journée").
      const t = [...time];
      const d = [...day];
      let bareOk = false;
      if (!timeFirst && t.length > 1 && CONNECTOR.test(t[0] ?? '')) { bareOk = /^(?:at|a|@|vers|around)$/.test(t[0] ?? ''); t.shift(); }
      if (timeFirst && d.length > 1 && CONNECTOR.test(d[0] ?? '')) d.shift();
      attempts.push({ day: d.join(' '), time: t.join(' '), bareOk });
    }
  }
  for (const a of attempts) {
    const pick = a.day === '' ? todayOrTomorrow(ctx) : dayExpr(a.day, ctx);
    if (!pick) continue;
    const time = a.time === '' ? ctx.eod : timeExpr(a.time, a.bareOk);
    if (!time) continue;
    const civil = pick(time);
    if (!civil) continue;
    return { status: 'resolved', at: zonedTime(civil, time.h, time.m, timeZone), hourStated: time.stated, text };
  }
  return unparsed;
}

/** A time alone: today while it is still ahead, else tomorrow. */
function todayOrTomorrow(ctx: Ctx): DayPick {
  return (time) => (zonedTime(ctx.today, time.h, time.m, ctx.tz) > ctx.ref ? ctx.today : addDays(ctx.today, 1));
}

/** The first candidate (from `first`, stepping with `next`) whose instant at `time` is after the reference. */
function firstAhead(ctx: Ctx, first: Civil, next: (c: Civil) => Civil | null): DayPick {
  return (time) => {
    let c: Civil | null = first;
    for (let i = 0; i < 24 && c; i++) {
      if (zonedTime(c, time.h, time.m, ctx.tz) > ctx.ref) return c;
      c = next(c);
    }
    return null;
  };
}

function num(word: string): number | null {
  if (/^\d{1,3}$/.test(word)) return Number(word);
  return NUMBERS[word] ?? null;
}

function relative(s: string, ctx: Ctx, durationPrefix: boolean): { at: Date; stated: boolean } | null {
  const half = /^(?:half an hour|une demi-heure|une demi heure|30 ?min)$/.exec(s);
  if (half && durationPrefix) return { at: new Date(ctx.ref.getTime() + 30 * 60_000), stated: true };
  const m = new RegExp(`^(${NUM}) ?(minutes?|mins?|min|hours?|hrs?|heures?|h|days?|jours?|j|weeks?|semaines?|business days?|working days?|jours ouvres|jours ouvrables)$`).exec(s);
  if (!m) return null;
  const n = num(m[1] ?? '');
  const unit = m[2] ?? '';
  if (n === null || n <= 0) return null;
  if (/^(?:minutes?|mins?|min)$/.test(unit)) return durationPrefix ? { at: new Date(ctx.ref.getTime() + n * 60_000), stated: true } : null;
  if (/^(?:hours?|hrs?|heures?|h)$/.test(unit)) {
    // "15h" / "15 heures" without "in/within/dans/sous/d'ici" is a time of day, not a duration (unless > 23).
    if (!durationPrefix && n <= 23) return null;
    return { at: new Date(ctx.ref.getTime() + n * 3_600_000), stated: true };
  }
  let day: Civil;
  if (/^(?:business days?|working days?|jours ouvres|jours ouvrables)$/.test(unit)) {
    day = ctx.today;
    for (let left = n; left > 0;) {
      day = addDays(day, 1);
      const wd = weekday(day);
      if (wd !== 0 && wd !== 6) left--;
    }
  } else {
    day = addDays(ctx.today, /^(?:weeks?|semaines?)$/.test(unit) ? 7 * n : n);
  }
  return { at: zonedTime(day, ctx.eod.h, ctx.eod.m, ctx.tz), stated: false };
}

/** Parts of the day, by their end. */
const PARTS: readonly [RegExp, number, number][] = [
  [/^(?:(?:this |ce |dans la )?(?:morning|matin|matinee)|(?:in the|le) morning)$/, 12, 0],
  [/^(?:(?:this |cet |dans l')?(?:afternoon|apres-midi|apres midi|aprem)|(?:in the|l') ?(?:afternoon|apres-midi))$/, 18, 0],
  [/^(?:tonight|this evening|(?:in the |le |ce )?(?:evening|soir|soiree))$/, 21, 0],
  [/^(?:eod|cob|eob|end of (?:the )?day|end of (?:the )?business day|end of business|close of business|(?:la |en )?fin de (?:la )?journee|dans la journee)$/, 18, 0],
];

function timeExpr(s: string, bareOk: boolean): TimeOfDay | null {
  for (const [re, h, m] of PARTS) if (re.test(s)) return { h, m, stated: false };
  if (/^(?:noon|midday|midi|lunch|lunchtime|12 ?pm)$/.test(s)) return { h: 12, m: 0, stated: true };
  if (/^(?:midnight|minuit)$/.test(s)) return { h: 23, m: 59, stated: true };
  let m = /^(\d{1,2})(?::(\d{2}))? ?(am|pm)$/.exec(s);
  if (m) {
    const h = Number(m[1]);
    if (h < 1 || h > 12) return null;
    return { h: (h % 12) + (m[3] === 'pm' ? 12 : 0), m: Number(m[2] ?? 0), stated: true };
  }
  m = /^(\d{1,2})(?::|h)(\d{2})$/.exec(s) ?? /^(\d{1,2}) ?(?:h|heures?|o'clock)$/.exec(s);
  if (!m && bareOk) m = /^(\d{1,2})$/.exec(s);
  if (m) {
    const h = Number(m[1]);
    const mi = Number(m[2] ?? 0);
    if (h > 23 || mi > 59) return null;
    return { h, m: mi, stated: true };
  }
  return null;
}

function dayExpr(s: string, ctx: Ctx): DayPick | null {
  const { today } = ctx;
  const fixed = (c: Civil): DayPick => () => c;
  if (/^(?:today|aujourd'hui|aujourdhui|ce jour)$/.test(s)) return fixed(today);
  if (/^(?:tomorrow|tmrw|tmr|demain)$/.test(s)) return fixed(addDays(today, 1));
  if (/^(?:(?:the )?day after tomorrow|apres-demain|apres demain)$/.test(s)) return fixed(addDays(today, 2));

  const nextMonday = addDays(today, ((8 - weekday(today)) % 7) || 7);
  // End of this week: the coming Friday (today while it is still ahead).
  if (/^(?:(?:the )?end of (?:the |this )?week|eow|this week|(?:la |en )?fin de (?:la |cette )?semaine|cette semaine)$/.test(s)) {
    return firstAhead(ctx, addDays(today, (5 - weekday(today) + 7) % 7), (c) => addDays(c, 7));
  }
  if (/^(?:(?:the )?end of next week|(?:la |en )?fin de (?:la )?semaine prochaine)$/.test(s)) return fixed(addDays(nextMonday, 4));
  if (/^(?:next week|early next week|(?:la )?semaine prochaine|(?:au |en )?debut de (?:la )?semaine prochaine)$/.test(s)) return fixed(nextMonday);
  if (/^(?:(?:the )?end of (?:the |this )?month|eom|(?:la |en )?fin (?:du|de|de ce) mois)$/.test(s)) {
    return firstAhead(ctx, { y: today.y, m: today.m, d: daysInMonth(today.y, today.m) }, (c) => {
      const n = addMonths(c.y, c.m, 1);
      return { ...n, d: daysInMonth(n.y, n.m) };
    });
  }
  if (/^(?:(?:the )?end of next month|(?:la |en )?fin du mois prochain)$/.test(s)) {
    const n = addMonths(today.y, today.m, 1);
    return fixed({ ...n, d: daysInMonth(n.y, n.m) });
  }
  // End of a named month: "end of December", "fin décembre", "fin d'avril".
  let m = new RegExp(`^(?:(?:the )?end of|(?:la |en )?fin(?: de| d')?) ?(${MON})$`).exec(s);
  if (m) {
    const month = MONTHS[m[1] ?? ''] ?? 0;
    const y = month >= today.m ? today.y : today.y + 1;
    return firstAhead(ctx, { y, m: month, d: daysInMonth(y, month) }, (c) => ({ y: c.y + 1, m: c.m, d: daysInMonth(c.y + 1, c.m) }));
  }

  // Weekdays: "friday", "this friday", "ce vendredi", "next friday", "vendredi prochain", "friday next week".
  m = new RegExp(`^(this |ce |le |coming |this coming |next )?(${WD})( prochain| next week| de la semaine prochaine| la semaine prochaine)?$`).exec(s);
  if (m) {
    const wd = WEEKDAYS[m[2] ?? ''] ?? 0;
    const suffix = (m[3] ?? '').trim();
    if (suffix !== '' && suffix !== 'prochain') return fixed(addDays(nextMonday, (wd + 6) % 7));
    const notToday = (m[1] ?? '').trim() === 'next' || suffix === 'prochain';
    const delta = (wd - weekday(today) + 7) % 7;
    const first = addDays(today, delta === 0 && notToday ? 7 : delta);
    return firstAhead(ctx, first, (c) => addDays(c, 7));
  }

  // Dates, optionally after a weekday that must agree: "december 4", "4 décembre 2026", "friday the 4th", "2026-12-04".
  let wdGiven: number | null = null;
  const wdm = new RegExp(`^(${WD}) (?:the |le )?(?=\\d|(?:${MON})\\b)`).exec(s);
  if (wdm) {
    wdGiven = WEEKDAYS[wdm[1] ?? ''] ?? null;
    s = s.slice(wdm[0].length);
  }
  const check = (pick: DayPick): DayPick => (time) => {
    const c = pick(time);
    return c && (wdGiven === null || weekday(c) === wdGiven) ? c : null;
  };
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) {
    const c = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
    return validDate(c) ? check(fixed(c)) : null;
  }
  m = new RegExp(`^(?:the |le )?${ORD}(?: of| de)? (${MON})(?: (\\d{4}))?$`).exec(s)
    ?? new RegExp(`^(${MON}) (?:the )?${ORD}(?: (\\d{4}))?$`).exec(s);
  if (m) {
    const monthFirst = MONTHS[m[1] ?? ''] !== undefined;
    const month = MONTHS[(monthFirst ? m[1] : m[2]) ?? ''] ?? 0;
    const d = Number(monthFirst ? m[2] : m[1]);
    const year = m[3] !== undefined ? Number(m[3]) : null;
    if (year !== null) {
      const c = { y: year, m: month, d };
      return validDate(c) ? check(fixed(c)) : null;
    }
    const thisYear = { y: today.y, m: month, d };
    if (!validDate(thisYear) && !validDate({ y: today.y + 1, m: month, d })) return null;
    const first = cmpCivil(thisYear, today) >= 0 && validDate(thisYear) ? thisYear : { y: today.y + 1, m: month, d };
    return check(firstAhead(ctx, first, (c) => (validDate({ ...c, y: c.y + 1 }) ? { ...c, y: c.y + 1 } : null)));
  }
  // Day of month alone: "le 15", "the 15th", "15th" (a bare number is not a date).
  m = new RegExp(`^(?:the |le )${ORD}$`).exec(s) ?? /^(\d{1,2})(?:st|nd|rd|th|er)$/.exec(s);
  if (m) {
    const d = Number(m[1]);
    if (d < 1 || d > 31) return null;
    const nextWithDay = (y: number, mo: number): Civil => {
      let c = { y, m: mo };
      for (let i = 0; i < 12 && d > daysInMonth(c.y, c.m); i++) c = addMonths(c.y, c.m, 1);
      return { ...c, d };
    };
    const first = d >= today.d ? nextWithDay(today.y, today.m) : nextWithDay(addMonths(today.y, today.m, 1).y, addMonths(today.y, today.m, 1).m);
    return check(firstAhead(ctx, first, (c) => {
      const n = addMonths(c.y, c.m, 1);
      return nextWithDay(n.y, n.m);
    }));
  }
  return null;
}

function validDate(c: Civil): boolean {
  return c.m >= 1 && c.m <= 12 && c.d >= 1 && c.d <= daysInMonth(c.y, c.m);
}

// ─────────────────────────────── respond_by (§7.6, F07) ───────────────────────────────

export const DEFAULT_DECISION_WINDOWS: readonly string[] = ['09:30', '13:30', '17:30'];
const H = 3_600_000;

function parseHm(w: string): { h: number; m: number } | null {
  const m = /^(\d{2}):(\d{2})$/.exec(w);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h <= 23 && mi <= 59 ? { h, m: mi } : null;
}

/** The latest decision window (owner-local "HH:MM") at or before `at`, or null when there is none in a week. */
export function snapToPreviousWindow(at: Date, windows: readonly string[], timeZone: string): Date | null {
  const hms = windows.map(parseHm).filter((w): w is { h: number; m: number } => w !== null);
  if (hms.length === 0) return null;
  const l = localParts(at, timeZone);
  let best: Date | null = null;
  for (let back = 0; back <= 7 && best === null; back++) {
    const day = addDays({ y: l.y, m: l.m, d: l.d }, -back);
    for (const w of hms) {
      const t = zonedTime(day, w.h, w.m, timeZone);
      if (t <= at && (best === null || t > best)) best = t;
    }
  }
  return best;
}

/**
 * respond_by = snap_to_previous_window(deadline − min((deadline − occurred_at) / 2, 48 h)). When the snapped window
 * falls before the message itself (a same-day deadline), the unsnapped instant is used: a decision window the owner
 * has already passed can't be the time to decide by. A deadline at or before the message binds nothing (null).
 */
export function respondBy(deadline: Date, occurredAt: Date, windows: readonly string[], timeZone: string): Date | null {
  const span = deadline.getTime() - occurredAt.getTime();
  if (span <= 0) return null;
  const target = new Date(deadline.getTime() - Math.min(span / 2, 48 * H));
  const snapped = snapToPreviousWindow(target, windows, timeZone);
  return snapped !== null && snapped >= occurredAt ? snapped : target;
}
