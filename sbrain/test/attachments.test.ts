// Attachments (issue #55; D-128): the content-addressed store, the text and path helpers for the Lead handoff,
// Slack file refs and the token-carrying downloader (against a local server), and Slack ingestion with files.
// Synthetic data only; Slack is never called.

import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { absentFileNote, attachmentPath, attachmentText, filePath, isTextLike, mimeKind, putFile, skipKindsFromScope }
  from '../src/core/attachments.js';
import { AttachmentTooLarge, maxBytesFromScope, prepareAttachments, readCapped, type AttachmentRef } from '../src/conn/attachments.js';
import { fetchSlackFile, slackAttachmentRefs } from '../src/conn/slack/files.js';
import { ingestEvent, sweepHistory, type SlackSource } from '../src/conn/slack/ingest.js';
import { RawSlack } from '../src/conn/slack/raw.js';
import type { SlackWebApi } from '../src/conn/slack/web.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const TEAM = 'T0SYNTH01';
const OWNER = 'U0OWNER01';
const TEAM_URL = 'https://synthetic-example.slack.com/';
const SRC: SlackSource = { id: 'slack-files', account: `${TEAM}/${OWNER}`, teamId: TEAM, ownerUserId: OWNER, teamUrl: TEAM_URL };

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'sbrain-att-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('the file store', () => {
  it('stores content-addressed, once, owner-only', async () => {
    const dir = tmp();
    const sha = await putFile(dir, Buffer.from('hello'));
    expect(sha).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
    expect(readFileSync(filePath(dir, sha), 'utf8')).toBe('hello');
    expect(statSync(filePath(dir, sha)).mode & 0o777).toBe(0o600);
    expect(await putFile(dir, Buffer.from('hello'))).toBe(sha);
    expect(() => filePath(dir, '../../etc/passwd')).toThrow(/invalid sha256/);
  });

  it('decides what is text by MIME type, else by extension', () => {
    expect(isTextLike('text/markdown', null)).toBe(true);
    expect(isTextLike('application/json', 'x.bin')).toBe(true);
    expect(isTextLike('application/vnd.api+json', null)).toBe(true);
    expect(isTextLike('application/pdf', 'audit.txt')).toBe(false);
    expect(isTextLike('application/octet-stream', 'scheduler.rs')).toBe(true);
    expect(isTextLike(null, 'crash.log')).toBe(true);
    expect(isTextLike(null, 'photo.jpg')).toBe(false);
    expect(isTextLike(null, null)).toBe(false);
  });

  it('has no per-file size cap unless the source scope sets one (D-321)', () => {
    expect(maxBytesFromScope({})).toBe(Number.POSITIVE_INFINITY);
    expect(maxBytesFromScope({ attachments_max_bytes: 5 })).toBe(5);
    expect(maxBytesFromScope({ attachments_max_bytes: -1 })).toBe(Number.POSITIVE_INFINITY);
  });

  it('skips no kind unless the source scope lists it (D-443); a file with no MIME type has no kind', () => {
    expect(skipKindsFromScope({})).toEqual([]);
    expect(skipKindsFromScope(null)).toEqual([]);
    expect(skipKindsFromScope({ attachments_skip_kinds: 'video' })).toEqual([]);
    expect(skipKindsFromScope({ attachments_skip_kinds: ['Video', ' audio ', 'video', 3, 'not a kind!'] })).toEqual(['video', 'audio']);
    expect(mimeKind('Video/MP4')).toBe('video');
    expect(mimeKind('audio/ogg; codecs=opus')).toBe('audio');
    expect(mimeKind(null)).toBeNull();
    expect(mimeKind('')).toBeNull();
    expect(mimeKind('/x')).toBeNull();
    expect(absentFileNote('skipped_kind')).toMatch(/owner's setting skips this kind/);
    expect(absentFileNote('failed')).toBe('failed');
  });

  it('reads a body up to the cap and no further', async () => {
    const body = () => new Response(Buffer.alloc(100, 1)).body;
    expect((await readCapped(body(), 100)).byteLength).toBe(100);
    await expect(readCapped(body(), 99)).rejects.toThrow(AttachmentTooLarge);
    expect((await readCapped(body(), Number.POSITIVE_INFINITY)).byteLength).toBe(100);
  });
});

