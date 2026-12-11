// Where the owner was, from the location sources (D-386): the fixes of a span collapsed into stays (the same place for
// a while) and moves, with the region transitions the phone reported. Deterministic SQL and code, no model.
// `sbrain location` prints it for the agents (they run it from their shell); the timeline (docs/design/life-context.md)
// will read the same stays.
//
// The phone runs OwnTracks in "Significant changes" mode: it posts a fix when it has moved about 500 m, or crossed a
// region, and stays silent otherwise. So a fix stands until the next one: the owner was at a fix's place from its time
// until the next fix that is somewhere else (or the end of the span, or now). Consecutive fixes within
// max(STAY_RADIUS_M, their accuracy, capped at MAX_JOIN_RADIUS_M) of their group's centre are one place; a place held
// STAY_MIN_MS or more is a stay, and the places between two stays are one move. A fix less precise than MAX_ACC_M says
// nothing about the place and is left out (counted). A stay is named by the region the phone said it was in, else a
// region defined on the phone that contains it, else its coordinates.

import type { Db } from '../core/db.js';
import { locationFix, regionDefs, regionTransition, type LocationFix, type RegionDef, type RegionTransition } from '../conn/owntracks/raw.js';

export const STAY_RADIUS_M = 200;
export const MAX_JOIN_RADIUS_M = 1000;
export const STAY_MIN_MS = 10 * 60_000;
export const MAX_ACC_M = 2000;

export interface Stay {
  kind: 'stay';
  from: Date;
  to: Date;
  lat: number;
  lon: number;
  /** The median accuracy of its fixes, in metres; null when none gave one. */
  acc: number | null;
  place: string | null;
  fixes: number;
  lastFix: Date;
  ssid: string | null;
}

export interface Move {
  kind: 'move';
  from: Date;
  to: Date;
  /** The distance through its fixes, from the stay before to the stay after, in km. */
  km: number;
  fixes: number;
}

export interface DayLocation {
  segments: (Stay | Move)[];
  transitions: RegionTransition[];
  /** Fixes left out for their accuracy (worse than MAX_ACC_M). */
  imprecise: number;
}

/** Great-circle distance in metres. */
export function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r;
  const dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

interface Cluster {
  fixes: LocationFix[];
  lat: number;
  lon: number;
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] ?? null : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
};

function mostCommon(xs: readonly string[]): string | null {
  const n = new Map<string, number>();
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
  let best: string | null = null;
  for (const [k, v] of n) if (best === null || v > (n.get(best) ?? 0)) best = k;
  return best;
}

/** The latest definition of each region name. */
export function latestRegions(defs: readonly RegionDef[]): RegionDef[] {
  const by = new Map<string, RegionDef>();
  for (const d of defs) {
    const prev = by.get(d.name);
    if (!prev || d.at >= prev.at) by.set(d.name, d);
  }
  return [...by.values()];
}

function placeOf(c: Cluster, regions: readonly RegionDef[]): string | null {
  const said = mostCommon(c.fixes.flatMap((f) => f.regions));
  if (said !== null) return said;
  const inside = regions.map((r) => ({ r, d: distanceM(c, r) })).filter((x) => x.r.rad > 0 && x.d <= x.r.rad)
    .sort((a, b) => a.d - b.d);
  return inside[0]?.r.name ?? null;
}

/**
 * Collapses the fixes of [from, to) into stays and moves (see the header). `fixes` may hold fixes before `from` (the
 * last one tells where the span starts); the span ends at `to` or `now`, whichever is first.
 */
export function collapseLocation(i: { fixes: readonly LocationFix[]; transitions?: readonly RegionTransition[];
  regions?: readonly RegionDef[]; from: Date; to: Date; now: Date }): DayLocation {
  const end = new Date(Math.min(i.to.getTime(), i.now.getTime()));
  const regions = latestRegions(i.regions ?? []);
  const transitions = [...(i.transitions ?? [])].filter((t) => t.at >= i.from && t.at < end).sort((a, b) => a.at.getTime() - b.at.getTime());
  const sorted = [...i.fixes].filter((f) => f.at < end).sort((a, b) => a.at.getTime() - b.at.getTime())
    .filter((f, n, all) => n === 0 || f.at.getTime() !== all[n - 1]?.at.getTime());
  const precise = sorted.filter((f) => f.acc === null || f.acc <= MAX_ACC_M);
  const imprecise = sorted.filter((f) => f.at >= i.from).length - precise.filter((f) => f.at >= i.from).length;
  // Only the last fix before the span matters.
  const firstIn = precise.findIndex((f) => f.at >= i.from);
  const fixes = firstIn < 0 ? precise.slice(-1) : precise.slice(Math.max(0, firstIn - 1));
  const clusters: Cluster[] = [];
  for (const f of fixes) {
    const c = clusters.at(-1);
    const radius = Math.max(STAY_RADIUS_M, Math.min(f.acc ?? 0, MAX_JOIN_RADIUS_M));
    if (c && distanceM(f, c) <= radius) {
      c.fixes.push(f);
      c.lat += (f.lat - c.lat) / c.fixes.length;
      c.lon += (f.lon - c.lon) / c.fixes.length;
    } else {
      clusters.push({ fixes: [f], lat: f.lat, lon: f.lon });
    }
  }
  const segments: (Stay | Move)[] = [];
  let move: { from: Date; path: { lat: number; lon: number }[]; fixes: number } | null = null;
  let prevStay: Cluster | null = null;
  const closeMove = (to: Date, next: Cluster | null): void => {
    if (!move) return;
    const path = [...(prevStay ? [prevStay] : []), ...move.path, ...(next ? [next] : [])];
    let m = 0;
    for (let k = 1; k < path.length; k++) m += distanceM(path[k - 1] as { lat: number; lon: number }, path[k] as { lat: number; lon: number });
    if (to > move.from) segments.push({ kind: 'move', from: move.from, to, km: Math.round(m / 100) / 10, fixes: move.fixes });
    move = null;
  };
  clusters.forEach((c, k) => {
    const first = c.fixes[0] as LocationFix;
    const until = clusters[k + 1]?.fixes[0]?.at ?? end;
    const from = new Date(Math.max(first.at.getTime(), i.from.getTime()));
    const to = new Date(Math.min(until.getTime(), end.getTime()));
    if (until.getTime() - first.at.getTime() >= STAY_MIN_MS) {
      closeMove(from, c);
      if (to > from) {
        const last = c.fixes.at(-1) as LocationFix;
        segments.push({ kind: 'stay', from, to, lat: c.lat, lon: c.lon, acc: median(c.fixes.flatMap((f) => (f.acc === null ? [] : [f.acc]))),
          place: placeOf(c, regions), fixes: c.fixes.filter((f) => f.at >= i.from).length, lastFix: last.at,
          ssid: mostCommon(c.fixes.flatMap((f) => (f.ssid === null ? [] : [f.ssid]))) });
      }
      prevStay = c;
    } else {
      if (!move) move = { from, path: [], fixes: 0 };
      move.path.push(...c.fixes);
      move.fixes += c.fixes.filter((f) => f.at >= i.from).length;
      if (k === clusters.length - 1) closeMove(to, null);
    }
  });
  return { segments, transitions, imprecise };
}

