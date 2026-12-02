// Device pairing and sessions for the web cockpit (D-201). No passwords and no third party:
//
//   sbrain cockpit pair      a one-time code (32 random bytes), valid 10 min; only its SHA-256 is stored
//   GET  /pair?code=…        shows a confirm form (a GET never redeems: link previewers and prefetchers fetch links)
//   POST /pair               redeems the code once: a device row and a session cookie (32 random bytes; only its
//                            SHA-256 is stored), HttpOnly, SameSite=Strict, Secure except on plain http to localhost
//   every other request      the cookie → a live (not revoked) device; POSTs also need the device's form token and a
//                            same-origin Origin header (CSRF, D-201)
//   sbrain cockpit revoke    the device and its push subscriptions are gone at once
//
// The cookie is the owner's credential for this surface. A `needs_step_up` card still needs the CLI (D-201).

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db, Sql } from '../../core/db.js';

export const PAIRING_TTL_MS = 10 * 60_000;
export const COOKIE_NAME = 'sb_dev';
/** last_seen_at is written at most this often per device. */
const SEEN_EVERY_MS = 5 * 60_000;

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();
const token = (): string => randomBytes(32).toString('base64url');

export interface Device {
  id: string;
  name: string;
  csrf: string;
}

/** A new one-time pairing code (returned once, stored hashed). */
export async function createPairingCode(sql: Db, now: Date): Promise<{ code: string; expiresAt: Date }> {
  const code = token();
  const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS);
  await sql`INSERT INTO web_pairing_codes (code_hash, created_at, expires_at) VALUES (${sha(code)}, ${now}, ${expiresAt})`;
  return { code, expiresAt };
}

/** Whether a code is live (for the GET confirm page; nothing is consumed). */
export async function pairingCodeLive(sql: Db, code: string, now: Date): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(code)) return false;
  const [r] = await sql`SELECT 1 FROM web_pairing_codes WHERE code_hash = ${sha(code)} AND used_at IS NULL AND expires_at > ${now}`;
  return r !== undefined;
}

/** Redeems a code once: the new device and its cookie token. Null for an unknown, used or expired code. */
export async function redeemPairingCode(sql: Sql, code: string, name: string, now: Date)
  : Promise<{ device: Device; cookieToken: string } | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(code)) return null;
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) || 'device';
  return sql.begin(async (tx) => {
    const [c] = await tx<{ code_hash: Buffer }[]>`
      SELECT code_hash FROM web_pairing_codes WHERE code_hash = ${sha(code)} AND used_at IS NULL AND expires_at > ${now}
      FOR UPDATE`;
    if (!c) return null;
    const cookieToken = token();
    const csrf = token();
    const [d] = await tx<{ id: string }[]>`
      INSERT INTO web_devices (token_hash, csrf_token, name, created_at, last_seen_at)
      VALUES (${sha(cookieToken)}, ${csrf}, ${clean}, ${now}, ${now}) RETURNING id`;
    if (!d) throw new Error('device insert failed');
    await tx`UPDATE web_pairing_codes SET used_at = ${now}, device_id = ${d.id} WHERE code_hash = ${c.code_hash}`;
    return { device: { id: d.id, name: clean, csrf }, cookieToken };
  });
}

/** The live device a cookie token belongs to, or null. */
export async function authenticate(sql: Db, cookieToken: string | null, now: Date): Promise<Device | null> {
  if (!cookieToken || !/^[A-Za-z0-9_-]{43}$/.test(cookieToken)) return null;
  const [d] = await sql<{ id: string; name: string; csrf_token: string; last_seen_at: Date | null }[]>`
    SELECT id, name, csrf_token, last_seen_at FROM web_devices WHERE token_hash = ${sha(cookieToken)} AND revoked_at IS NULL`;
  if (!d) return null;
  if (d.last_seen_at === null || now.getTime() - d.last_seen_at.getTime() > SEEN_EVERY_MS) {
    await sql`UPDATE web_devices SET last_seen_at = ${now} WHERE id = ${d.id}`;
  }
  return { id: d.id, name: d.name, csrf: d.csrf_token };
}

/** Constant-time comparison of the form token. */
export function csrfOk(device: Device, presented: string | null | undefined): boolean {
  if (typeof presented !== 'string' || presented.length !== device.csrf.length) return false;
  return timingSafeEqual(Buffer.from(presented), Buffer.from(device.csrf));
}

export interface DeviceRow {
  id: string;
  name: string;
  created_at: Date;
  last_seen_at: Date | null;
  revoked_at: Date | null;
  push: number;
}

export async function listDevices(sql: Db): Promise<DeviceRow[]> {
  return sql<DeviceRow[]>`
    SELECT d.id, d.name, d.created_at, d.last_seen_at, d.revoked_at,
           (SELECT count(*)::int FROM web_push_subscriptions s WHERE s.device_id = d.id) AS push
    FROM web_devices d ORDER BY d.created_at`;
}

/** Revokes a device (its cookie stops working at once) and drops its push subscriptions. */
export async function revokeDevice(sql: Sql, deviceId: string, now: Date): Promise<boolean> {
  return sql.begin(async (tx) => {
    const r = await tx`UPDATE web_devices SET revoked_at = ${now} WHERE id = ${deviceId} AND revoked_at IS NULL RETURNING id`;
    await tx`DELETE FROM web_push_subscriptions WHERE device_id = ${deviceId}`;
    return r.length === 1;
  });
}

/** `Set-Cookie` for a device session. Secure unless the request is plain http to this host (local development). */
export function sessionCookie(cookieToken: string, secure: boolean): string {
  return `${COOKIE_NAME}=${cookieToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${400 * 86400}${secure ? '; Secure' : ''}`;
}

export function readCookie(header: string | undefined, name = COOKIE_NAME): string | null {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=') || null;
  }
  return null;
}
