import { describe, expect, it, vi } from 'vitest';
import { documentPassages, latestMessages, originals, passageIndex } from '../src/cockpit/web/knowledge/ask.js';
import { memoryReader } from '../src/cockpit/web/knowledge/memory-reader.js';
import { ASK_LOCATION, previewChat } from '../src/cockpit/web/knowledge/ask-web.js';
import { wireSize, type ArchiveCall } from '../src/orch/archive-input.js';
import { freshDb, TEST_DB_URL } from './support/db.js';
import { MEMORY_SEARCH_DEFAULT } from '../src/gate/memory.js';

const sample = { label: 'Test', href: '/knowledge/doc?path=test.md', text: 'Départ samedi.' };
const reply = (sources: number[]): ArchiveCall => async page => {
  expect(wireSize(page.input)).toBeLessThanOrEqual(160000);
  const result = page.schema.parse({ read: [], messages: [], search: [], list: false, paragraphs: [{ text: 'Samedi.', detail: '', sources }] });
  page.check?.(result);
  return result;
};

describe('review chat', () => {
  it('uses a fresh GET while pending and keeps a manual refresh link', async () => {
    expect(ASK_LOCATION).toBe('/knowledge/ask');
    const chat = previewChat(async () => [{ text: 'Ready', sources: [] }]);
    const nonce = /name="nonce" value="([^"]+)"/.exec(chat.render('a', 'csrf').body)![1]!;
    chat.submit('a', new URLSearchParams({ question: 'Test', nonce }));
    expect(chat.render('a', 'csrf').body).toContain('href="/knowledge/ask"');
    await Promise.resolve();
    expect(chat.render('a', 'csrf').body).toContain('Ready');
  });
  it('keeps corrections separate from the ranked sources and out of a broad overview', async () => {
    const files = new Map([['USER.md', '# Test\n## Essentials\n- Le musée ouvre samedi.']]);
    const normal = passageIndex(files)('Quel musée ?');
    files.set('archive/owner-review.md', '# Correction\nLe musée est municipal.');
    files.set('USER.md', files.get('USER.md') + '\n- Précision de la personne — Le musée est municipal.');
    const search = passageIndex(files);
    expect(search('Que sais-tu de moi ?')).toEqual(normal);
    const hits = search('Quel musée ?');
    expect(hits.filter(p => !p.guidance)).toEqual(normal);
    const check: ArchiveCall = page => {
      expect(page.input).toMatchObject({ guidance: expect.arrayContaining(['Le musée est municipal.']),
        excerpts: [[2, 'Test · Essentials', 'Le musée ouvre samedi.']] });
      return reply([1])(page);
    };
    await expect(memoryReader(files, [])(check, { question: 'Quel musée ?', history: [], date: '2026-01-01' })).rejects.toThrow('cite numbered evidence');
  });
  it('separates a single inline clarification from the surrounding observations', () => {
    const passages = documentPassages('people/demo.md', '# Demo\n## Notes\n' +
      '- Rendez-vous au musée. Selon la clarification directe de Demo, entrée libre. Retour en bus.');
    expect(passages.filter(p => p.guidance).map(p => p.text)).toEqual(['Selon la clarification directe de Demo, entrée libre.']);
    expect(passages.filter(p => !p.guidance).map(p => p.text)).toEqual(['Rendez-vous au musée.', 'Retour en bus.']);
    expect(new Set(passages.map(p => p.href)).size).toBe(1);
  });
  it('finds aliases without accents and links back to a real section, hiding technical lines', () => {
    const search = passageIndex(new Map([['people/demo.md', '# Démo\nsbrain-alias: Zélie\n## Essentials\n- Départ samedi. · evidence abc']]));
    expect(search('Qui est Zelie ?')).toEqual([{ href: '/knowledge/doc?path=people%2Fdemo.md&section=1#s1',
      label: 'Démo · Essentials', text: sample.text }]);
    expect(search('Et ensuite ?', 'Qui est Zelie ?')[0]?.text).toBe(sample.text);
  });
  it('keeps supporting passages from a retrospective section', () => {
    const search = passageIndex(new Map([['archive/retrospectives/demo.md', '# Bilan\n## Voyage\nDépart samedi.\nRetour dimanche.']]));
    expect(search('Voyage').map(p => p.text)).toContain('Retour dimanche.');
  });
  it('never sends an empty retrieval or accepts references absent from the prompt', async () => {
    let calls = 0;
    const spy: ArchiveCall = page => { calls++; return reply([2])(page); };
    const out = await memoryReader(new Map(), [])(spy, { question: 'Quand ?', history: [], date: '2026-01-01' });
    expect(out[0]?.sources).toEqual([]);
    expect(calls).toBe(0);
    await expect(memoryReader(new Map(), [])(spy, { question: 'Quand ?', history: [], date: '2026-01-01', keywords: 'test', messages: async () => [sample] })).rejects.toThrow('cite numbered evidence');
  });
  it('honours the provider wire format and deduplicates citations', async () => {
    const many = Array.from({ length: 240 }, () => ({ ...sample, text: 'é\n'.repeat(500) }));
    const out = await memoryReader(new Map(), [])(reply([1, 1]), { question: 'Quand ?', history: [{ question: 'Où ?', answer: 'Ici.' }],
      keywords: 'test', messages: async () => [sample, ...many], date: '2026-01-01' });
    expect(out[0]?.sources).toEqual([sample]);
  });
  it('isolates devices, escapes text and prevents resubmission, including after clearing the conversation', async () => {
    const respond = vi.fn(async () => [{ text: '<img>', sources: [sample] }]);
    const chat = previewChat(respond);
    const form = () => new URLSearchParams({ nonce: /name="nonce" value="([^"]+)"/.exec(chat.render('a', 'csrf').body)![1]!,
      question: '<script>', keywords: 'train', claude: '1' });
    const first = form();
    expect(respond).not.toHaveBeenCalled();
    expect(chat.submit('a', first)).toBe(true);
    expect(chat.submit('a', first)).toBe(false);
    expect(chat.render('a', 'csrf').busy).toBe(true);
    await Promise.resolve();
    expect(chat.render('a', 'csrf').body).toContain('&lt;img&gt;');
    expect(chat.render('a', 'csrf').body).toContain('&lt;script&gt;');
    expect(chat.render('b', 'csrf').body).not.toContain('&lt;img&gt;');
    expect(chat.submit('a', first)).toBe(false);
    expect(chat.submit('a', form())).toBe(true);
    expect(respond).toHaveBeenLastCalledWith(expect.objectContaining({ keywords: 'train', claudeOnly: true }),
      [{ question: '<script>', answer: '<img>' }], expect.any(Function));
    await Promise.resolve();
    const reset = form();
    reset.set('reset', '1');
    expect(chat.submit('a', reset)).toBe(true);
    expect(chat.submit('a', first)).toBe(false);
    expect(chat.render('a', 'csrf').body).not.toContain('&lt;img&gt;');
    expect(respond).toHaveBeenCalledTimes(2);
  });
  it('keeps a failed call out of the follow-up context', async () => {
    const respond = vi.fn(async () => { throw Error('private'); });
    const chat = previewChat(respond);
    const submit = () => chat.submit('a', new URLSearchParams({ question: 'Test',
      nonce: /name="nonce" value="([^"]+)"/.exec(chat.render('a', 'csrf').body)![1]! }));
    submit();
    await Promise.resolve();
    expect(chat.render('a', 'csrf').body).not.toContain('private');
    expect(chat.render('a', 'csrf').busy).toBe(false);
    submit();
    expect(respond).toHaveBeenLastCalledWith(expect.anything(), [], expect.any(Function));
  });
});

