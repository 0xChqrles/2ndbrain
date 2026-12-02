// Web Push crypto (D-204): RFC 8291 Appendix A's test vector, decryption round trip, VAPID JWT shape and signature,
// the push-service allowlist and the sender's handling of 201 / 404 / 410 / errors.
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { webOptionsFromEnv } from '../src/cockpit/web/index.js';
import { allowedEndpoint, b64u, createPushSender, encryptPayload, loadOrCreateVapid, unb64u, vapidAuthorization } from '../src/cockpit/web/push.js';

// RFC 8291 Appendix A.
const A = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  out: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

/** The receiving side (RFC 8291 §3.4), to check a round trip with random keys. */
function decrypt(body: Buffer, uaPrivate: Buffer, uaPublic: Buffer, auth: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  const idlen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivate);
  const secret = ecdh.computeSecret(asPublic);
  const h = (k: Buffer, d: Buffer): Buffer => createHmac('sha256', k).update(d).digest();
  const ikm = h(h(auth, secret), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = h(salt, ikm);
  const cek = h(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = h(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const padded = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  expect(padded.at(-1)).toBe(2);
  return padded.subarray(0, padded.length - 1);
}

describe('web cockpit config', () => {
  it('on by default on loopback; off, moved, or given a public https URL by env', () => {
    expect(webOptionsFromEnv({})).toEqual({ host: '127.0.0.1', port: 8792, publicUrl: null, push: true, pushSubject: null });
    expect(webOptionsFromEnv({ SBRAIN_WEB: 'off' })).toBeNull();
    expect(webOptionsFromEnv({ SBRAIN_COCKPIT_URL: 'https://box.tail1234.ts.net/', SBRAIN_WEB_PUSH: 'off' }))
      .toMatchObject({ publicUrl: 'https://box.tail1234.ts.net', push: false });
    expect(() => webOptionsFromEnv({ SBRAIN_COCKPIT_URL: 'http://box.tail1234.ts.net' })).toThrow(/https origin/);
    expect(() => webOptionsFromEnv({ SBRAIN_COCKPIT_URL: 'https://box.example/x?y' })).toThrow(/https origin/);
    expect(() => webOptionsFromEnv({ SBRAIN_WEB_PORT: 'nope' })).toThrow(/port/);
  });
});

describe('web push crypto', () => {
  it('matches RFC 8291 Appendix A byte for byte', () => {
    const out = encryptPayload({ plaintext: Buffer.from(A.plaintext), uaPublic: unb64u(A.uaPublic), authSecret: unb64u(A.auth),
      asPrivate: unb64u(A.asPrivate), salt: unb64u(A.salt) });
    expect(b64u(out)).toBe(A.out);
    expect(decrypt(out, unb64u(A.uaPrivate), unb64u(A.uaPublic), unb64u(A.auth)).toString()).toBe(A.plaintext);
  });

  it('round-trips with fresh keys; refuses a bad key or secret', () => {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const auth = Buffer.alloc(16, 7);
    const msg = Buffer.from(JSON.stringify({ title: 'sbrain', body: 'A card waits', url: '/card/x' }));
    const out = encryptPayload({ plaintext: msg, uaPublic: ua.getPublicKey(), authSecret: auth });
    expect(decrypt(out, ua.getPrivateKey(), ua.getPublicKey(), auth).equals(msg)).toBe(true);
    expect(() => encryptPayload({ plaintext: msg, uaPublic: Buffer.alloc(65), authSecret: auth })).toThrow(/p256dh/);
    expect(() => encryptPayload({ plaintext: msg, uaPublic: ua.getPublicKey(), authSecret: Buffer.alloc(8) })).toThrow(/auth/);
  });

  it('VAPID: one key pair per host (0600), an ES256 JWT for the endpoint origin that verifies', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-vapid-'));
    try {
      const file = join(dir, 'web', 'vapid.json');
      const k = loadOrCreateVapid(file);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(loadOrCreateVapid(file).publicKey).toBe(k.publicKey); // stable
      // A truncated or corrupt file is moved aside and replaced: serve still starts.
      writeFileSync(file, '');
      const fresh = loadOrCreateVapid(file);
      expect(fresh.publicKey).not.toBe(k.publicKey);
      expect(readdirSync(join(dir, 'web')).filter((f) => f.startsWith('vapid.json.corrupt-'))).toHaveLength(1);
      expect(loadOrCreateVapid(file).publicKey).toBe(fresh.publicKey);
      expect(unb64u(k.publicKey)).toHaveLength(65);
      const now = new Date('2026-12-02T10:00:00Z');
      const h = vapidAuthorization(k, 'https://fcm.googleapis.com/fcm/send/abc', 'mailto:owner@sbrain.invalid', now);
      const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h);
      expect(m?.[4]).toBe(k.publicKey);
      expect(JSON.parse(unb64u(m![2]!).toString())).toEqual({ aud: 'https://fcm.googleapis.com', exp: now.getTime() / 1000 + 12 * 3600,
        sub: 'mailto:owner@sbrain.invalid' });
      const pub = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(unb64u(k.publicKey).subarray(1, 33)),
        y: b64u(unb64u(k.publicKey).subarray(33)) }, format: 'jwk' });
      expect(verify('sha256', Buffer.from(`${m![1]}.${m![2]}`), { key: pub, dsaEncoding: 'ieee-p1363' }, unb64u(m![3]!))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('posts only to known push services; 404/410 mean gone, errors are failures', async () => {
    expect(allowedEndpoint('https://fcm.googleapis.com/fcm/send/x')).toBe(true);
    expect(allowedEndpoint('https://web.push.apple.com/QGx')).toBe(true);
    expect(allowedEndpoint('https://attacker.example/push')).toBe(false);
    expect(allowedEndpoint('http://fcm.googleapis.com/x')).toBe(false);
    expect(allowedEndpoint('https://fcm.googleapis.com:8443/x')).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-vapid-'));
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: b64u(ua.getPublicKey()), auth: b64u(Buffer.alloc(16, 1)) };
    const seen: { url: string; headers: Record<string, string> }[] = [];
    let status = 201;
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: init.headers as Record<string, string> });
      if (status === 0) throw new Error('down');
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    try {
      const s = createPushSender({ keys: loadOrCreateVapid(join(dir, 'v.json')), subject: 'mailto:owner@sbrain.invalid', fetch: fake });
      const msg = { title: 'Card', body: 'Reply to Alex', url: '/card/1' };
      expect(await s.send(sub, msg)).toBe('sent');
      expect(seen[0]?.headers).toMatchObject({ 'Content-Encoding': 'aes128gcm', TTL: '86400', Urgency: 'normal' });
      status = 410;
      expect(await s.send(sub, msg)).toBe('gone');
      status = 500;
      expect(await s.send(sub, msg)).toBe('failed');
      status = 0;
      expect(await s.send(sub, msg)).toBe('failed');
      expect(await s.send({ ...sub, endpoint: 'https://attacker.example/x' }, msg)).toBe('gone');
      expect(seen).toHaveLength(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
