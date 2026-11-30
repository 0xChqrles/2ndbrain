// Attachments (issue #55; D-128): the content-addressed store, the excerpt and path helpers for the Lead handoff,
// Slack file refs and the token-carrying downloader (against a local server), and Slack ingestion with files.
// Synthetic data only; Slack is never called.

import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { attachmentExcerpt, attachmentPath, DEFAULT_ATTACHMENT_MAX_BYTES, EXCERPT_BYTES, filePath, isTextLike, putFile }
  from '../src/core/attachments.js';
import { AttachmentTooLarge, maxBytesFromScope, readCapped } from '../src/conn/attachments.js';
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

  it('caps the per-file size from the source scope (20 MB by default)', () => {
    expect(maxBytesFromScope({})).toBe(DEFAULT_ATTACHMENT_MAX_BYTES);
    expect(DEFAULT_ATTACHMENT_MAX_BYTES).toBe(20 * 1024 * 1024);
    expect(maxBytesFromScope({ attachments_max_bytes: 5 })).toBe(5);
    expect(maxBytesFromScope({ attachments_max_bytes: -1 })).toBe(DEFAULT_ATTACHMENT_MAX_BYTES);
  });

  it('reads a body up to the cap and no further', async () => {
    const body = () => new Response(Buffer.alloc(100, 1)).body;
    expect((await readCapped(body(), 100)).byteLength).toBe(100);
    await expect(readCapped(body(), 99)).rejects.toThrow(AttachmentTooLarge);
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
    const dl = () => fetchSlackFile({ userToken: 'xoxp-synthetic', allowedPrefix: base });

    it('downloads with the user token, and only from the file host', async () => {
      expect(Buffer.from(await dl()(`${base}files-pri/F1/download/a.md`, 1000, 'text/markdown')).toString()).toBe('# audit');
      expect(seen.at(-1)).toEqual({ url: '/files-pri/F1/download/a.md', auth: 'Bearer xoxp-synthetic' });
      const n = seen.length;
      await expect(dl()('https://attacker.example/x', 1000, null)).rejects.toThrow(/unexpected host/);
      await expect(fetchSlackFile({ userToken: 'xoxp-synthetic' })(`${base}x`, 1000, null)).rejects.toThrow(/unexpected host/);
      expect(seen.length).toBe(n);
    });

    it("treats Slack's sign-in page (no files:read) and errors as failures, and a big file as too large", async () => {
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
    expect(await attachmentExcerpt(db.sql, dataDir, rows[0]?.id ?? '')).toBe('log line from https://files.slack.com/F0LOG0001\n');
    expect(await attachmentExcerpt(db.sql, dataDir, rows[1]?.id ?? '')).toBeNull();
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

  it('the excerpt is the first 8 KB of text, cut on a character boundary; binary is never excerpted', async () => {
    const text = `${'a'.repeat(EXCERPT_BYTES - 1)}é and more`;
    const files = { dataDir, maxBytes: 1 << 20, download: async (url: string) =>
      (url.endsWith('BIN') ? Buffer.from([0x41, 0x00, 0x42]) : Buffer.from(text)) };
    await ingestEvent(db.sql, SRC, shareEvent('1796115800.000100', [{ ...f('F0TEXT', 9000) }, { ...f('F0BIN', 3),
      url_private_download: 'https://files.slack.com/F0BIN' }]), files);
    const [t, b] = await db.sql<{ id: string }[]>`SELECT id FROM attachments WHERE file_key IN ('F0TEXT', 'F0BIN') ORDER BY ordinal`;
    expect(await attachmentExcerpt(db.sql, dataDir, t?.id ?? '')).toBe('a'.repeat(EXCERPT_BYTES - 1));
    expect(await attachmentExcerpt(db.sql, dataDir, b?.id ?? '')).toBeNull();
    expect(await attachmentPath(db.sql, dataDir, b?.id ?? '')).toMatch(/files\/[0-9a-f]{64}$/);
    expect(await attachmentPath(db.sql, dataDir, '00000000-0000-7000-8000-000000000000')).toBeNull();
  });
});
