// Run locally on the Mac. Read a single SQLite snapshot and stream JSONL to stdin
// of the VPS importer. No message bodies in diagnostics or temporary files.
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appleMessage } from '../conn/messages.js';

// NSString's length-prefixed UTF-8 bytes in an NSAttributedString typedstream.
// Fail on unknown formats instead of mistaking formatting metadata for the text.
export function attributedText(data: Uint8Array) {
  const buf = Buffer.from(data);
  const index = buf.indexOf(Buffer.from([0x84, 0x01, 0x2b]));
  if (index < 0 || !buf.subarray(0, index).includes('NSString')) throw new Error('unknown Messages body format');
  let at = index + 3;
  const prefix = buf.readUInt8(at++);
  let length = prefix;
  if (prefix === 0x81) { length = buf.readUInt16LE(at); at += 2; }
  else if (prefix === 0x82) { length = buf.readUInt32LE(at); at += 4; }
  else if (prefix >= 0x80 && prefix < 0x90) throw new Error('invalid Messages string length');
  if (at + length > buf.length) throw new Error('incomplete Messages body');
  return new TextDecoder('utf8', { fatal: true }).decode(buf.subarray(at, at + length));
}

export async function exportMessages(file: string, mobile: boolean, emit: (line: string) => Promise<void>) {
  const db = new DatabaseSync(file, { readOnly: true });
  const stats = { rows: 0, decoded: 0, empty: 0, exported: 0 };
  try {
    const rows = db.prepare(`SELECT m.guid, m.service, m.is_from_me AS outgoing, h.id AS sender,
      m.text, m.attributedBody AS body, m.date / 1000000 + 978307200000 AS ms, m.date_edited / 1000000000 AS edited,
      c.guid AS conversation, c.style = 43 AS is_group, nullif(c.display_name,'') AS title
      FROM message m JOIN chat c ON c.ROWID = (SELECT min(j.chat_id) FROM chat_message_join j WHERE j.message_id=m.ROWID)
      LEFT JOIN handle h ON h.ROWID=m.handle_id
      WHERE (m.service='iMessage' OR (? AND m.service IN ('SMS','RCS')))
        AND m.item_type=0 AND m.associated_message_type=0 AND m.date_retracted=0 AND m.error=0
        AND (m.is_from_me=0 OR m.is_sent=1)
      ORDER BY m.date, m.ROWID`);
    for (const r of rows.iterate(Number(mobile))) {
      stats.rows++;
      let text = typeof r['text'] === 'string' ? r['text'] : '';
      if (!text && r['body'] instanceof Uint8Array) { text = attributedText(r['body']); stats.decoded++; }
      text = text.replace(/\uFFFC/g, '').replace(/\0/g, '').trim();
      if (!text) { stats.empty++; continue; }
      const m = appleMessage.parse({ guid: r['guid'], service: r['service'], conversation: r['conversation'],
        group: !!r['is_group'], title: r['title'], outgoing: !!r['outgoing'], sender: r['outgoing'] ? null : r['sender'],
        at: new Date(Number(r['ms'])).toISOString(), edited: r['edited'], text });
      await emit(JSON.stringify(m));
      stats.exported++;
    }
    return stats;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stats = await exportMessages(join(homedir(), 'Library/Messages/chat.db'), process.argv.includes('--include-mobile'),
    async (line) => {
      if (!process.argv.includes('--count') && !process.stdout.write(line + '\n')) await once(process.stdout, 'drain');
    });
  console.error(JSON.stringify(stats));
}
