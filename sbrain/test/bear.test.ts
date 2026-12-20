// The Bear source (D-360, D-361): the pusher on the Mac (a fake bearcli, a captured ssh), the server's ingest
// (idempotent versions, deletions, attachments), the pipeline (an `internal` document of the owner's, never Q-read, routed
// to the absorb pass) and the absorb pass on notes (latest version only, size slices, settle wait, deletions, no
// commitments, no STYLE.md pass). Every note here is made up.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { runBear } from '../src/cli/bear.js';
import { runSource } from '../src/cli/source.js';
import { ingestBear, linesOf, noteStamp } from '../src/conn/bear/ingest.js';
import { normalizeBear } from '../src/conn/bear/normalize.js';
import { emptyState, jsonLine, main as pushMain, metaStamp, plan, runOnce, sshShip, wireNote, type BearCli, type BearCliNote, type PushState,
  type Ship } from '../src/conn/bear/push.js';
import { BearLine, RawBear } from '../src/conn/bear/raw.js';
import { DELETE_VERSION } from '../src/conn/slack/normalize.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { memorySearch } from '../src/gate/memory.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { absorbStage, NOTE_SETTLE_MS, notesPrompt, withSourceNote, renderNotes, type AbsorbJob, type HistoryMessage } from '../src/orch/absorb.js';
import { DeferJobError, drainJobs } from '../src/orch/jobs.js';
import type { AgentRunInput, AgentRunPort } from '../src/orch/ports.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const ID1 = '0B5E7A10-0000-4000-8000-000000000001';
const ID2 = '0B5E7A10-0000-4000-8000-000000000002';
const ID3 = '0B5E7A10-0000-4000-8000-000000000003';

const meta = (id: string, over: Partial<BearCliNote> = {}): BearCliNote => ({ id, title: `Title ${id.slice(-1)}`, locked: 'no', tags: [],
  hash: 'abc1234', length: 10, created: '2026-01-02T10:00:00Z', modified: '2026-01-05T10:00:00Z', pins: [], location: 'notes',
  todos: 0, done: 0, attachments: [], ...over });

/** A fake bearcli over a note list: list, show, attachments list|save; records the calls. */
function fakeCli(notes: () => BearCliNote[], opts: { content?: (id: string) => string; failShow?: Set<string>;
  files?: Record<string, { filename: string; size: number; bytes: string }[]> } = {}): BearCli & { calls: string[][] } {
  const calls: string[][] = [];
  const cli = async (args: readonly string[]): Promise<string> => {
    calls.push([...args]);
    const [cmd, a, b, c] = args;
    if (cmd === 'list') return JSON.stringify(notes().map(({ content: _c, ...m }) => m));
    if (cmd === 'show') {
      if (opts.failShow?.has(a ?? '')) throw new Error('bearcli show exited 1');
      const n = notes().find((x) => x.id === a);
      if (!n) throw new Error('bearcli show exited 1');
      return JSON.stringify({ ...n, content: opts.content?.(n.id) ?? `# ${n.title ?? ''}\nbody of ${n.id}` });
    }
    if (cmd === 'attachments' && a === 'list') return JSON.stringify((opts.files?.[b ?? ''] ?? []).map(({ filename, size }) => ({ filename, size })));
    if (cmd === 'attachments' && a === 'save') {
      const f = (opts.files?.[b ?? ''] ?? []).find((x) => x.filename === args[4]);
      if (!f || c !== '--filename') throw new Error('bearcli attachments save exited 1');
      return JSON.stringify({ filename: f.filename, size: f.size, base64: Buffer.from(f.bytes).toString('base64') });
    }
    throw new Error(`unexpected bearcli ${args.join(' ')}`);
  };
  return Object.assign(cli, { calls });
}

/** A ship that collects the lines and answers like the server would. */
function captureShip(answer: (lines: string[]) => { code: number; out: string } = () => ({ code: 0, out: '{"ok":true}\n' }))
  : Ship & { batches: string[][] } {
  const batches: string[][] = [];
  const ship: Ship = async (produce) => {
    const lines: string[] = [];
    await produce(async (l) => { lines.push(l); });
    batches.push(lines);
    return answer(lines);
  };
  return Object.assign(ship, { batches });
}

