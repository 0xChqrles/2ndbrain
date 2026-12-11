// normalizeOwnTracks: raw_inbound payload → a normalized location event (ARCHITECTURE.md §7.2, §7.4; D-385).
//
// Pure and deterministic like the other normalizers. A location message is the owner's own data, not a message to or
// from anyone: direction `internal`, no author, every message of a device in one conversation and thread
// (`owntracks:<user>/<device>`), its object key the conversation key and its dedup key, version 1 (an OwnTracks message
// is never edited). occurred_at is the message's `tst` (the fix time), else when it arrived. The text is one short line
// (searchable); the fields the timeline and `sbrain location` read ride in `document`. `no_triage: location`: stored and
// searchable, never Q-read, never absorbed point by point.

import { sha256 } from '../../core/hash.js';
import { messageType, num, ownTracksConversationKey, ownTracksExternalId, RawOwnTracks, str, strings, tstOf } from './raw.js';

/** What a location event carries besides its text (the normalize record's `document`). */
export interface LocationDocument {
  [k: string]: string | number | boolean | string[] | null;
  /** The OwnTracks `_type`. */
  type: string;
  lat: number | null;
  lon: number | null;
  /** Accuracy, altitude and vertical accuracy in metres; velocity in km/h; course in degrees. */
  acc: number | null;
  alt: number | null;
  vac: number | null;
  vel: number | null;
  cog: number | null;
  /** Battery level in percent and its state (`unknown`, `unplugged`, `charging`, `full`). */
  batt: number | null;
  battery_state: string | null;
  /** The phone's connectivity: `wifi`, `mobile` or `offline`. */
  conn: string | null;
  ssid: string | null;
  bssid: string | null;
  /** The regions the phone is in (location), or the region of a transition or waypoint. */
  regions: string[];
  /** What made the phone send it (`t`: p ping, c region, b beacon, r response, u manual, t timer, v monitoring). */
  trigger: string | null;
  /** Monitoring mode (`m`: 1 significant, 2 move, 0 quiet, -1 manual). */
  monitoring: number | null;
  /** The tracker id (`tid`, two letters). */
  tid: string | null;
  /** A transition's `enter` / `leave`. */
  event: string | null;
  /** A region's radius in metres (waypoint, transition when given). */
  rad: number | null;
  /** The message's `tst` as ISO 8601, null when it has none. */
  tst: string | null;
  /** The source account (`<user>/<device>`). */
  account: string;
}

export interface NormalizedOwnTracksEvent {
  kind: 'message';
  objectKey: string;
  objectVersion: 1;
  occurredAt: string;
  direction: 'internal';
  threadKey: string;
  conversation: { key: string; type: 'location'; title: string };
  author: null;
  text: string;
  contentHash: string;
  permalink: null;
  mentionsOwner: false;
  forwarded: null;
  badges: string[];
  noTriage: 'location';
  document: LocationDocument;
}

const BATTERY: Readonly<Record<number, string>> = { 0: 'unknown', 1: 'unplugged', 2: 'charging', 3: 'full' };
const CONN: Readonly<Record<string, string>> = { w: 'wifi', m: 'mobile', o: 'offline' };

const coord = (v: number): string => v.toFixed(5);

/** The event's one line of text (English, like the agents' tools). */
function textOf(d: LocationDocument, m: Readonly<Record<string, unknown>>): string {
  const at = d.lat !== null && d.lon !== null ? `${coord(d.lat)}, ${coord(d.lon)}${d.acc !== null ? ` ±${Math.round(d.acc)} m` : ''}` : null;
  switch (d.type) {
    case 'location':
      return ['Location', at, d.regions.length > 0 ? `in ${d.regions.join(', ')}` : null,
        d.vel !== null && d.vel > 0 ? `${Math.round(d.vel)} km/h` : null, d.ssid !== null ? `wifi ${d.ssid}` : null,
        d.batt !== null ? `battery ${Math.round(d.batt)}%` : null].filter((x) => x !== null).join(' · ');
    case 'transition':
      return [`${d.event === 'leave' ? 'Left' : d.event === 'enter' ? 'Entered' : 'Transition'} ${d.regions[0] ?? 'a region'}`, at]
        .filter((x) => x !== null).join(' · ');
    case 'waypoint':
      return [`Region ${d.regions[0] ?? '?'} defined`, at, d.rad !== null ? `radius ${Math.round(d.rad)} m` : null]
        .filter((x) => x !== null).join(' · ');
    case 'waypoints':
      return `Regions on the phone: ${d.regions.length > 0 ? d.regions.join(', ') : 'none'}`;
    case 'lwt':
      return 'OwnTracks: the phone lost its connection';
    case 'status':
      return 'OwnTracks status';
    case 'unparsed':
      return 'OwnTracks: a body that is not JSON';
    default:
      return `OwnTracks ${d.type}${str(m, 'desc') ? `: ${str(m, 'desc')}` : ''}`;
  }
}

export function normalizeOwnTracks(input: unknown): NormalizedOwnTracksEvent {
  const raw = RawOwnTracks.parse(input);
  const m = raw.message;
  const type = messageType(m);
  const tst = tstOf(m);
  const bs = num(m, 'bs');
  const connCode = str(m, 'conn');
  const waypoints = type === 'waypoints' && Array.isArray(m['waypoints'])
    ? (m['waypoints'] as unknown[]).flatMap((w) => (w !== null && typeof w === 'object' && typeof (w as { desc?: unknown }).desc === 'string'
      ? [(w as { desc: string }).desc] : []))
    : [];
  const regions = type === 'location' ? strings(m['inregions'])
    : type === 'transition' || type === 'waypoint' ? [str(m, 'desc') ?? str(m, 'rid')].filter((x): x is string => x !== null)
    : waypoints;
  const document: LocationDocument = {
    type, lat: num(m, 'lat'), lon: num(m, 'lon'), acc: num(m, 'acc'), alt: num(m, 'alt'), vac: num(m, 'vac'),
    vel: num(m, 'vel'), cog: num(m, 'cog'), batt: num(m, 'batt'), battery_state: bs === null ? null : BATTERY[bs] ?? String(bs),
    conn: connCode === null ? null : CONN[connCode] ?? connCode, ssid: str(m, 'SSID'), bssid: str(m, 'BSSID'), regions,
    trigger: str(m, 't'), monitoring: num(m, 'm'), tid: str(m, 'tid'), event: str(m, 'event'), rad: num(m, 'rad'),
    tst: tst === null ? null : new Date(tst * 1000).toISOString(), account: raw.account,
  };
  const key = ownTracksConversationKey(raw.account);
  const text = textOf(document, m);
  return {
    kind: 'message', objectKey: `${key}:${ownTracksExternalId(m)}`, objectVersion: 1,
    occurredAt: tst === null ? new Date(raw.received_at).toISOString() : new Date(tst * 1000).toISOString(),
    direction: 'internal', threadKey: key, conversation: { key, type: 'location', title: `OwnTracks ${raw.account}` },
    author: null, text, contentHash: sha256(text).toString('hex'), permalink: null, mentionsOwner: false, forwarded: null,
    badges: [], noTriage: 'location', document,
  };
}
