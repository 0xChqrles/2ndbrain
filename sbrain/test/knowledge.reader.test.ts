import { describe, expect, it } from 'vitest';
import { buildPeopleDirectory } from '../src/cockpit/web/knowledge/people-directory.js';
import { memoryReader } from '../src/cockpit/web/knowledge/memory-reader.js';
import { wireSize, type ArchiveCall } from '../src/orch/archive-input.js';
import { previewChat } from '../src/cockpit/web/knowledge/ask-web.js';

const files = new Map([
  ['USER.md', '# Owner\n## Essentials\n- A personal preference'],
  ['people/a.md', '# A\n## Essentials\n- A organised the party.'],
  ['people/b.md', '# B\n## Essentials\n- Précision de test — B likes tea.\n- B made soup.'],
  ['people/c.md', '# C\n## Work\n- A meeting.'],
]);
const call = (data: unknown): ArchiveCall => async page => {
  const result = page.schema.parse(data);
  page.check?.(result);
  return result;
};
const directory = () => buildPeopleDirectory(files, call({ cards: [
  { id: 1, refs: [1], text: 'Party' }, { id: 2, refs: [2], text: 'Soup' },
] }));
const empty = { read: [], messages: [], search: [], list: false, paragraphs: [] };
const options = { question: 'Who helped me?', history: [], date: '2026-01-02' };
describe('memory reader', () => {
  it('retains the whole roster, attaches source sections by person and rejects mismatched references', async () => {
    const cards = await directory();
    expect(cards.map(c => c.name)).toEqual(['A', 'B', 'C']);
    expect(cards[1]?.observations[0]?.sources[0]?.text).toBe('B made soup.');
    expect(cards[2]?.observations).toHaveLength(0);
    await expect(buildPeopleDirectory(files, call({ cards: [{ id: 1, refs: [2], text: 'Mix-up' }] })))
      .rejects.toThrow('mismatched profile citation');
  });
  it('uses the entire directory even without a single matching keyword, with the original citations', async () => {
    const read = memoryReader(files, await directory());
    let turns = 0;
    const check: ArchiveCall = page => {
      expect(page.input).toMatchObject({ directory: [[1, 'USER.md', 'Owner'], [2, 'people', 'A', 'Party'],
        [3, 'people', 'B', 'Soup'], [4, 'people', 'C']] });
      if (!turns++) return call({ ...empty, read: [{ file: 3, terms: '' }, { file: 2, terms: '' }] })(page);
      return call({ ...empty, list: true, paragraphs: [{ text: 'B made soup.', detail: '', sources: [5] },
        { text: 'A helped.', detail: '', sources: [6] }] })(page);
    };
    const out = await read(check, options);
    expect(out[0]?.sources[0]?.href).toContain('b.md&section=1');
    const chat = previewChat(async () => out);
    const nonce = /name="nonce" value="([^"]+)"/.exec(chat.render('a', 'csrf').body)![1]!;
    chat.submit('a', new URLSearchParams({ question: 'Who?', nonce }));
    await Promise.resolve();
    expect(chat.render('a', 'csrf').body.match(/<details class="result-line">/g)).toHaveLength(2);
    await expect(read(call({ ...empty, paragraphs: [{ text: 'C', detail: '', sources: [2] }] }), options))
      .rejects.toThrow('cite numbered evidence');
  });
  it('lets the model open a document and find originals, then answer only from retrieved rows', async () => {
    const read = memoryReader(files, []);
    let n = 0;
    const step: ArchiveCall = page => {
      if (!n++) return call({ ...empty, read: [{ file: 2, terms: 'party' }], messages: ['birthday'] })(page);
      expect(page.input).toMatchObject({ excerpts: [[5, 'A · Essentials', 'A organised the party.'], [6, 'record', 'Sunday']] });
      return call({ ...empty, paragraphs: [{ text: 'Sunday', detail: '', sources: [6] }] })(page);
    };
    const result = await read(step, { ...options, messages: async q => [{ label: 'record', href: q, text: 'Sunday' }] });
    expect(result[0]?.sources[0]?.href).toBe('birthday');
    expect(n).toBe(2);
  });
  it('keeps earlier originals visible across a lookup larger than the transport frame', async () => {
    const lines = Array.from({ length: 240 }, (_, i) => '- archive ' + i + ' ' + 'é'.repeat(600));
    const read = memoryReader(new Map([['topics/demo.md', '# Demo\n## Notes\n' + lines.join('\n')]]), []);
    const recent = Array.from({ length: 6 }, (_, i) => ({ label: 'mail', text: 'reply ' + i, href: '/record/' + i }));
    const latestMessages = { mail: '2026-01-01T12:00:00Z' };
    const opts = { ...options, question: 'Upcoming?', keywords: 'demo', latestMessages, messages: async () => recent };
    let turns = 0;
    const step: ArchiveCall = page => {
      expect(wireSize(page.input)).toBeLessThanOrEqual(160000);
      expect(page.input).toMatchObject({ latestMessages });
      const { excerpts } = page.input as { excerpts: [number, string, string][] };
      expect(excerpts.filter(e => e[1] === 'mail')).toHaveLength(6);
      if (!turns++) {
        expect(excerpts[5]).toEqual([7, 'mail', 'reply 5']);
        return call({ ...empty, keep: [7], read: [{ file: 1, terms: '' }] })(page);
      }
      expect(excerpts[0]).toEqual([2, 'mail', 'reply 5']);
      expect(excerpts[1]?.[2]).toContain('archive 0');
      expect(excerpts.length).toBeLessThan(lines.length);
      return call({ ...empty, paragraphs: [{ text: 'Confirmed', detail: '', sources: [2] }] })(page);
    };
    expect((await read(step, opts))[0]?.sources).toEqual([recent[5]]);
    expect(turns).toBe(2);
    await expect(read(call({ ...empty, keep: [1], search: ['archive'] }), opts)).rejects.toThrow('retain numbered excerpts');
  });
  it('forces a final answer after an unsuccessful lookup and respects a knowledge-only turn', async () => {
    const read = memoryReader(files, []);
    let n = 0;
    const step: ArchiveCall = page => {
      if (!n++) return call({ ...empty, search: ['neutrino'] })(page);
      expect(page.input).toMatchObject({ finalOnly: true, messagesEnabled: false });
      return call({ ...empty, paragraphs: [{ text: 'Unknown', detail: '', sources: [] }] })(page);
    };
    expect((await read(step, options))[0]?.text).toBe('Unknown');
    await expect(read(call({ ...empty, messages: ['archive'] }), options)).rejects.toThrow('lookup unavailable');
  });
});
