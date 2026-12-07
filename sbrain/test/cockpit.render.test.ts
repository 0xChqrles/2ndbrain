// Telegram rendering of the cockpit's cards (the text as written, links and previews normal: D-252). The action cards'
// Approve / Reject / Not needed buttons are gone (no approval cards, D-318). Pure: no DB, no network.

import { describe, expect, it } from 'vitest';
import { parseMemoryCallbackData, plainMessage, renderMemoryCard, renderPlainNotification, TELEGRAM_TEXT_LIMIT } from '../src/cockpit/render.js';

const ID = '01937a2b-4c5d-7e8f-9a0b-1c2d3e4f5a6b';
const HASH = 'a1b2c3d4'.repeat(8);

describe('renderMemoryCard', () => {
  const card = { text: 'Runtime · session recap: 1 decision.\nD: ship it, see https://status.example.com', renderedHash: HASH };

  it('the card text as is, no parse_mode, its own buttons bound to the hash', () => {
    const [m, ...rest] = renderMemoryCard(card, 'recap', ID);
    expect(rest).toEqual([]);
    expect(m?.text).toBe(card.text);
    expect(m).not.toHaveProperty('parse_mode');
    const buttons = m?.reply_markup?.inline_keyboard.flat() ?? [];
    expect(buttons.map((b) => b.text)).toEqual(['Confirm all', 'Discard']);
    for (const b of buttons) expect(parseMemoryCallbackData(b.callback_data)).toMatchObject({ id: ID, hash8: 'a1b2c3d4' });
  });

  it('after a tap: the outcome line and an empty keyboard; a label above the first part only', () => {
    const [m] = renderMemoryCard(card, 'claim', ID, { outcome: '✅ Confirmed in Telegram.' });
    expect(m?.text.endsWith('\n\n✅ Confirmed in Telegram.')).toBe(true);
    expect(m?.reply_markup).toEqual({ inline_keyboard: [] });
    const long = { text: Array.from({ length: 600 }, (_, i) => `line ${i} see https://h${i}.example.com/p`).join('\n'), renderedHash: HASH };
    const parts = renderMemoryCard(long, 'recap', ID, { label: 'LABEL' });
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]?.text.startsWith('LABEL\n\n(1/')).toBe(true);
    parts.forEach((p, i) => {
      expect(p.text.length).toBeLessThanOrEqual(4096);
      expect(p.reply_markup === undefined).toBe(i < parts.length - 1);
    });
  });
});

describe('plain messages', () => {
  it('plain replies are the text as is, cut at the message limit', () => {
    expect(plainMessage('see https://example.com @alice')).toEqual({ text: 'see https://example.com @alice' });
    expect(plainMessage('x'.repeat(5000)).text).toHaveLength(4096);
  });
});

describe('renderPlainNotification', () => {
  it("an agent's long message goes whole, in as many messages as it takes; the feedback row on the last (D-319)", () => {
    const text = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
    const parts = renderPlainNotification({ what: 'From the CoS', text }, { feedbackFor: ID });
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.text.length <= TELEGRAM_TEXT_LIMIT)).toBe(true);
    expect(parts.map((p) => p.text).join('\n')).toBe(`From the CoS\n\n${text}`);
    expect(parts.slice(0, -1).every((p) => p.reply_markup === undefined)).toBe(true);
    expect(parts.at(-1)?.reply_markup?.inline_keyboard[0]?.length).toBeGreaterThan(0);
  });
});