describe('Slack files', () => {
  const raw = (message: Record<string, unknown>, channel = 'C0RUNTIME1'): RawSlack => RawSlack.parse({ v: 1, via: 'events', team_id: TEAM,
    owner_user_id: OWNER, team_url: TEAM_URL, channel, channel_type: 'channel', event_id: 'Ev1', message });
  const file = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `${id}.md`, mimetype: 'text/markdown', size: 12,
    url_private_download: `https://files.slack.com/files-pri/${TEAM}-${id}/download/${id}.md`,
    permalink: `https://synthetic-example.slack.com/files/${OWNER}/${id}/${id}.md`, ...extra });

  it('lists the files of a message version, with links; none for a delete', () => {
    const dl = async () => Buffer.from('x');
    const refs = slackAttachmentRefs(raw({ type: 'message', subtype: 'file_share', ts: '1796115600.000100', user: 'U0ALEX001',
      files: [file('F0AUDIT01'), file('F0GONE001', { mode: 'tombstone' }), { name: 'no id' }] }), dl);
    expect(refs.map((r) => [r.fileKey, r.name, r.mime, r.size, r.link, r.fetch !== null])).toEqual([
      ['F0AUDIT01', 'F0AUDIT01.md', 'text/markdown', 12, `https://synthetic-example.slack.com/files/${OWNER}/F0AUDIT01/F0AUDIT01.md`, true],
      ['F0GONE001', 'F0GONE001.md', 'text/markdown', 12, `https://synthetic-example.slack.com/files/${OWNER}/F0GONE001/F0GONE001.md`, false],
    ]);
    const edited = slackAttachmentRefs(raw({ type: 'message', subtype: 'message_changed', ts: '1796115700.000000',
      message: { type: 'message', ts: '1796115600.000100', user: 'U0ALEX001', edited: { ts: '1796115700.000000' },
        files: [file('F0AUDIT01', { permalink: undefined })] } }), dl);
    expect(edited[0]?.link).toBe(`${TEAM_URL}archives/C0RUNTIME1/p1796115600000100`);
    expect(slackAttachmentRefs(raw({ type: 'message', subtype: 'message_deleted', ts: '1796115800.000000', deleted_ts: '1796115600.000100' }), dl))
      .toEqual([]);
  });

  describe('fetchSlackFile (local server)', () => {
    let server: Server;
    let base: string;
    const seen: { url: string; auth: string | undefined }[] = [];
    let reply: { status: number; type: string; body: Buffer } = { status: 200, type: 'text/markdown', body: Buffer.from('# audit') };
    beforeAll(async () => {
      server = createServer((req, res) => {
        seen.push({ url: req.url ?? '', auth: req.headers.authorization });
        res.writeHead(reply.status, { 'content-type': reply.type, 'content-length': String(reply.body.length) });
        res.end(reply.body);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    });
    afterAll(async () => {
      await new Promise<void>((r) => server.close(() => r()));
    });
    const dl = () => fetchSlackFile({ userToken: 'xoxp-synthetic' });

    it('downloads with the user token from the URL Slack gave (no host allowlist, D-321)', async () => {
      expect(Buffer.from(await dl()(`${base}files-pri/F1/download/a.md`, Number.POSITIVE_INFINITY, 'text/markdown')).toString())
        .toBe('# audit');
      expect(seen.at(-1)).toEqual({ url: '/files-pri/F1/download/a.md', auth: 'Bearer xoxp-synthetic' });
    });

    it("treats Slack's sign-in page (no files:read) and errors as failures, and a file over an owner-set cap as too large", async () => {
      reply = { status: 200, type: 'text/html; charset=utf-8', body: Buffer.from('<html>sign in</html>') };
      await expect(dl()(`${base}f`, 1000, 'text/markdown')).rejects.toThrow(/HTML page/);
      expect(Buffer.from(await dl()(`${base}f`, 1000, 'text/html')).toString()).toContain('sign in');
      reply = { status: 403, type: 'text/plain', body: Buffer.from('no') };
      await expect(dl()(`${base}f`, 1000, null)).rejects.toThrow(/http_403/);
      reply = { status: 200, type: 'application/octet-stream', body: Buffer.alloc(2000) };
      await expect(dl()(`${base}f`, 1000, null)).rejects.toThrow(AttachmentTooLarge);
    });
  });
});

