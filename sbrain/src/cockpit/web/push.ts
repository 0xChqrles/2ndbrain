// Web Push for the cockpit (M3, issue #44; D-204), with node:crypto only (no dependency):
//
//   RFC 8291  message encryption: ECDH P-256 with the subscription's key, HKDF with its auth secret, aes128gcm
//   RFC 8188  the aes128gcm content coding (one record: salt · rs · keyid header, then AES-128-GCM)
//   RFC 8292  VAPID: an ES256 JWT for the push service's origin, signed with a key pair made once on this host
//   RFC 8030  the POST to the subscription endpoint (TTL, Urgency); 404/410 mean the subscription is gone
//
// The payload is a short title/body/URL the service worker (/sw.js) shows; it never carries a decision. A push only
// tells the owner to open the cockpit, where cards are shown and decided as usual.

import { createECDH, createHmac, createPrivateKey, createCipheriv, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const b64u = (b: Uint8Array): string => Buffer.from(b).toString('base64url');
export const unb64u = (s: string): Buffer => Buffer.from(s, 'base64url');

const hmac = (key: Uint8Array, data: Uint8Array): Buffer => createHmac('sha256', key).update(data).digest();

/** RFC 5869 HKDF with SHA-256, for outputs of at most 32 bytes (one block). */
function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Buffer {
  const prk = hmac(salt, ikm);
  return hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length);
}

export interface EncryptInput {
  plaintext: Uint8Array;
  /** The subscription's `p256dh` key: a 65-byte uncompressed P-256 point. */
  uaPublic: Uint8Array;
  /** The subscription's 16-byte `auth` secret. */
  authSecret: Uint8Array;
  /** Test hooks (RFC 8291 Appendix A): a fixed sender key pair and salt. Fresh random ones otherwise. */
  asPrivate?: Uint8Array;
  salt?: Uint8Array;
  /** Record size (RFC 8188); default 4096. */
  rs?: number;
}

