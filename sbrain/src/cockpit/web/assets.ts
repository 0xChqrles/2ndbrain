// Static assets of the web cockpit (D-202): the stylesheet, the one script, the service worker, the manifest and the
// icons. No inline script or style anywhere (CSP `default-src 'self'`), no remote resource, no build step. The icons
// are PNGs drawn here and encoded with zlib, so nothing binary is committed.

import { crc32, deflateSync } from 'node:zlib';
import { DESIGN_CSS, ICONS } from './design.js';
import { KNOWLEDGE_CSS, KNOWLEDGE_JS } from './knowledge/index.js';
import { QUICK_CSS, QUICK_JS } from './quick.js';
import { THREAD_CSS, THREAD_JS } from './thread.js';

export { ICONS };

/** The stylesheet: the design system (design.ts), then the Knowledge section's, the live thread's and /quick's own rules. */
export const APP_CSS = DESIGN_CSS + KNOWLEDGE_CSS + THREAD_CSS + QUICK_CSS;

/**
 * The cockpit's only script: the service worker, push enrolment, confirm prompts, and three comforts of the forms
 * (Cmd or Ctrl+Enter sends, a text box grows with its text, a conversation opens at its last turn). No rendering of
 * content.
 */
export const APP_JS = `'use strict';
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});
document.addEventListener('submit', function (e) {
  var f = e.target;
  if (f && f.dataset && f.dataset.confirm && !window.confirm(f.dataset.confirm)) e.preventDefault();
});
document.addEventListener('keydown', function (e) {
  var t = e.target;
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && t && t.tagName === 'TEXTAREA' && t.form) {
    e.preventDefault();
    if (t.form.requestSubmit) t.form.requestSubmit(); else t.form.submit();
  }
});
function grow(t) { t.style.height = 'auto'; t.style.height = (t.scrollHeight + 2) + 'px'; }
document.addEventListener('input', function (e) { var t = e.target; if (t && t.tagName === 'TEXTAREA' && t.hasAttribute('data-grow')) grow(t); });
Array.prototype.forEach.call(document.querySelectorAll('textarea[data-grow]'), grow);
var end = document.querySelector('[data-end]');
if (end && !location.hash) end.scrollIntoView({ block: 'end' });
function csrf() { var m = document.querySelector('meta[name="sbrain-csrf"]'); return m ? m.content : ''; }
function b64(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  var r = atob(s), a = new Uint8Array(r.length); for (var i = 0; i < r.length; i++) a[i] = r.charCodeAt(i); return a; }
function say(t) { var el = document.getElementById('push-state'); if (el) el.textContent = t; }
var btn = document.getElementById('enable-push');
if (btn) btn.addEventListener('click', function () {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) { say('This browser has no web push (on iPhone: add to the home screen first).'); return; }
  Notification.requestPermission().then(function (p) {
    if (p !== 'granted') { say('Notifications are not allowed.'); return; }
    return navigator.serviceWorker.ready.then(function (reg) {
      return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(btn.dataset.key) });
    }).then(function (sub) {
      return fetch('/push/subscribe', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF': csrf() }, body: JSON.stringify(sub.toJSON()) });
    }).then(function (r) { say(r && r.ok ? 'Notifications on for this device.' : 'Could not register this device.'); });
  }).catch(function () { say('Could not turn notifications on.'); });
});
` + KNOWLEDGE_JS + THREAD_JS + QUICK_JS;

export const SW_JS = `'use strict';
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('push', function (e) {
  var d = {}; try { d = e.data ? e.data.json() : {}; } catch (x) { d = {}; }
  var url = typeof d.url === 'string' && d.url.charAt(0) === '/' ? d.url : '/';
  e.waitUntil(self.registration.showNotification(String(d.title || 'sbrain'), { body: String(d.body || ''),
    tag: d.tag ? String(d.tag) : undefined, data: { url: url }, icon: '/icon-192.png', badge: '/icon-192.png' }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) { if ('focus' in list[i]) { list[i].navigate(url); return list[i].focus(); } }
    return self.clients.openWindow(url);
  }));
});
`;

export const MANIFEST = JSON.stringify({
  name: 'sbrain cockpit', short_name: 'sbrain', start_url: '/', scope: '/', display: 'standalone',
  background_color: '#08090a', theme_color: '#08090a',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }],
});

/** A square PNG: the mark (a ring, its centre dot in the signal colour, one satellite) on the cockpit's ground. */
export function iconPng(size: number): Buffer {
  const rows: Buffer[] = [];
  const c = size / 2;
  const bg = [8, 9, 10];
  const ink = [237, 236, 231];
  const hot = [255, 91, 31];
  /** Coverage of a shape at a signed distance from its edge, in pixels (one pixel of smoothing). */
  const cover = (d: number): number => Math.min(1, Math.max(0, 0.5 - d));
  const sat = { x: c + size * 0.28 * Math.cos(-Math.PI / 4), y: c + size * 0.28 * Math.sin(-Math.PI / 4) };
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const d = Math.hypot(px - c, py - c);
      const ds = Math.hypot(px - sat.x, py - sat.y);
      let col = bg;
      const mix = (to: number[], k: number): void => { col = col.map((v, i) => Math.round(v + ((to[i] ?? 0) - v) * k)); };
      mix(ink, cover(Math.abs(d - size * 0.28) - size * 0.022)); // the ring
      mix(bg, cover(ds - size * 0.085)); // a gap around the satellite
      mix(ink, cover(ds - size * 0.05)); // the satellite
      mix(hot, cover(d - size * 0.085)); // the centre
      row.set([col[0] ?? 0, col[1] ?? 0, col[2] ?? 0, 255], 1 + x * 4);
    }
    rows.push(row);
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