const NOW = new Date('2026-01-10T12:00:00Z');

describe('the Bear pusher (Mac side)', () => {
  const run = async (cli: BearCli, ship: Ship | null, state: PushState, now = NOW): Promise<{ r: Awaited<ReturnType<typeof runOnce>>;
    state: PushState; logs: string[] }> => {
    let saved = state;
    const logs: string[] = [];
    const r = await runOnce({ cli, ship, state, now, heartbeatMs: 10 * 60_000, saveState: (s) => { saved = s; }, log: (l) => logs.push(l) });
    return { r, state: saved, logs };
  };

  it('sends every note the first time, in lines the server\'s schema accepts; then only what changed', async () => {
    let notes = [meta(ID1), meta(ID2, { location: 'trash', tags: ['work/ideas'], pins: ['global'] }), meta(ID3, { locked: 'yes' })];
    const cli = fakeCli(() => notes);
    const ship = captureShip();
    const first = await run(cli, ship, emptyState());
    expect(first.r).toMatchObject({ outcome: 'pushed', notes: 3, changed: 3, deleted: 0 });
    const lines = ship.batches[0]?.map((l) => BearLine.parse(JSON.parse(l))) ?? [];
    expect(lines.map((l) => l.type)).toEqual(['batch', 'note', 'note', 'note', 'live']);
    expect(lines[2]).toMatchObject({ type: 'note', note: { id: ID2, location: 'trash', tags: ['work/ideas'], pinned: true,
      content: `# Title 2\nbody of ${ID2}` } });
    // A locked note: no show, no content.
    expect(lines[3]).toMatchObject({ type: 'note', note: { id: ID3, locked: true, content: null } });
    expect(cli.calls.some((c) => c[0] === 'show' && c[1] === ID3)).toBe(false);
    expect(lines[4]).toEqual({ type: 'live', ids: [ID1, ID2, ID3] });
    expect(Object.keys(first.state.notes).sort()).toEqual([ID1, ID2, ID3]);
    expect(first.state.last_push).toBe(NOW.toISOString());

    // Nothing changed, last push recent: no ssh at all.
    const quiet = await run(cli, ship, first.state, new Date(NOW.getTime() + 60_000));
    expect(quiet.r.outcome).toBe('unchanged');
    expect(ship.batches).toHaveLength(1);
    // Nothing changed for longer than the heartbeat: an empty push, so the server sees the pusher alive.
    const beat = await run(cli, ship, first.state, new Date(NOW.getTime() + 11 * 60_000));
    expect(beat.r.outcome).toBe('pushed');
    expect(ship.batches[1]?.map((l) => (JSON.parse(l) as { type: string }).type)).toEqual(['batch', 'live']);

    // One note edited, one deleted for good: one note line, the live list without the deleted one.
    notes = [meta(ID1, { modified: '2026-01-10T11:00:00Z', hash: 'def5678' }), meta(ID3, { locked: 'yes' })];
    const next = await run(cli, ship, beat.state, new Date(NOW.getTime() + 12 * 60_000));
    expect(next.r).toMatchObject({ outcome: 'pushed', changed: 1, deleted: 1 });
    const l2 = ship.batches[2]?.map((l) => BearLine.parse(JSON.parse(l))) ?? [];
    expect(l2.map((l) => (l.type === 'note' ? l.note.id : l.type))).toEqual(['batch', ID1, 'live']);
    expect(Object.keys(next.state.notes).sort()).toEqual([ID1, ID3]);
  });

  it('keeps its state when the push fails, so the same notes go again; refuses to send an empty list over a known library', async () => {
    const cli = fakeCli(() => [meta(ID1)]);
    const failing = captureShip(() => ({ code: 255, out: 'ssh: connect to host vps: Network is unreachable' }));
    const failed = await run(cli, failing, emptyState());
    expect(failed.r.outcome).toBe('failed');
    expect(failed.state).toEqual(emptyState());
    const ok = captureShip(() => ({ code: 0, out: '{"ok":false,"error":"source bear: paused"}' }));
    expect((await run(cli, ok, emptyState())).r.outcome).toBe('failed');

    const empty = fakeCli(() => []);
    const ship = captureShip();
    const known: PushState = { ...emptyState(), notes: { [ID1]: 'x' }, last_push: '2026-01-01T00:00:00Z' };
    const r = await run(empty, ship, known);
    expect(r.r.outcome).toBe('failed');
    expect(ship.batches).toHaveLength(0);
  });

  it('ships an attachment\'s bytes once; a note bearcli cannot show is left for the next run', async () => {
    const files = { [ID1]: [{ filename: 'scan.png', size: 4, bytes: 'PNG!' }] };
    const cli = fakeCli(() => [meta(ID1, { attachments: ['scan.png'] }), meta(ID2)], { files, failShow: new Set([ID2]) });
    const ship = captureShip();
    const first = await run(cli, ship, emptyState());
    expect(first.r).toMatchObject({ files: 1, skipped: 1 });
    const note = BearLine.parse(JSON.parse(ship.batches[0]?.[1] ?? '{}'));
    expect(note).toMatchObject({ type: 'note', files: [{ filename: 'scan.png', size: 4, base64: Buffer.from('PNG!').toString('base64') }] });
    expect(first.state.files).toEqual({ [`${ID1}/scan.png#4`]: true });
    expect(first.state.notes[ID2]).toBeUndefined(); // not shown: tried again next run
    // The note changes (a tag): sent again, without the file's bytes.
    const cli2 = fakeCli(() => [meta(ID1, { attachments: ['scan.png'], tags: ['x'] })], { files });
    await run(cli2, ship, first.state);
    expect(BearLine.parse(JSON.parse(ship.batches[1]?.[1] ?? '{}'))).toMatchObject({ files: [{ filename: 'scan.png', base64: null }] });
  });

  it('a line separator inside a note never splits its line: escaped by the pusher, and the server splits on \\n only', async () => {
    const note = { type: 'live', ids: ['a\u2028b', 'c\u2029d'] };
    const line = jsonLine(note);
    expect(line).not.toMatch(/[\u2028\u2029]/);
    expect(JSON.parse(line)).toEqual(note);
    // Unescaped (an older pusher), cut in odd places, a multi-byte character split across chunks: the same lines.
    const raw = Buffer.from(`${JSON.stringify(note)}\n{"é":"x\u2028y"}\n${'z'.repeat(70_000)}`);
    const chunks = [raw.subarray(0, 7), raw.subarray(7, 30), raw.subarray(30, 31), raw.subarray(31)];
    const got: string[] = [];
    for await (const l of linesOf(Readable.from(chunks))) got.push(l);
    expect(got).toEqual([JSON.stringify(note), '{"é":"x\u2028y"}', 'z'.repeat(70_000)]);
  });

  it.skipIf(process.platform === 'win32')('ships over ssh: the batch on the remote command\'s stdin, its answer read back', async () => {
    // A stand-in `ssh` first on PATH: it records its arguments and stdin, and answers like the ingest.
    const bin = mkdtempSync(join(tmpdir(), 'sbrain-fake-ssh-'));
    writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\ncat > "$0.stdin"\necho \'{"ok":true,"stored":1}\'\n', { mode: 0o755 });
    const path = process.env['PATH'];
    process.env['PATH'] = `${bin}:${path ?? ''}`;
    try {
      const big = 'x'.repeat(3_000_000); // past the pipe's buffer: the writes wait for drain
      const r = await sshShip('vps', 'sbrain bear ingest bear', ['-o', 'ConnectTimeout=5'])(async (write) => {
        await write('{"type":"batch"}');
        await write(JSON.stringify({ big }));
      });
      expect(r).toEqual({ code: 0, out: '{"ok":true,"stored":1}\n' });
      expect(readFileSync(join(bin, 'ssh.args'), 'utf8').trim().split('\n'))
        .toEqual(['-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '-o', 'ConnectTimeout=5', 'vps', 'sbrain bear ingest bear']);
      expect(readFileSync(join(bin, 'ssh.stdin'), 'utf8')).toBe(`{"type":"batch"}\n${JSON.stringify({ big })}\n`);
    } finally {
      process.env['PATH'] = path;
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('plans by stamp; maps bearcli\'s fields; prints usage for bad arguments', async () => {
    const a = meta(ID1);
    expect(metaStamp(a)).toBe(metaStamp({ ...a }));
    expect(metaStamp(a)).not.toBe(metaStamp({ ...a, location: 'archive' }));
    const p = plan([a], { ...emptyState(), notes: { [ID1]: metaStamp(a), gone: 'x' } });
    expect(p).toMatchObject({ changed: [], deleted: ['gone'] });
    expect(wireNote({ id: ID1, modified: 'not a date' }, NOW)).toMatchObject({ title: '', content: '', location: 'notes',
      modified: NOW.toISOString(), created: NOW.toISOString(), locked: false, pinned: false });
    expect(await pushMain(['--bogus'])).toBe(64);
    expect(await pushMain([])).toBe(64);
  });
});

describe('normalizeBear (pure)', () => {
  const note = { id: ID1, title: 'Groceries', content: '# Groceries\n- milk', tags: ['home'], created: '2026-01-02T10:00:00.000Z',
    modified: '2026-01-05T10:00:00.000Z', location: 'trash' as const, locked: false, pinned: false, todos: 1, done: 0, attachments: [] };
  it('a version is the owner\'s internal document; a deletion has no text and the last version number', () => {
    const raw = RawBear.parse({ v: 1, kind: 'note', account: 'mac', version: 1767607200, first: true, stamp: noteStamp(note), note });
    expect(normalizeBear(raw)).toMatchObject({ kind: 'message', objectKey: `bear:mac:${ID1}`, threadKey: `bear:mac:${ID1}`,
      objectVersion: 1767607200, direction: 'internal', author: null, text: '# Groceries\n- milk', badges: ['trashed'],
      conversation: { key: 'bear:mac', type: 'notes', title: 'Bear' }, permalink: null,
      document: { note_id: ID1, title: 'Groceries', location: 'trash', tags: ['home'],
        link: `bear://x-callback-url/open-note?id=${ID1}` } });
    expect(normalizeBear({ ...raw, first: false, note: { ...note, locked: true, content: null } })).toMatchObject({ kind: 'edit',
      text: null, badges: ['trashed', 'locked'] });
    expect(normalizeBear({ v: 1, kind: 'deleted', account: 'mac', note_id: ID1, title: 'Groceries', at: '2026-01-06T00:00:00.000Z' }))
      .toMatchObject({ kind: 'delete', objectVersion: DELETE_VERSION, text: null, document: { location: 'deleted', title: 'Groceries' } });
    expect(() => normalizeBear({ ...raw, extra: 1 })).toThrow();
  });

  it('renders a slice of notes for the session: title, place, tags, its [bear id] tag, the deletion line', () => {
    const at = new Date('2026-01-05T10:00:00Z');
    const base: HistoryMessage = { id: 'e1', at, direction: 'internal', owner: false, thread_key: `bear:mac:${ID1}`, text: '# Groceries\n- milk',
      author_id: null, author: null, author_kind: null, conversation: 'bear:mac', title: 'Bear', domain: 'personal', scope: 'main',
      project_id: null, kind: 'message', version: 1, document: { note_id: ID1, title: 'Groceries', location: 'trash', tags: ['home'],
        created: '2026-01-02T10:00:00.000Z', attachments: ['list.pdf'] } };
    const t = renderNotes({ timeZone: 'Europe/Paris', readBefore: new Set([`bear:mac:${ID1}`]), messages: [base,
      { ...base, id: 'e2', kind: 'delete', text: '', thread_key: `bear:mac:${ID2}`, document: { note_id: ID2, title: 'Old plan' } }] });
    expect(t).toContain(`## Note "Groceries" · in the trash · modified`);
    expect(t).toContain(`tags #home · [bear ${ID1}] · event e1`);
    expect(t).toContain('(Read before: this is its current version.');
    expect(t).toContain('(Attachments: list.pdf)');
    expect(t).toContain(`## Note "Old plan" · deleted from Bear on`);
    expect(t).toMatch(/· event e2$/m);
    const p = notesPrompt({ source: 'bear', transcript: '/x/transcript.md', notes: 2, left: 3 });
    expect(p).toContain('in /x/transcript.md (3 more come in later slices).');
    expect(p).toContain('[bear');
    expect(p).not.toContain('people/ file');
  });
});

describe.skipIf(!TEST_DB_URL)('the Bear source (live database)', () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-bear-'));
  let n = 0;
  let dir = '';
  let dataDir = '';
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', now: () => NOW };
  const runs: AgentRunInput[] = [];
  /** Each run's transcript, read while the run is on (the pass deletes it after). */
  const transcripts: string[] = [];
  let script: (i: AgentRunInput) => Promise<string> = async () => JSON.stringify({ observations: [], report: 'ok', commitments: [], asks: [] });
  let now = NOW;
  let deps: OrchDeps;
  const port: AgentRunPort = {
    run: async (i) => {
      runs.push(i);
      transcripts.push(transcriptOf(i));
      return { text: await script(i), engineSessionId: null };
    },
    missionWorkspace: async () => { throw new Error('no missions here'); },
  };
  const transcriptOf = (i: AgentRunInput): string => readFileSync(/ in (\S+transcript\.md)/.exec(i.prompt)?.[1] ?? '', 'utf8');
  const eventsIn = (t: string): string[] => [...t.matchAll(/· event ([0-9a-f-]{36})$/gm)].map((m) => m[1] ?? '');
  const job: AbsorbJob = { source: 'bear', conversation: 'bear:mac' };

  const wire = (id: string, over: Partial<BearCliNote> = {}, content?: string): string =>
    JSON.stringify({ type: 'note', note: wireNote({ ...meta(id, over), content: content ?? `# Note ${id.slice(-1)}\nText of ${id.slice(-1)}.` }, NOW), files: [] });
  const batch = (...notes: string[]): string[] => [JSON.stringify({ type: 'batch', v: 1, sent_at: now.toISOString(), agent: 'test' }), ...notes];
  const live = (...ids: string[]): string => JSON.stringify({ type: 'live', ids });
  const ingest = async (lines: string[]): Promise<Awaited<ReturnType<typeof ingestBear>>> => {
    const r = await ingestBear(db.sql, 'bear', (async function* () { yield* lines; })(), { dataDir, now: () => now });
    await pipeline();
    return r;
  };
  const pipeline = async (): Promise<void> => {
    const all = pipelineHandlers(deps);
    if (!all.normalize || !all.route) throw new Error('no pipeline handlers');
    await drainJobs(db.sql, { handlers: { normalize: all.normalize, route: all.route }, backoffMs: () => 0 });
  };
  const eventsOf = async (id: string): Promise<{ id: string; version: number; next: string; text: string | null; origin: string;
    direction: string }[]> => db.sql`
    SELECT e.id::text, e.object_version AS version, r.result->>'next' AS next, e.text, e.origin, e.direction FROM events e
    JOIN event_stages r ON r.event_id = e.id AND r.stage = 'route' WHERE e.object_key = ${`bear:mac:${id}`} ORDER BY e.object_version`;

  beforeAll(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
    expect(await runSource(['add', 'bear', '--connector', 'bear', '--account', 'my mac', '--domain', 'personal'], db.sql, io)).toBe(64);
    expect(await runSource(['add', 'bear', '--connector', 'bear', '--account', 'mac', '--domain', 'personal'], db.sql, io)).toBe(0);
    expect(out.at(-1)).toContain('sbrain bear ingest bear');
  });
  afterAll(async () => {
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    n += 1;
    dir = join(tmp, `k${n}`, 'knowledge');
    dataDir = join(tmp, `k${n}`, 'data');
    expect(ensureKnowledgeRepo(dir).error).toBeNull();
    runs.length = 0;
    transcripts.length = 0;
    now = NOW;
    script = async () => JSON.stringify({ observations: [], report: 'ok', commitments: [], asks: [] });
    deps = { sql: db.sql, gate, now: () => now, knowledgeDir: dir, dataDir, steps: { agentRun: port } as never };
    // Each test starts from no notes.
    await db.sql`DELETE FROM jobs`;
    await db.sql`DELETE FROM event_stages WHERE event_id IN (SELECT id FROM events WHERE source_id = 'bear')`;
    await db.sql`DELETE FROM events WHERE source_id = 'bear'`;
    await db.sql`DELETE FROM attachments WHERE source_id = 'bear'`;
    await db.sql`DELETE FROM raw_inbound WHERE source_id = 'bear'`;
    await db.sql`DELETE FROM runs WHERE agent_id = 'curator'`;
  });

  it('stores each version once, numbers versions past a repeated second, marks deletions, and routes notes to the pass', async () => {
    const first = await ingest(batch(wire(ID1), wire(ID2, { location: 'archive' }), wire(ID3, { locked: 'yes' }), live(ID1, ID2, ID3)));
    expect(first).toEqual({ notes: 3, stored: 3, duplicates: 0, deleted: 0, files: 0, live: 3 });
    // A resend (the pusher lost the answer): nothing twice.
    expect(await ingest(batch(wire(ID1), wire(ID2, { location: 'archive' }), live(ID1, ID2, ID3))))
      .toMatchObject({ stored: 0, duplicates: 2, deleted: 0 });
    // Trashed without a new modification time: a new version, numbered past the last one.
    await ingest(batch(wire(ID1, { location: 'trash' }), live(ID1, ID2, ID3)));
    const v = await eventsOf(ID1);
    expect(v.map((e) => e.version)).toEqual([1767607200, 1767607201]);
    expect(v.map((e) => e.next)).toEqual(['absorb', 'absorb']);
    expect(v[0]).toMatchObject({ direction: 'internal', origin: 'owner', text: `# Note 1\nText of 1.` });
    // A locked note has no text: stored, not read.
    expect(await eventsOf(ID3)).toMatchObject([{ next: 'locked', text: null }]);
    // Deleted for good in Bear (missing from the live list): one deletion, routed to the pass (a version was).
    now = new Date(NOW.getTime() + 60_000);
    expect(await ingest(batch(live(ID1, ID3)))).toMatchObject({ deleted: 1 });
    expect(await ingest(batch(live(ID1, ID3)))).toMatchObject({ deleted: 0 });
    expect((await eventsOf(ID2)).map((e) => [e.version, e.next])).toEqual([[1767607200, 'absorb'], [DELETE_VERSION, 'absorb']]);
    // Nothing is Q-read; one absorb job for the source's notes; the cursors.
    expect(await db.sql`SELECT task FROM jobs WHERE task IN ('qread', 'inbound')`).toEqual([]);
    expect(await db.sql`SELECT job_key FROM jobs WHERE task = 'absorb' AND status = 'queued'`).toEqual([{ job_key: 'absorb:bear:bear:mac' }]);
    expect(await db.sql`SELECT value FROM source_cursors WHERE source_id = 'bear' AND cursor_key = '_last_push'`)
      .toEqual([{ value: now.toISOString() }]);
  });

  it('stores attachments with their version, and reuses a file shipped before', async () => {
    const withFile = JSON.stringify({ type: 'note', note: wireNote({ ...meta(ID1, { attachments: ['scan.png'] }), content: 'x' }, NOW),
      files: [{ filename: 'scan.png', size: 4, base64: Buffer.from('PNG!').toString('base64') }] });
    expect(await ingest(batch(withFile))).toMatchObject({ stored: 1, files: 1, live: null });
    const again = JSON.stringify({ type: 'note', note: wireNote({ ...meta(ID1, { attachments: ['scan.png'], tags: ['t'] }), content: 'x' }, NOW),
      files: [{ filename: 'scan.png', size: 4, base64: null }] });
    await ingest(batch(again));
    const rows = await db.sql<{ status: string; sha256: string | null; mime: string | null }[]>`
      SELECT status, sha256, mime FROM attachments WHERE source_id = 'bear' ORDER BY created_at`;
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.status === 'stored' && r.mime === 'image/png' && r.sha256 === rows[0]?.sha256)).toBe(true);
  });

  it('a kind the owner skips is recorded with its name and type, never stored (D-443)', async () => {
    await db.sql`UPDATE sources SET scope = ${db.sql.json({ attachments_skip_kinds: ['video'] })} WHERE id = 'bear'`;
    try {
      const withClip = JSON.stringify({ type: 'note', note: wireNote({ ...meta(ID2, { attachments: ['clip.mov', 'scan.png'] }), content: 'y' }, NOW),
        files: [{ filename: 'clip.mov', size: 5, base64: Buffer.from('MOOV!').toString('base64') },
          { filename: 'scan.png', size: 4, base64: Buffer.from('PNG!').toString('base64') }] });
      expect(await ingest(batch(withClip))).toMatchObject({ stored: 1, files: 2 });
      const rows = await db.sql<{ name: string; status: string; sha256: string | null; mime: string | null; size: string }[]>`
        SELECT a.name, a.status, a.sha256, a.mime, a.size::text AS size FROM attachments a JOIN raw_inbound r ON r.id = a.raw_id
        WHERE a.source_id = 'bear' AND r.payload->'note'->>'id' = ${ID2} ORDER BY a.ordinal`;
      expect(rows.map((r) => [r.name, r.status, r.mime, r.size, r.sha256 === null])).toEqual([
        ['clip.mov', 'skipped_kind', 'video/quicktime', '5', true], ['scan.png', 'stored', 'image/png', '4', false]]);
    } finally {
      await db.sql`UPDATE sources SET scope = '{}' WHERE id = 'bear'`;
    }
  });

  it('the CLI reads stdin and answers one JSON line; a malformed batch is refused', async () => {
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
    const stdin = Readable.from([`${batch(wire(ID1), live(ID1)).join('\n')}\n`]);
    expect(await runBear(['ingest', 'bear'], { sql: db.sql, dataDir, stdin, io })).toBe(0);
    expect(JSON.parse(out.at(-1) ?? '')).toMatchObject({ ok: true, source: 'bear', stored: 1, live: 1 });
    expect(await runBear(['ingest', 'bear'], { sql: db.sql, dataDir, stdin: Readable.from([`${wire(ID2)}\n`]), io })).toBe(1);
    expect(JSON.parse(out.at(-1) ?? '')).toMatchObject({ ok: false, error: 'the first line is not the batch line' });
    expect(await runBear(['ingest', 'nope'], { sql: db.sql, dataDir, stdin: Readable.from([]), io })).toBe(1);
    expect(await runBear(['ingest'], { sql: db.sql, dataDir, stdin: Readable.from([]), io })).toBe(64);
  });

  it('absorbs the latest version of each note, in size slices; waits for a note being edited; reads a deletion; no commitments, no STYLE.md', async () => {
    await ingest(batch(wire(ID1), wire(ID2, { tags: ['home'] }), live(ID1, ID2)));
    await ingest(batch(wire(ID1, { modified: '2026-01-06T10:00:00Z' }, '# Note 1\nNewer text.'), live(ID1, ID2)));
    const [v1, v2] = await eventsOf(ID1);
    const [w1] = await eventsOf(ID2);
    script = async (i) => {
      expect(i.purpose).toBe('absorb');
      expect(i.prompt).toContain('Absorb pass on the owner\'s Bear notes');
      const t = transcriptOf(i);
      expect(t).not.toContain('Text of 1.'); // the superseded version is not read
      return JSON.stringify({ observations: [], report: 'topics/home.md', commitments: [{ event: v2?.id, side: 'me', text: 'Buy milk', due_text: null }],
        asks: [{ event: v2?.id, text: 'x' }] });
    };
    // One note per slice (the test's count): the older change first, the job goes back to the queue for the next.
    await expect(absorbStage(deps, job, null, undefined, { slice: 1 })).rejects.toThrow(DeferJobError);
    expect(eventsIn(transcripts[0] ?? '')).toEqual([w1?.id]);
    expect(runs[0]?.prompt).toContain('(1 more come in later slices)');
    expect(await absorbStage(deps, job, null, undefined, { slice: 1 })).toBe('absorbed');
    expect(eventsIn(transcripts[1] ?? '')).toEqual([v2?.id]);
    const stages = await db.sql<{ id: string; result: Record<string, unknown> }[]>`
      SELECT event_id::text AS id, result FROM event_stages WHERE stage = 'absorb' AND event_id = ANY(${[v1?.id ?? '', v2?.id ?? '']}::uuid[])`;
    expect(Object.fromEntries(stages.map((s) => [s.id, s.result]))[v1?.id ?? '']).toEqual({ superseded_by: v2?.id, asks: [] });
    expect(await db.sql`SELECT 1 FROM commitments WHERE source_event IS NOT NULL`).toEqual([]);
    expect(await db.sql`SELECT 1 FROM jobs WHERE task = 'absorb' AND payload ? 'style'`).toEqual([]);

    // A note edited a minute ago waits until it settles, then its new version is read as one read before.
    now = new Date('2026-01-10T12:00:00Z');
    await ingest(batch(wire(ID2, { modified: '2026-01-10T11:59:00Z', tags: ['home'] }, '# Note 2\nEdited.'), live(ID1, ID2)));
    const wait = absorbStage(deps, job, null);
    await expect(wait).rejects.toThrow(DeferJobError);
    await expect(wait).rejects.toMatchObject({ delayMs: NOTE_SETTLE_MS - 60_000 });
    now = new Date(now.getTime() + NOTE_SETTLE_MS);
    script = async (i) => {
      expect(transcriptOf(i)).toContain('(Read before: this is its current version.');
      return JSON.stringify({ observations: [], report: 'ok', commitments: [], asks: [] });
    };
    expect(await absorbStage(deps, job, null)).toBe('absorbed');

    // Deleted in Bear: the pass is told; a deletion of a note never read is marked without a session.
    await ingest(batch(wire(ID3, { locked: 'yes' }), live(ID2, ID3)));
    script = async (i) => {
      const t = transcriptOf(i);
      expect(t).toContain('· deleted from Bear on');
      expect(t).toContain(`[bear ${ID1}]`);
      return JSON.stringify({ observations: [], report: 'removed', commitments: [], asks: [] });
    };
    const before = runs.length;
    expect(await absorbStage(deps, job, null)).toBe('absorbed');
    expect(runs.length).toBe(before + 1);
    // Search finds the notes' words (the events' search vector).
    expect((await memorySearch(db.sql, null, 'Edited')).map((h) => h.type)).toContain('event');
  });

  it('stores and indexes a note too long for one search vector (D-361)', async () => {
    // About 3 MB of distinct words: its whole vector is over Postgres's 1 MB limit.
    const huge = `Zanzibarquest opening line\n${Array.from({ length: 400_000 }, (_, i) => `w${(i * 7919 % 300_000).toString(36)}`).join(' ')}`;
    expect(await ingest(batch(wire(ID1, {}, huge), live(ID1)))).toMatchObject({ stored: 1 });
    const [e] = await db.sql<{ len: number }[]>`SELECT length(text) AS len FROM events WHERE object_key = ${`bear:mac:${ID1}`}`;
    expect(e?.len).toBe(huge.length);
    expect((await memorySearch(db.sql, null, 'Zanzibarquest')).map((h) => h.type)).toContain('event');
  });
});

describe('the owner\'s note on a source (D-372)', () => {
  it('follows the first message, quoted, and leaves the prompt unchanged without one', () => {
    expect(withSourceNote(null, 'P')).toBe('P');
    const p = withSourceNote('Shared with a friend.\nSome chats are jokes.', 'P');
    expect(p.startsWith('P\n\nWhat the owner says about this source')).toBe(true);
    expect(p.endsWith('> Shared with a friend.\n> Some chats are jokes.')).toBe(true);
  });
});