it.skipIf(!TEST_DB_URL)('retrieves recent changes and replies alongside strong older matches within the chosen sources', async () => {
  const db = await freshDb();
  const { sql } = db;
  try {
    await sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
      VALUES ('demo', 'telegram_user', '1', 'personal', ARRAY['in','out'], 'active', 'owner')`;
    await sql`INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      SELECT 'demo', 'personal', 'in', 'old-' || i, 1, timestamptz '2026-01-01 00:00Z' + i * interval '1 minute',
        'old-' || i, repeat('museum ', 20), decode(md5(i::text), 'hex'), 'external'
      FROM generate_series(1, ${MEMORY_SEARCH_DEFAULT + 1}::int) i`;
    await sql`INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      VALUES ('demo', 'personal', 'in', 'invite', 1, '2026-01-02 10:00Z', 'new', 'Museum tomorrow?', decode('01','hex'), 'external'),
        ('demo', 'personal', 'out', 'reply', 1, '2026-01-02 10:05Z', 'new', 'Yes!', decode('02','hex'), 'owner')`;
    expect(await latestMessages(sql)).toEqual({ demo: '2026-01-02T10:05:00Z' });
    const results = await originals(sql, 'museum');
    expect(results[0]?.text).toContain('tomorrow');
    expect(results.filter(p => p.label.includes('2026-01-01') && p.text.includes('museum'))).toHaveLength(MEMORY_SEARCH_DEFAULT);
    expect(results.find(p => p.text === 'Yes!')?.label).toContain('owner');
    expect(await latestMessages(sql, true)).toEqual({});
    expect(await originals(sql, 'museum', true)).toEqual([]);
  } finally { await db.drop(); }
}, 60_000);
