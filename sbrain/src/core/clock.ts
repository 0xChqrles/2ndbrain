// The clock (docs/m0-runtime.md "Clock"): `now()` is the wall clock, or in dev the wall clock plus the `sim_clock`
// offset (`sbrain sim clock +3h`), so the demo can fast-forward to a decision window. Modules take `now` as a
// dependency and tests inject a fixed one. Pure: no I/O here (the runner may import this file, so it must never
// reach the DB driver); orch reads the offset row and calls `setOffset`, the CLI writes it.

export type Now = () => Date;

export const wallClock: Now = () => new Date();

const UNIT_MS: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** "+3h", "-30m", "+1d12h", "+90s" → milliseconds; null if it is not a signed duration. */
export function parseOffset(spec: string): number | null {
  const m = /^([+-])((?:\d{1,6}[smhdw])+)$/.exec(spec.trim());
  if (!m) return null;
  let ms = 0;
  for (const part of (m[2] ?? '').matchAll(/(\d{1,6})([smhdw])/g)) ms += Number(part[1]) * (UNIT_MS[part[2] ?? ''] ?? 0);
  return m[1] === '-' ? -ms : ms;
}

/** "+1d02h30m" style rendering of an offset, for `sbrain sim clock show`. */
export function formatOffset(ms: number): string {
  const sign = ms < 0 ? '-' : '+';
  let rest = Math.abs(ms);
  const d = Math.floor(rest / UNIT_MS['d']!);
  rest -= d * UNIT_MS['d']!;
  const h = Math.floor(rest / UNIT_MS['h']!);
  rest -= h * UNIT_MS['h']!;
  const m = Math.floor(rest / UNIT_MS['m']!);
  const s = Math.round((rest - m * UNIT_MS['m']!) / 1000);
  return `${sign}${d > 0 ? `${d}d` : ''}${String(h).padStart(2, '0')}h${String(m).padStart(2, '0')}m${s > 0 ? `${s}s` : ''}`;
}

/** A dev clock: the base clock plus an offset that orch refreshes from `sim_clock`. */
export class OffsetClock {
  #offsetMs: number;
  readonly #base: Now;

  constructor(offsetMs = 0, base: Now = wallClock) {
    this.#offsetMs = offsetMs;
    this.#base = base;
  }

  readonly now: Now = () => new Date(this.#base().getTime() + this.#offsetMs);

  setOffset(ms: number): void {
    if (!Number.isSafeInteger(ms)) throw new Error('offset must be an integer number of ms');
    this.#offsetMs = ms;
  }

  offsetMs(): number {
    return this.#offsetMs;
  }
}
