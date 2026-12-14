import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { instagramArchive, normalizeInstagram, storeInstagram } from '../src/conn/instagram.js';
import { buildPeople } from '../src/orch/rebuild-people.js';
import type { RecordRow } from '../src/orch/rebuild-history.js';
import { writeZip } from './support/zipwriter.js';
import { freshDb, TEST_DB_URL } from './support/db.js';

it.skipIf(!TEST_DB_URL)('reads split Instagram JSON, preserves text attribution and deduplicates overlapping archives', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-instagram-'));
  const db = await freshDb();
  try {
    const pieces = [1,2].map((n) => {
      const file = join(tmp, n + '.zip');
      const page = { participants: [{ name: 'Owner' }, { name: 'Jo' }], title: 'Jo', messages: [
        { sender_name: 'Jo', timestamp_ms: 1000, content: Buffer.from('Café 🌱').toString('latin1') },
        { sender_name: 'Owner', timestamp_ms: 2000, content: 'Shared', share: { share_text: 'A new garden' } },
        { sender_name: 'Jo', timestamp_ms: 3000, content: 'Deleted', is_unsent: true },
        { sender_name: 'Jo', timestamp_ms: 4000, photos: [{}] },
      ] };
      writeZip(file, [{ name: 'messages/inbox/jo_123/message_' + n + '.json', data: JSON.stringify(page), method: 8 }]);
      return file;
    });
    const data: unknown[] = [];
    const stats = await instagramArchive(pieces, 'Owner', async (m) => { data.push(normalizeInstagram(m)); });
    expect(stats).toMatchObject({ listed: 4, skipped: 4, outgoing: 2, threads: 1 });
    expect(data[0]).toMatchObject({ authorName: 'Jo', author: null, direction: 'in', text: 'Café 🌱' });
    expect(data[1]).toMatchObject({ direction: 'out', badges: ['shared'] });
    const run = () => storeInstagram(db.sql, pieces, 'Owner', new AbortController().signal);
    expect((await run()).stored).toBe(2);
    expect((await run()).stored).toBe(0);
  } finally { rmSync(tmp, { recursive: true, force: true }); await db.drop(); }
});

it('defers a filename-only match without blocking other evidence or duplicating the renamed person', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbrain-rename-'));
  const id = randomUUID();
  const previous = new Map([['people/sam.md', 'sbrain-entity: ' + id + '\n# Sam Martin']]);
  const people = new Map([[id, { ids: [id], names: ['Sam Martin'], apps: ['telegram'] }]]);
  const rows: RecordRow[] = ['Sam travels', 'Sam Martin gardens', 'Jo runs'].map((text) => ({
    id: randomUUID(), at: new Date(), author: null, direction: 'out', origin: 'owner', speaker: null,
    connector: 'instagram_export', source: 'ig', text, thread: 'x', title: null, note: null, kind: 'im', forwarded: false,
  }));
  const observations = rows.map((r, i) => ({ topic: 'activity', subject: ['Sam', 'Sam Martin', 'Jo'][i]!,
    source: r.source, text: r.text, person: undefined, evidence: [{ id: r.id, at: r.at, author: 'owner' }] }));
  try {
    const count = await buildPeople(dir, previous, people, rows, observations, '', async (page) => {
      expect(JSON.stringify(page.input)).not.toContain('Sam travels');
      return page.schema.parse({ memories: rows.slice(1).map((r, i) => ({
        subject: i + 1, evidence: [i + 1], heading: 'Essentials', text: r.text, inferred: false,
      })) });
    });
    expect(count).toBe(2);
    const sam = readFileSync(join(dir, 'people/sam.md'), 'utf8');
    expect(sam).toContain('sbrain-entity: ' + id + '\n# Sam Martin');
    expect(sam).toContain('Sam Martin gardens · evidence ' + rows[1]!.id);
    expect(sam).not.toContain(rows[0]!.id);
    expect(readFileSync(join(dir, 'people/jo.md'), 'utf8')).toContain('sbrain-mention: ' + rows[2]!.id);
    expect(observations[0]!.text).toBe('Sam travels');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('keeps a report about Sam from Jo on Sam’s profile even if the extractor suggests Jo’s account', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbrain-report-'));
  const id = randomUUID(), a = randomUUID(), b = randomUUID();
  const jo = { ids: [b], names: ['Jo'], apps: ['email'] };
  const people = new Map([[a, { ids: [a], names: ['Sam'], apps: ['telegram'] }], [b, jo]]);
  const row: RecordRow = { id, author: b, at: new Date(), direction: 'in', origin: 'external', speaker: 'Jo',
    connector: 'gmail', source: 'mail', text: 'Sam moved to Lille', thread: 'x', title: null, note: null, kind: 'email', forwarded: false };
  try {
    const previous = new Map([['people/sam.md', 'sbrain-entity: ' + a + '\n# Sam']]);
    await buildPeople(dir, previous, people, [row], [{ topic: 'move', subject: 'Sam', source: 'mail', text: row.text,
      person: jo, evidence: [{ id, at: row.at, author: b }] }], '', async (page) => {
        expect(JSON.stringify(page.input)).toContain('possible mention / other speaker Jo');
        return page.schema.parse({ memories: [{ subject: 1, evidence: [1], heading: 'History', text: row.text, inferred: false }] });
      });
    const text = readFileSync(join(dir, 'people/sam.md'), 'utf8');
    expect(text).toContain('sbrain-entity: ' + a);
    expect(text).not.toContain(b);
    expect(text).toContain('[indirect · other speaker Jo] Sam moved to Lille · evidence ' + id);
    expect(existsSync(join(dir, 'people/jo.md'))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