/** One source's day: its fixes in [from, to) and the last one before, its transitions, its regions. */
export interface SourceLocation extends DayLocation {
  source: string;
  account: string;
}

/** Every owntracks source's stays and moves over [from, to), read from the stored events. */
export async function locationSpan(sql: Db, from: Date, to: Date, now: Date): Promise<SourceLocation[]> {
  const sources = await sql<{ id: string; account_ref: string }[]>`
    SELECT id, account_ref FROM sources WHERE connector = 'owntracks' ORDER BY id`;
  const out: SourceLocation[] = [];
  for (const s of sources) {
    const thread = `owntracks:${s.account_ref}`;
    const rows = await sql<{ payload: unknown }[]>`
      SELECT r.payload FROM events e JOIN raw_inbound r ON r.id = e.raw_id
      WHERE e.thread_key = ${thread} AND e.source_id = ${s.id} AND e.erased_at IS NULL
        AND e.occurred_at >= ${from} AND e.occurred_at < ${to}
      ORDER BY e.occurred_at, e.id`;
    const [before] = await sql<{ payload: unknown }[]>`
      SELECT r.payload FROM events e JOIN raw_inbound r ON r.id = e.raw_id
      WHERE e.thread_key = ${thread} AND e.source_id = ${s.id} AND e.erased_at IS NULL AND e.occurred_at < ${from}
        AND r.payload->'message'->>'_type' = 'location'
      ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`;
    const defs = await sql<{ payload: unknown }[]>`
      SELECT payload FROM raw_inbound WHERE source_id = ${s.id} AND payload->'message'->>'_type' IN ('waypoint', 'waypoints')`;
    const fixes = [...(before ? [before] : []), ...rows].flatMap((r) => locationFix(r.payload) ?? []);
    const transitions = rows.flatMap((r) => regionTransition(r.payload) ?? []);
    const day = collapseLocation({ fixes, transitions, regions: defs.flatMap((d) => regionDefs(d.payload)), from, to, now });
    out.push({ source: s.id, account: s.account_ref, ...day });
  }
  return out;
}

const hm = (d: Date, tz: string): string =>
  new Intl.DateTimeFormat('fr-FR', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);

/** The lines of one day: stays, moves and transitions in time order. */
export function locationText(day: DayLocation, i: { timeZone: string; to: Date; now: Date }): string[] {
  type Line = { at: number; order: number; text: string };
  const lines: Line[] = [];
  const until = (d: Date): string => (d.getTime() >= i.now.getTime() - 60_000 && i.now < i.to ? 'now' : hm(d, i.timeZone));
  for (const s of day.segments) {
    const span = `${hm(s.from, i.timeZone)}–${until(s.to)}`.padEnd(11);
    if (s.kind === 'stay') {
      const where = `${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}${s.acc !== null ? ` ±${Math.round(s.acc)} m` : ''}`;
      const last = s.to.getTime() - s.lastFix.getTime() > 30 * 60_000 ? ` · last fix ${hm(s.lastFix, i.timeZone)}` : '';
      lines.push({ at: s.from.getTime(), order: 0, text: `${span}  stay  ${s.place ? `${s.place} · ` : ''}${where} · ${s.fixes} fix${s.fixes === 1 ? '' : 'es'}`
        + `${s.ssid ? ` · wifi ${s.ssid}` : ''}${last}` });
    } else {
      lines.push({ at: s.from.getTime(), order: 0, text: `${span}  move  ${s.km} km · ${s.fixes} fix${s.fixes === 1 ? '' : 'es'}` });
    }
  }
  for (const t of day.transitions) {
    lines.push({ at: t.at.getTime(), order: 1, text: `${hm(t.at, i.timeZone).padEnd(11)}  ${t.event === 'enter' ? 'entered' : 'left'} ${t.region}` });
  }
  if (lines.length === 0) return ['no location fixes'];
  const out = lines.sort((a, b) => a.at - b.at || a.order - b.order).map((l) => l.text);
  if (day.imprecise > 0) out.push(`(${day.imprecise} fix${day.imprecise === 1 ? '' : 'es'} less precise than ${MAX_ACC_M} m left out)`);
  return out;
}
