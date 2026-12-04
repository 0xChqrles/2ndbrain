// Telegram rendering of cards (the text as the gate wrote it, links and previews normal: D-252) and the callback-data
// format (ACTIONS.md §9.5, D-121). Pure: no DB, no network.

import { describe, expect, it } from 'vitest';
import { callbackData, parseCallbackData, plainMessage, renderTelegramCard } from '../src/cockpit/render.js';

const PID = '01937a2b-4c5d-7e8f-9a0b-1c2d3e4f5a6b';
const HASH = 'a1b2c3d4'.repeat(8);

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

  it('the card text as is, links and previews normal, no parse_mode, callback buttons', () => {
    const [m, ...rest] = renderTelegramCard(card, PID);
    expect(rest).toEqual([]);
    expect(m?.text).toBe(card.text);
    expect(m).not.toHaveProperty('parse_mode');
    expect(m).not.toHaveProperty('link_preview_options');
    expect(m).not.toHaveProperty('entities');
    const buttons = m?.reply_markup?.inline_keyboard.flat() ?? [];
    expect(buttons.map((b) => b.text)).toEqual(['Approve', 'Reject', 'Not needed']);
    for (const b of buttons) {
      expect(Object.keys(b).sort()).toEqual(['callback_data', 'text']);
      expect(parseCallbackData(b.callback_data)?.proposalId).toBe(PID);
    }
  });

  it('after a decision: the outcome line and an empty keyboard', () => {
    const [m] = renderTelegramCard(card, PID, { outcome: '✅ Approved in Telegram.' });
    expect(m?.text.endsWith('\n\n✅ Approved in Telegram.')).toBe(true);
    expect(m?.reply_markup).toEqual({ inline_keyboard: [] });
  });

  it('a label goes above the first part only, outside the hashed text', () => {
    const [m] = renderTelegramCard(card, PID, { label: '[synthetic world] demo at https://x.example.com' });
    expect(m?.text).toBe(`[synthetic world] demo at https://x.example.com\n\n${card.text}`);
    const long = { text: Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n'), renderedHash: HASH };
    const parts = renderTelegramCard(long, PID, { chunkChars: 1000, label: 'LABEL' });
    expect(parts[0]?.text.startsWith('LABEL\n\n(1/')).toBe(true);
    expect(parts.slice(1).every((p) => !p.text.includes('LABEL'))).toBe(true);
    expect(parts.at(-1)?.reply_markup?.inline_keyboard.flat().map((b) => parseCallbackData(b.callback_data)?.hash8)).toEqual([
      HASH.slice(0, 8), HASH.slice(0, 8), HASH.slice(0, 8)]);
  });

  it('splits a long card on line boundaries, buttons on the last part only', () => {
    const long = { text: Array.from({ length: 300 }, (_, i) => `line ${i} see https://h${i}.example.com/p`).join('\n'), renderedHash: HASH };
    const parts = renderTelegramCard(long, PID, { chunkChars: 1000 });
    expect(parts.length).toBeGreaterThan(5);
    parts.forEach((p, i) => {
      expect(p.text.length).toBeLessThanOrEqual(4096);
      expect(p.text.startsWith(`(${i + 1}/${parts.length})\n`)).toBe(true);
      expect(p.reply_markup === undefined).toBe(i < parts.length - 1);
    });
    // Nothing lost: the parts' bodies are the card.
    const bodies = parts.map((p) => p.text.replace(/^\(\d+\/\d+\)\n/, '')).join('\n');
    expect(bodies).toBe(long.text);
    // A line longer than a part is hard-split.
    const one = renderTelegramCard({ text: 'x'.repeat(9000), renderedHash: HASH }, PID);
    expect(one.map((p) => p.text.length).every((n) => n <= 4096)).toBe(true);
  });

  it('plain replies are the text as is, cut at the message limit', () => {
    expect(plainMessage('see https://example.com @alice')).toEqual({ text: 'see https://example.com @alice' });
    expect(plainMessage('x'.repeat(5000)).text).toHaveLength(4096);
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
