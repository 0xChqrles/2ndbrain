// Static assets of the web cockpit (D-202): the stylesheet, the one script, the service worker, the manifest and the
// icons. No inline script or style anywhere (CSP `default-src 'self'`), no remote resource, no build step. The icons
// are PNGs drawn here and encoded with zlib, so nothing binary is committed.

import { crc32, deflateSync } from 'node:zlib';
import { KNOWLEDGE_CSS, KNOWLEDGE_JS } from './knowledge/index.js';

export const APP_CSS = `
:root { color-scheme: light dark; --bg: #f6f7f9; --fg: #1d2433; --muted: #5b6475; --card: #fff; --line: #d9dde5;
  --accent: #2f5bd3; --ok: #1f7a3a; --err: #b42318; }
@media (prefers-color-scheme: dark) { :root { --bg: #11151d; --fg: #e6e9ef; --muted: #9aa3b5; --card: #1a202b;
  --line: #2c3443; --accent: #7ea2ff; --ok: #5fcf86; --err: #ff8a80; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.45 -apple-system, system-ui, sans-serif;
  padding-bottom: env(safe-area-inset-bottom); }
header { position: sticky; top: 0; display: flex; gap: 1rem; align-items: center; padding: .6rem 1rem;
  padding-top: max(.6rem, env(safe-area-inset-top)); background: var(--card); border-bottom: 1px solid var(--line); z-index: 1; }
header nav { display: flex; gap: .8rem; overflow-x: auto; }
header nav a { color: var(--muted); text-decoration: none; }
header nav a[aria-current="page"] { color: var(--fg); font-weight: 600; }
main { max-width: 46rem; margin: 0 auto; padding: 1rem; }
h1 { font-size: 1.25rem; margin: .2rem 0 1rem; } h2 { font-size: 1.05rem; margin: 1.4rem 0 .6rem; }
.item { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: .8rem; margin: 0 0 .8rem; }
.meta { color: var(--muted); font-size: .85rem; }
pre { white-space: pre-wrap; word-break: break-word; font: 14px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; margin: .4rem 0; }
.msg { margin: 0 0 .8rem; padding: .6rem .8rem; border-radius: 10px; border: 1px solid var(--line); background: var(--card); }
.msg.owner { border-left: 4px solid var(--accent); }
.msg .who { font-size: .8rem; color: var(--muted); margin-bottom: .2rem; }
.msg p { margin: .4rem 0; } .msg pre { background: var(--bg); padding: .5rem; border-radius: 6px; overflow-x: auto; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .92em; }
form { margin: .4rem 0; } form.inline { display: inline; }
.buttons { display: flex; gap: .5rem; flex-wrap: wrap; margin-top: .6rem; }
button, select, input[type=text], textarea { font: inherit; border-radius: 8px; border: 1px solid var(--line);
  background: var(--card); color: var(--fg); padding: .5rem .8rem; }
button { cursor: pointer; } button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
button.danger { color: var(--err); border-color: var(--err); }
textarea { width: 100%; min-height: 6rem; }
.notice { padding: .6rem .8rem; border-radius: 8px; border: 1px solid var(--line); }
.notice.ok { border-color: var(--ok); color: var(--ok); } .notice.error { border-color: var(--err); color: var(--err); }
a { color: var(--accent); }
` + KNOWLEDGE_CSS;

/** The cockpit's only script: the service worker, push enrolment, and confirm prompts. No rendering of content. */
export const APP_JS = `'use strict';
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});
document.addEventListener('submit', function (e) {
  var f = e.target;
  if (f && f.dataset && f.dataset.confirm && !window.confirm(f.dataset.confirm)) e.preventDefault();
});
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
` + KNOWLEDGE_JS;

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
  background_color: '#1d2433', theme_color: '#1d2433',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }],
});

/** A square PNG: a dark background with a light ring and dot (the app icon). */
export function iconPng(size: number): Buffer {
  const rows: Buffer[] = [];
  const c = size / 2;
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - c, y + 0.5 - c) / size;
      const ring = d > 0.24 && d < 0.32;
      const dot = d < 0.1;
      const [r, g, b] = ring || dot ? [126, 162, 255] : [29, 36, 51];
      row.set([r, g, b, 255], 1 + x * 4);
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
