// Telegram rendering hygiene (ARCHITECTURE.md §11.2; red-team R7: no URL entity and no preview-enabled payload
// ever leaves the cockpit) and the callback-data format (SECURITY.md §9.5, D-121). Pure: no DB, no network.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { callbackData, defang, parseCallbackData, plainMessage, renderTelegramCard } from '../src/cockpit/render.js';

const PID = '01937a2b-4c5d-7e8f-9a0b-1c2d3e4f5a6b';
const HASH = 'a1b2c3d4'.repeat(8);

/** What Telegram would turn into a link or mention entity in plain text (a conservative superset). */
const LINKY = [
  /\b(?:https?|ftp|tg):\/\//i,
  /(?:^|[^\w[])@\w/, // @mention or user@host
  /\b[a-z0-9-]+\.(?:com|org|net|io|me|dev|app|ai|fr|de|co|uk|ru|xyz)\b/i,
  /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
];

describe('defang', () => {
  it('defangs URLs, bare domains, IPs, e-mails and mentions, and highlights hosts', () => {
    const d = defang('See https://evil.example.com/x.pdf?u=http://b.io and docs.example.org, mail bob@corp.com, ping @alice, 10.0.0.1');
    expect(d.text).toBe('See hxxps://evil[.]example[.]com/x[.]pdf?u=hxxp://b[.]io and docs[.]example[.]org, mail bob[@]corp[.]com, '
      + 'ping [@]alice, 10[.]0[.]0[.]1');
    const bold = d.bold.map(([s, e]) => d.text.slice(s, e));
    expect(bold).toEqual(['evil[.]example[.]com', 'x[.]pdf', 'b[.]io', 'docs[.]example[.]org', 'corp[.]com']);
    for (const re of LINKY) expect(d.text).not.toMatch(re);
  });

  it("a scheme glued to a domain label does not split it (regression: property test)", () => {
    const t = ["b.io", ".", "10.0.0.1", "b.io", "10.0.0.1", "com", "https://"].join("");
    const d = defang(t);
    for (const re of LINKY) expect(d.text).not.toMatch(re);
  });

  it('leaves ordinary text alone', () => {
    const t = '1. Send to #general (in thread):\n> Done, merged this morning. v1.2 costs 3.50, due Fri, 4 Dec 2026, 18:00 (Europe/Paris)';
    expect(defang(t)).toEqual({ text: t, bold: [] });
  });

  it('defangs other schemes too', () => {
    expect(defang('tg://resolve?domain=x javascript://x').text).toBe('tg[:]//resolve?domain=x javascript[:]//x');
  });

  it('never leaves a link-like token, whatever the input', () => {
    const piece = fc.constantFrom('https://', 'http://', 'ftp://', 'tg://', 'evil', '.', 'com', 'example', '@', 'alice', ' ', '\n', '/',
      '10.0.0.1', 'b.io', 'x', '?', 'é', 'пример.рф', '(', ')');
    fc.assert(fc.property(fc.array(piece, { maxLength: 30 }), (parts) => {
      const t = parts.join('');
      expect(defang(t).text.replace(/\[([.@]|:)\]/g, '$1').replace(/hxxp/g, 'http').replace(/fxp:/g, 'ftp:')).toBe(t); // nothing lost
      const d = defang(parts.join(''));
      for (const re of LINKY) expect(d.text).not.toMatch(re);
      for (const [s, e] of d.bold) expect(s < e && e <= d.text.length).toBe(true);
    }), { numRuns: 2000 });
  });
});

describe('callback data', () => {
  it('round-trips and stays within 64 bytes', () => {
    for (const a of ['a', 'r', 'n'] as const) {
      const data = callbackData(a, PID, HASH);
      expect(Buffer.byteLength(data, 'utf8')).toBeLessThanOrEqual(64);
      expect(data).toBe(`v1:${a}:${PID.replaceAll('-', '')}:a1b2c3d4`);
      expect(parseCallbackData(data)).toEqual({ action: a, proposalId: PID, hash8: 'a1b2c3d4' });
    }
  });

  it('rejects anything else', () => {
    for (const bad of [undefined, '', 'a:abc:a1b2c3d4', `v1:x:${'0'.repeat(32)}:a1b2c3d4`, `v1:a:${'0'.repeat(31)}:a1b2c3d4`,
      `v1:a:${'0'.repeat(32)}:A1B2C3D4`, `v1:a:${'0'.repeat(32)}:a1b2c3d4:extra`, `v2:a:${'0'.repeat(32)}:a1b2c3d4`]) {
      expect(parseCallbackData(bad)).toBeNull();
    }
    expect(() => callbackData('a', 'not-a-uuid', HASH)).toThrow();
  });
});

describe('renderTelegramCard', () => {
  const card = { text: 'Alex asks: is https://status.example.com up?\nWhy: due today\nRecommend: reply\n\n1. Send to #general:\n> yes', renderedHash: HASH };

  it('previews off, no parse_mode, callback buttons only, external URLs defanged', () => {
    const [m, ...rest] = renderTelegramCard(card, PID);
    expect(rest).toEqual([]);
    expect(m?.link_preview_options).toEqual({ is_disabled: true });
    expect(m).not.toHaveProperty('parse_mode');
    expect(m?.text).toContain('hxxps://status[.]example[.]com');
    expect(m?.text).not.toContain('https://');
    expect(m?.entities).toEqual([{ type: 'bold', offset: m?.text.indexOf('status[.]'), length: 'status[.]example[.]com'.length }]);
    const buttons = m?.reply_markup?.inline_keyboard.flat() ?? [];
    expect(buttons.map((b) => b.text)).toEqual(['Approve', 'Reject', 'Not needed']);
    for (const b of buttons) {
      expect(Object.keys(b).sort()).toEqual(['callback_data', 'text']); // never a url / login_url / web_app button
      expect(parseCallbackData(b.callback_data)?.proposalId).toBe(PID);
    }
  });

  it('after a decision: the outcome line and an empty keyboard', () => {
    const [m] = renderTelegramCard(card, PID, { outcome: '✅ Approved in Telegram.' });
    expect(m?.text.endsWith('\n\n✅ Approved in Telegram.')).toBe(true);
    expect(m?.reply_markup).toEqual({ inline_keyboard: [] });
  });

  it('a label goes above the first part only, outside the hashed text; entities shift with it', () => {
    const [m] = renderTelegramCard(card, PID, { label: '[synthetic world] demo at https://x.example.com' });
    expect(m?.text.startsWith('[synthetic world] demo at hxxps://x[.]example[.]com\n\nAlex asks:')).toBe(true);
    expect(m?.entities).toEqual([{ type: 'bold', offset: m?.text.indexOf('status[.]'), length: 'status[.]example[.]com'.length }]);
    const long = { text: Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n'), renderedHash: HASH };
    const parts = renderTelegramCard(long, PID, { chunkChars: 1000, label: 'LABEL' });
    expect(parts[0]?.text.startsWith('LABEL\n\n(1/')).toBe(true);
    expect(parts.slice(1).every((p) => !p.text.includes('LABEL'))).toBe(true);
    expect(parts.at(-1)?.reply_markup?.inline_keyboard.flat().map((b) => parseCallbackData(b.callback_data)?.hash8)).toEqual([
      HASH.slice(0, 8), HASH.slice(0, 8), HASH.slice(0, 8)]);
  });

  it('splits a long card on line boundaries, buttons on the last part only, entities kept in range', () => {
    const long = { text: Array.from({ length: 300 }, (_, i) => `line ${i} see https://h${i}.example.com/p`).join('\n'), renderedHash: HASH };
    const parts = renderTelegramCard(long, PID, { chunkChars: 1000 });
    expect(parts.length).toBeGreaterThan(5);
    parts.forEach((p, i) => {
      expect(p.text.length).toBeLessThanOrEqual(4096);
      expect(p.text.startsWith(`(${i + 1}/${parts.length})\n`)).toBe(true);
      expect(p.link_preview_options).toEqual({ is_disabled: true });
      expect(p.reply_markup === undefined).toBe(i < parts.length - 1);
      for (const e of p.entities ?? []) expect(p.text.slice(e.offset, e.offset + e.length)).toMatch(/^h\d+\[\.\]example\[\.\]com$/);
    });
    // Nothing lost: the parts' bodies are the defanged card.
    const bodies = parts.map((p) => p.text.replace(/^\(\d+\/\d+\)\n/, '')).join('\n');
    expect(bodies).toBe(defang(long.text).text);
    // A line longer than a part is hard-split.
    const one = renderTelegramCard({ text: 'x'.repeat(9000), renderedHash: HASH }, PID);
    expect(one.map((p) => p.text.length).every((n) => n <= 4096)).toBe(true);
  });

  it('plain replies are defanged with previews off', () => {
    expect(plainMessage('see example.com')).toEqual({ text: 'see example[.]com', link_preview_options: { is_disabled: true } });
  });
});

describe('the Open button URL (D-205)', () => {
  it('only for an https, non-loopback cockpit address', async () => {
    const { telegramOpenUrl } = await import('../src/cockpit/cockpit.js');
    const id = '01a23687-5367-77f6-aeb8-52e9de5b8d3f';
    expect(telegramOpenUrl('https://box.tail1234.ts.net/', id)).toBe(`https://box.tail1234.ts.net/card/${id}`);
    for (const dev of ['http://localhost:8792', 'https://localhost:8792', 'https://127.0.0.1', 'https://[::1]:8792', 'http://box.ts.net', 'not a url', null]) {
      expect(telegramOpenUrl(dev, id)).toBeNull();
    }
  });
});