describe.skipIf(!TEST_DB_URL)('attachments (live database)', () => {
  let db: FreshDb;
  let dataDir: string;
  beforeAll(async () => {
    db = await freshDb();
    dataDir = tmp();
    await db.sql`
      INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
      VALUES ('slack-files', 'slack', ${SRC.account}, 'synthetic', ARRAY['in'], 'active', 'seed')`;
  });
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM raw_inbound`;
  });

  const shareEvent = (ts: string, files: unknown[]) => ({ type: 'event_callback', team_id: TEAM, event_id: `Ev${ts}`, event: {
    type: 'message', subtype: 'file_share', channel: 'C0RUNTIME1', channel_type: 'channel', ts, user: 'U0ALEX001', text: 'see attached', files } });
  const f = (id: string, size: number) => ({ id, name: `${id}.log`, mimetype: 'text/plain', size,
    url_private_download: `https://files.slack.com/${id}`, permalink: `https://synthetic-example.slack.com/files/U0ALEX001/${id}` });

  it('a live Slack file share stores the raw row and its files together; a redelivery downloads nothing', async () => {
    const fetched: string[] = [];
    const files = { dataDir, maxBytes: 64, download: async (url: string) => { fetched.push(url); return Buffer.from(`log line from ${url}\n`); } };
    expect(await ingestEvent(db.sql, SRC, shareEvent('1796115600.000100', [f('F0LOG0001', 40), f('F0BIG0001', 4096)]), files)).toBe('stored');
    expect(await ingestEvent(db.sql, SRC, shareEvent('1796115600.000100', [f('F0LOG0001', 40), f('F0BIG0001', 4096)]), files)).toBe('duplicate');
    expect(fetched).toEqual(['https://files.slack.com/F0LOG0001']);
    const rows = await db.sql<{ id: string; file_key: string; status: string; ordinal: number; original_link: string }[]>`
      SELECT a.id, a.file_key, a.status, a.ordinal, a.original_link FROM attachments a
      JOIN raw_inbound r ON r.id = a.raw_id WHERE r.external_id = 'C0RUNTIME1:1796115600.000100' ORDER BY a.ordinal`;
    expect(rows.map((r) => [r.ordinal, r.file_key, r.status])).toEqual([[0, 'F0LOG0001', 'stored'], [1, 'F0BIG0001', 'skipped_too_large']]);
    expect(rows[1]?.original_link).toBe('https://synthetic-example.slack.com/files/U0ALEX001/F0BIG0001');
    expect(await attachmentText(db.sql, dataDir, rows[0]?.id ?? '')).toBe('log line from https://files.slack.com/F0LOG0001\n');
    expect(await attachmentText(db.sql, dataDir, rows[1]?.id ?? '')).toBeNull();
    // Without the files option (the old behaviour), no attachment rows are written.
    expect(await ingestEvent(db.sql, SRC, shareEvent('1796115601.000100', [f('F0LOG0002', 40)]))).toBe('stored');
    expect(await db.sql`SELECT 1 FROM attachments WHERE file_key = 'F0LOG0002'`).toHaveLength(0);
  });

  it('the history sweep downloads files of messages it has not stored yet', async () => {
    const fetched: string[] = [];
    const files = { dataDir, maxBytes: 64, download: async (url: string) => { fetched.push(url); return Buffer.from('x'); } };
    const web: SlackWebApi = {
      async authTest() { return { teamId: TEAM, userId: OWNER, url: TEAM_URL }; },
      async openSocketUrl() { return 'wss://fake'; },
      async listConversations() { return { conversations: [{ id: 'C0RUNTIME1', type: 'channel' }], next: null }; },
      async history() {
        return { messages: [{ type: 'message', subtype: 'file_share', ts: '1796115700.000100', user: 'U0ALEX001', files: [f('F0SWEPT01', 10)] }],
          next: null };
      },
      async replies() { return { messages: [], next: null }; },
    };
    const r = await sweepHistory(db.sql, SRC, web, { now: new Date('2026-12-01T10:00:00Z'), files });
    expect(r).toMatchObject({ stored: 1, incomplete: [] });
    expect(fetched).toEqual(['https://files.slack.com/F0SWEPT01']);
    expect(await db.sql`SELECT status FROM attachments WHERE file_key = 'F0SWEPT01'`).toEqual([{ status: 'stored' }]);
  });

  it('a kind the source skips is never downloaded nor reused, before any other check; others are as before (D-443)', async () => {
    const fetched: string[] = [];
    const ref = (fileKey: string, mime: string | null, size: number | null = 10): AttachmentRef => ({ fileKey, name: `${fileKey}.bin`,
      mime, size, link: `https://synthetic-example.slack.com/files/U0ALEX001/${fileKey}`,
      fetch: async () => { fetched.push(fileKey); return Buffer.from(`bytes of ${fileKey}`); } });
    const opts = { dataDir, maxBytes: 64 };
    try {
      // Off by default: a video is downloaded and stored like any file.
      const download = async (url: string) => { fetched.push(url.replace('https://files.slack.com/', '')); return Buffer.from('x'); };
      expect(await ingestEvent(db.sql, SRC, shareEvent('1796115640.000100', [{ ...f('F0VID0001', 10), mimetype: 'video/mp4' }]),
        { ...opts, download })).toBe('stored');
      expect(await db.sql`SELECT status FROM attachments WHERE file_key = 'F0VID0001'`).toEqual([{ status: 'stored' }]);
      expect(fetched).toEqual(['F0VID0001']);
      await db.sql`UPDATE sources SET scope = ${db.sql.json({ attachments_skip_kinds: ['video', 'Audio'] })} WHERE id = ${SRC.id}`;
      // The same file on a new message: the skip comes before the reuse of the stored copy, so not even that is taken.
      await ingestEvent(db.sql, SRC, shareEvent('1796115650.000100', [{ ...f('F0VID0001', 10), mimetype: 'video/mp4' }]),
        { ...opts, download });
      const prepared = await prepareAttachments(db.sql, SRC.id, [ref('F0VID0001', 'video/mp4'), ref('F0AUD0001', 'AUDIO/ogg', 5000),
        ref('F0NOTYPE1', null), ref('F0DOC0001', 'text/plain')], opts);
      expect(prepared.map((p) => [p.fileKey, p.status, p.sha256 === null])).toEqual([['F0VID0001', 'skipped_kind', true],
        ['F0AUD0001', 'skipped_kind', true], ['F0NOTYPE1', 'stored', false], ['F0DOC0001', 'stored', false]]);
      // Name, type, the declared size and the link are kept; the size cap is not what skipped it.
      expect(prepared[1]).toMatchObject({ name: 'F0AUD0001.bin', mime: 'AUDIO/ogg', size: 5000,
        link: 'https://synthetic-example.slack.com/files/U0ALEX001/F0AUD0001' });
      expect(fetched).toEqual(['F0VID0001', 'F0NOTYPE1', 'F0DOC0001']);
      const [row] = await db.sql<{ status: string; sha256: string | null; mime: string; size: string; original_link: string; id: string }[]>`
        SELECT a.id, a.status, a.sha256, a.mime, a.size::text AS size, a.original_link FROM attachments a
        JOIN raw_inbound r ON r.id = a.raw_id WHERE r.external_id = 'C0RUNTIME1:1796115650.000100'`;
      expect(row).toMatchObject({ status: 'skipped_kind', sha256: null, mime: 'video/mp4', size: '10',
        original_link: 'https://synthetic-example.slack.com/files/U0ALEX001/F0VID0001' });
      expect(await attachmentPath(db.sql, dataDir, row?.id ?? '')).toBeNull();
      expect(await attachmentText(db.sql, dataDir, row?.id ?? '')).toBeNull();
      // The redelivery downloads nothing and writes nothing twice.
      expect(await ingestEvent(db.sql, SRC, shareEvent('1796115650.000100', [{ ...f('F0VID0001', 10), mimetype: 'video/mp4' }]),
        { ...opts, download })).toBe('duplicate');
      expect(await db.sql`SELECT 1 FROM attachments WHERE file_key = 'F0VID0001' AND status = 'skipped_kind'`).toHaveLength(1);
      expect(fetched).toHaveLength(3);
    } finally {
      await db.sql`UPDATE sources SET scope = '{}' WHERE id = ${SRC.id}`;
    }
  });

  it('the text of a text-like file is whole, however long (no excerpt cut, D-321); binary has none', async () => {
    const text = `${'a'.repeat(64 * 1024)}é and more`;
    const files = { dataDir, maxBytes: Number.POSITIVE_INFINITY, download: async (url: string) =>
      (url.endsWith('BIN') ? Buffer.from([0x41, 0x00, 0x42]) : Buffer.from(text)) };
    await ingestEvent(db.sql, SRC, shareEvent('1796115800.000100', [{ ...f('F0TEXT', 9000) }, { ...f('F0BIN', 3),
      url_private_download: 'https://files.slack.com/F0BIN' }]), files);
    const [t, b] = await db.sql<{ id: string }[]>`SELECT id FROM attachments WHERE file_key IN ('F0TEXT', 'F0BIN') ORDER BY ordinal`;
    expect(await attachmentText(db.sql, dataDir, t?.id ?? '')).toBe(text);
    expect(await attachmentText(db.sql, dataDir, b?.id ?? '')).toBeNull();
    expect(await attachmentPath(db.sql, dataDir, b?.id ?? '')).toMatch(/files\/[0-9a-f]{64}$/);
    expect(await attachmentPath(db.sql, dataDir, '00000000-0000-7000-8000-000000000000')).toBeNull();
  });
});