/** The aes128gcm body of one push message (RFC 8291 §3.4: one record, padding delimiter 0x02). */
export function encryptPayload(i: EncryptInput): Buffer {
  if (i.uaPublic.length !== 65 || i.uaPublic[0] !== 4) throw new Error('bad p256dh key');
  if (i.authSecret.length !== 16) throw new Error('bad auth secret');
  const rs = i.rs ?? 4096;
  if (i.plaintext.length + 17 > rs) throw new Error('payload too large for one record');
  const ecdh = createECDH('prime256v1');
  if (i.asPrivate) ecdh.setPrivateKey(i.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = i.salt ?? randomBytes(16);
  if (salt.length !== 16) throw new Error('bad salt');
  const ecdhSecret = ecdh.computeSecret(i.uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), i.uaPublic, asPublic]);
  const ikm = hkdf(i.authSecret, ecdhSecret, keyInfo, 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([i.plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  Buffer.from(salt).copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

// ─────────────────────────────── VAPID (RFC 8292) ───────────────────────────────

export interface VapidKeys {
  /** The application server key the browser subscribes with: 65-byte uncompressed point, base64url. */
  publicKey: string;
  privateKey: KeyObject;
}

interface StoredVapid { v: 1; jwk: { kty: 'EC'; crv: 'P-256'; d: string; x: string; y: string } }

const validStored = (v: unknown): v is StoredVapid => {
  const j = (v as { jwk?: Record<string, unknown> } | null)?.jwk;
  return typeof j === 'object' && j !== null && j['kty'] === 'EC' && j['crv'] === 'P-256'
    && ['d', 'x', 'y'].every((k) => typeof j[k] === 'string' && (j[k] as string).length > 0);
};

/**
 * Loads the VAPID key pair from `file`, or makes one (0600) the first time. Written atomically (a temp file renamed),
 * so a crash can't leave a truncated key; a file that is unreadable as a key anyway is moved aside
 * (`vapid.json.corrupt-<ms>`) and replaced, so serve still starts. Devices then re-enable push once, since their
 * subscriptions were made for the old key.
 */
export function loadOrCreateVapid(file: string): VapidKeys {
  let stored: StoredVapid | null = null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (validStored(parsed)) stored = parsed;
    else renameSync(file, `${file}.corrupt-${Date.now()}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') renameSync(file, `${file}.corrupt-${Date.now()}`);
  }
  if (stored === null) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = privateKey.export({ format: 'jwk' }) as StoredVapid['jwk'];
    stored = { v: 1, jwk: { kty: 'EC', crv: 'P-256', d: jwk.d, x: jwk.x, y: jwk.y } };
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  }
  chmodSync(file, 0o600);
  const privateKey = createPrivateKey({ key: stored.jwk, format: 'jwk' });
  const publicKey = b64u(Buffer.concat([Buffer.from([4]), unb64u(stored.jwk.x), unb64u(stored.jwk.y)]));
  return { publicKey, privateKey };
}

/** `Authorization: vapid t=<jwt>, k=<key>` for an endpoint (the JWT's `aud` is the endpoint's origin). */
export function vapidAuthorization(keys: VapidKeys, endpoint: string, subject: string, now: Date, ttlSec = 12 * 3600): string {
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now.getTime() / 1000) + ttlSec,
    sub: subject })));
  const sig = sign('sha256', Buffer.from(`${header}.${claims}`), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${keys.publicKey}`;
}

// ─────────────────────────────── sending (RFC 8030) ───────────────────────────────

/**
 * Push services the cockpit posts to. A subscription for any other host is refused when it is stored, so a paired
 * device can't make the server POST to an arbitrary URL.
 */
const PUSH_HOSTS: readonly RegExp[] = [
  /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /(^|\.)push\.apple\.com$/,
  /(^|\.)notify\.windows\.com$/,
];

export function allowedEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && u.port === '' && PUSH_HOSTS.some((r) => r.test(u.hostname));
  } catch {
    return false;
  }
}

export interface PushMessage {
  title: string;
  body: string;
  /** A path on the cockpit (`/card/<id>`, `/thread/<id>`), never an external URL. */
  url: string;
  /** Collapses older pushes of the same item on the device. */
  tag?: string;
}

export interface PushSubscriptionKeys {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type PushOutcome = 'sent' | 'gone' | 'failed';

export interface PushSender {
  send(sub: PushSubscriptionKeys, msg: PushMessage, opts?: { urgency?: 'normal' | 'high'; ttlSec?: number }): Promise<PushOutcome>;
}

export function createPushSender(o: { keys: VapidKeys; subject: string; fetch?: typeof fetch; now?: () => Date }): PushSender {
  const doFetch = o.fetch ?? fetch;
  return {
    async send(sub, msg, opts = {}) {
      if (!allowedEndpoint(sub.endpoint)) return 'gone';
      const payload = Buffer.from(JSON.stringify({ title: msg.title.slice(0, 120), body: msg.body.slice(0, 300),
        url: msg.url.startsWith('/') ? msg.url : '/', ...(msg.tag ? { tag: msg.tag.slice(0, 64) } : {}) }));
      const body = encryptPayload({ plaintext: payload, uaPublic: unb64u(sub.p256dh), authSecret: unb64u(sub.auth) });
      try {
        const res = await doFetch(sub.endpoint, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(10_000),
          headers: { Authorization: vapidAuthorization(o.keys, sub.endpoint, o.subject, (o.now ?? (() => new Date()))()),
            'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(opts.ttlSec ?? 24 * 3600),
            Urgency: opts.urgency ?? 'normal' } });
        await res.arrayBuffer().catch(() => undefined);
        if (res.status === 404 || res.status === 410) return 'gone';
        return res.ok ? 'sent' : 'failed';
      } catch {
        return 'failed';
      }
    },
  };
}
