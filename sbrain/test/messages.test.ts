import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { attributedText, exportMessages } from '../src/cli/messages-export.js';
import { normalizeAppleMessage, storeMessages } from '../src/conn/messages.js';
import { freshDb, TEST_DB_URL } from './support/db.js';

it('reads length-prefixed UTF-8 without formatting or truncation', () => {
  const title = '🌸'.repeat(60);
  const bytes = Buffer.concat([Buffer.from('NSString'), Buffer.from([0x84, 1, 43, 0x81, 240, 0]), Buffer.from(title)]);
  expect(attributedText(bytes)).toBe(title);
  expect(() => attributedText(bytes.subarray(0, -1))).toThrow('incomplete');
});

it.skipIf(!TEST_DB_URL)('streams only eligible iMessages once, including formatted text, and keeps edits separate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'messages-'));
  const sql = await freshDb();
  try {
    const file = join(dir, 'chat.db');
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE message (guid, service, is_from_me, handle_id, text, attributedBody, date, date_edited,
      item_type DEFAULT 0, associated_message_type DEFAULT 0, date_retracted DEFAULT 0, error DEFAULT 0, is_sent DEFAULT 1);
      CREATE TABLE chat (guid, style, display_name);
      CREATE TABLE handle (id);
      CREATE TABLE chat_message_join (chat_id, message_id);
      INSERT INTO chat VALUES ('chat',45,'');
      INSERT INTO handle VALUES ('+15555550123');
      INSERT INTO message (guid,service,is_from_me,handle_id,text,attributedBody,date,date_edited)
        VALUES ('a','iMessage',0,1,NULL,X'4E53537472696E6784012B03486921',1000000000,0),
          ('b','iMessage',1,1,'OK',NULL,2000000000,8000000000),
          ('c','SMS',0,1,'SMS',NULL,3000000000,0), ('d','iMessage',0,1,'reaction',NULL,4000000000,0);
      UPDATE message SET associated_message_type=2000 WHERE guid='d';
      INSERT INTO chat_message_join SELECT 1, rowid FROM message;
      INSERT INTO chat_message_join VALUES (1,1);`);
    db.close();
    const lines: string[] = [];
    const result = await exportMessages(file, false, async (line) => { lines.push(line); });
    expect(result).toMatchObject({ decoded: 1, exported: 2 });
    expect(normalizeAppleMessage(JSON.parse(lines[0]!))).toMatchObject({ text: 'Hi!', author: { id: '+15555550123' } });
    expect(normalizeAppleMessage(JSON.parse(lines[1]!))).toMatchObject({ author: null, direction: 'out', objectVersion: 8 });
    const send = () => storeMessages(sql.sql, (async function* () { yield* lines; })(), new AbortController().signal);
    expect((await send()).stored).toBe(2);
    expect((await send()).stored).toBe(0);
  } finally { await sql.drop(); rmSync(dir, { recursive: true, force: true }); }
});
