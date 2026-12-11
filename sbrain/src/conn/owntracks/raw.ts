// What a location source stores in raw_inbound.payload (D-385): one OwnTracks message, as the phone posted it.
//
// The owner's iPhone runs OwnTracks in HTTP mode and posts each message (a JSON object with a `_type`) to the listener
// in `sbrain serve` (conn/owntracks/server.ts) over the tailnet. Each message is stored whole, whatever its type, in a
// self-contained envelope (the source's account, the user and device the phone named, when it arrived), so
// `normalizeOwnTracks` is pure. The fields read here follow the OwnTracks JSON format (owntracks.org booklet, "JSON");
// anything else rides along untouched.

import { z } from 'zod';
import { canonicalJson, sha256, type JsonValue } from '../../core/hash.js';

/** The stored payload. */
export const RawOwnTracks = z.strictObject({
  v: z.literal(1),
  /** sources.account_ref (`<user>/<device>`): part of every key. */
  account: z.string().min(1),
  /** The user and device the request named (`?u=&d=`, `X-Limit-U`/`X-Limit-D`, the topic or the Basic user). */
  user: z.string().nullable(),
  device: z.string().nullable(),
  /** When the listener stored it (the server's clock). */
  received_at: z.iso.datetime(),
  /** The OwnTracks message as posted (`_type` location, transition, waypoint(s), status, lwt, …), or `unparsed`. */
  message: z.record(z.string(), z.unknown()),
});
export type RawOwnTracks = z.infer<typeof RawOwnTracks>;

type Fields = Readonly<Record<string, unknown>>;

/** The message's `_type`, else `unknown`. */
export function messageType(m: Fields): string {
  const t = m['_type'];
  return typeof t === 'string' && t !== '' ? t : 'unknown';
}

/** A finite number field (a numeric string too), else null. */
export function num(m: Fields, k: string): number | null {
  const v = m[k];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** A non-empty string field, else null. */
export function str(m: Fields, k: string): string | null {
  const v = m[k];
  return typeof v === 'string' && v !== '' ? v : null;
}

export function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : [];
}

/** The message's own time (`tst`, Unix seconds), else null. */
export function tstOf(m: Fields): number | null {
  const t = num(m, 'tst');
  return t === null || t <= 0 ? null : Math.trunc(t);
}

/** sha256 (16 hex digits) of the message without `created_at` (when the message was built, not what it says). */
function bodyHash(m: Fields): string {
  const { created_at: _c, ...rest } = m;
  try {
    return sha256(canonicalJson(rest as JsonValue)).toString('hex').slice(0, 16);
  } catch {
    return sha256(JSON.stringify(rest).toWellFormed()).toString('hex').slice(0, 16);
  }
}

/**
 * raw_inbound.external_id, the dedup key within the source's account: a phone that lost the answer posts the same
 * message again, and it is stored once. A location is its fix time (`location:<tst>`: a second message with the same
 * fix time is the same fix, e.g. a manual publish of it); a transition its time, event and region; an lwt its time;
 * anything else its type, time and the hash of its body.
 */
export function ownTracksExternalId(m: Fields): string {
  const type = messageType(m);
  const tst = tstOf(m);
  if (type === 'location' && tst !== null) return `location:${tst}`;
  if (type === 'transition' && tst !== null) {
    return `transition:${tst}:${str(m, 'event') ?? '-'}:${str(m, 'rid') ?? str(m, 'desc') ?? '-'}`;
  }
  if (type === 'lwt' && tst !== null) return `lwt:${tst}`;
  return `${type}:${tst ?? '-'}:${bodyHash(m)}`;
}

/** The conversation (and thread) every message of a device belongs to: `owntracks:<user>/<device>`. */
export function ownTracksConversationKey(account: string): string {
  return `owntracks:${account}`;
}

/** A location fix read from a stored payload. */
export interface LocationFix {
  at: Date;
  lat: number;
  lon: number;
  /** Horizontal accuracy in metres, when given. */
  acc: number | null;
  /** The phone's regions it is in (`inregions`). */
  regions: string[];
  ssid: string | null;
}

/** The fix of a stored `location` message with coordinates, else null. */
export function locationFix(payload: unknown): LocationFix | null {
  const p = RawOwnTracks.safeParse(payload);
  if (!p.success) return null;
  const m = p.data.message;
  if (messageType(m) !== 'location') return null;
  const lat = num(m, 'lat');
  const lon = num(m, 'lon');
  if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const tst = tstOf(m);
  return { at: tst === null ? new Date(p.data.received_at) : new Date(tst * 1000), lat, lon, acc: num(m, 'acc'),
    regions: strings(m['inregions']), ssid: str(m, 'SSID') };
}

/** A region the owner defined on the phone (a `waypoint`, or one of a `waypoints` list). */
export interface RegionDef {
  name: string;
  lat: number;
  lon: number;
  /** Radius in metres (0 for a beacon region). */
  rad: number;
  /** When it was defined (its `tst`): the latest definition of a name wins. */
  at: number;
}

export function regionDefs(payload: unknown): RegionDef[] {
  const p = RawOwnTracks.safeParse(payload);
  if (!p.success) return [];
  const m = p.data.message;
  const type = messageType(m);
  const list: unknown[] = type === 'waypoint' ? [m] : type === 'waypoints' && Array.isArray(m['waypoints']) ? m['waypoints'] : [];
  const out: RegionDef[] = [];
  for (const w of list) {
    if (w === null || typeof w !== 'object' || Array.isArray(w)) continue;
    const o = w as Record<string, unknown>;
    const name = str(o, 'desc');
    const lat = num(o, 'lat');
    const lon = num(o, 'lon');
    if (name === null || lat === null || lon === null) continue;
    out.push({ name, lat, lon, rad: Math.max(0, num(o, 'rad') ?? 0), at: tstOf(o) ?? 0 });
  }
  return out;
}

/** A transition (enter or leave a region) read from a stored payload. */
export interface RegionTransition {
  at: Date;
  event: 'enter' | 'leave';
  region: string;
}

export function regionTransition(payload: unknown): RegionTransition | null {
  const p = RawOwnTracks.safeParse(payload);
  if (!p.success) return null;
  const m = p.data.message;
  const event = str(m, 'event');
  if (messageType(m) !== 'transition' || (event !== 'enter' && event !== 'leave')) return null;
  const tst = tstOf(m);
  return { at: tst === null ? new Date(p.data.received_at) : new Date(tst * 1000), event, region: str(m, 'desc') ?? str(m, 'rid') ?? '?' };
}
