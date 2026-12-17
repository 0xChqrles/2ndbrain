// E2E review of the two owner workflows on the merged usable-mvp code: real startServe (orch, gate MCP, outbox, web
// cockpit, quick pool), a scripted Claude Code binary for the Lead turn (launched by the real claude driver, calling
// the real MCP endpoint), a fake Writer step engine, a scripted warm process, an ingest fake Slack and a send fake
// Slack. Synthetic data only.

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPairingCode } from '../src/cockpit/web/auth.js';
import { withNameLookups } from '../src/conn/slack/connector.js';
import { sweepHistory, type SlackSource } from '../src/conn/slack/ingest.js';
import { compareTs } from '../src/conn/slack/raw.js';
import type { SlackConversation, SlackWebApi } from '../src/conn/slack/web.js';
import { loadInstanceConfig, systemDirPath } from '../src/core/config.js';
import { sha256 } from '../src/core/hash.js';
import { planACredentials } from '../src/core/lanes.js';
import { killAll } from '../src/core/children.js';
import { setOwnerSetting } from '../src/gate/settings.js';
import { buildSyntheticRepo, mirrorDir } from '../src/harness/repo.js';
import { createWarmSpawn } from '../src/harness/warm.js';
import { addProject } from '../src/orch/projects.js';
import { latestAsks } from '../src/orch/quick.js';
import { defaultModels } from '../src/runner/models.js';
import type { StepEngine } from '../src/runner/engine.js';
import { FakeSlackSend, OWNER, TEAM } from './support/slack-api-mock.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM = systemDirPath(loadInstanceConfig({}));
const FIXTURE = new URL('../../fixtures/synthetic/repos/runtime-synth/', import.meta.url).pathname;
const SUPPORT = new URL('./support/', import.meta.url).pathname;
const WRITER_TEXT = 'Yes! The scheduler fix shipped Tuesday, release notes coming tomorrow.';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
/** The run's observations, printed only with E2E_LOUD (a default run stays quiet). */
const say = (...a: unknown[]): void => { if (process.env['E2E_LOUD']) console.log(...a); };
const loud = { debug() {}, info() {}, warn: (m: string, f?: unknown) => console.warn('WARN', m, f ?? ''), error: (m: string, f?: unknown) => console.warn('ERROR', m, f ?? '') };

const freePort = async (): Promise<number> => {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const p = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
};

const now = Date.now() / 1000;
const ts = (agoMin: number, seq: number): string => `${Math.floor(now - agoMin * 60)}.${String(seq).padStart(6, '0')}`;
const ROOT = ts(50, 1);
const R1 = ts(40, 2);
const R2 = ts(30, 3);
const DMTS = ts(10, 4);

class IngestSlack implements SlackWebApi {
  convs: { conv: SlackConversation; messages: Record<string, unknown>[]; replies?: Record<string, unknown>[] }[] = [
    { conv: { id: 'C0PARSER01', type: 'channel', name: 'parser-demo-dev' },
      messages: [{ type: 'message', ts: ROOT, user: 'U0SAM0001', text: 'Release plan for the scheduler?', thread_ts: ROOT, reply_count: 2, latest_reply: R2 }],
      replies: [
        { type: 'message', ts: ROOT, user: 'U0SAM0001', text: 'Release plan for the scheduler?', thread_ts: ROOT, reply_count: 2, latest_reply: R2 },
        { type: 'message', ts: R1, user: 'U0SAM0001', text: 'I think we wait for the fix.', thread_ts: ROOT },
        { type: 'message', ts: R2, user: 'U0ALEX001', text: `<@${OWNER}> did the scheduler fix ship? I need it for the demo.`, thread_ts: ROOT },
      ] },
    { conv: { id: 'D0ALEX0001', type: 'im', user: 'U0ALEX001' },
      messages: [{ type: 'message', ts: DMTS, user: 'U0ALEX001', text: 'are we still on for the demo on Friday?' }] },
  ];
  async authTest() { return { teamId: TEAM, userId: OWNER, url: 'https://synthetic-example.slack.com/' }; }
  async openSocketUrl() { return 'wss://fake/1'; }
  async listConversations() { return { conversations: this.convs.map((c) => c.conv), next: null }; }
  async history(channel: string, oldest: string) {
    return { messages: (this.convs.find((c) => c.conv.id === channel)?.messages ?? []).filter((m) => compareTs(String(m['ts']), oldest) > 0), next: null };
  }
  async replies(channel: string, _t: string, oldest: string) {
    return { messages: (this.convs.find((c) => c.conv.id === channel)?.replies ?? []).filter((m) => compareTs(String(m['ts']), oldest) > 0), next: null };
  }
  async members() { return []; }
  async userName(id: string) { return id === 'U0ALEX001' ? 'Alex Synthetic' : id === 'U0SAM0001' ? 'Sam Example' : null; }
}

const until = async <T>(f: () => Promise<T | null | undefined | false>, ms = 15_000, what = 'condition'): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe.skipIf(!TEST_DB_URL)('e2e: both owner workflows on the merged code', () => {
  let db: FreshDb;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-e2e-')));
  const leadRec = join(dir, 'lead.jsonl');
  const warmRec = join(dir, 'warm.jsonl');
  const steps: { agent: string; lane?: string }[] = [];
  const observed: { tool: string; args: unknown; ok: boolean; result: string }[] = [];
  const REAL_LEAD = !!process.env['E2E_REAL_LEAD'];
  const writerBriefs: string[] = [];
  const send = new FakeSlackSend();
  let served: Awaited<ReturnType<typeof import('../src/serve.js')['startServe']>> | null = null;
  let origin = '';
  let cookie = '';
  let csrf = '';

  const req = (path: string, o: { method?: string; form?: Record<string, string>; json?: unknown; headers?: Record<string, string> } = {}) =>
    fetch(`${origin}${path}`, { method: o.method ?? (o.form || o.json !== undefined ? 'POST' : 'GET'), redirect: 'manual',
      headers: { Cookie: `sb_dev=${cookie}`, Origin: origin, ...(o.form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(o.json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(o.headers ?? {}) },
      ...(o.form ? { body: new URLSearchParams(o.form).toString() } : o.json !== undefined ? { body: JSON.stringify(o.json) } : {}) });

  beforeAll(async () => {
    db = await freshDb();
    const knowledge = join(dir, 'knowledge');
    mkdirSync(join(knowledge, 'people'), { recursive: true });
    const g = (...a: string[]) => execFileSync('git', ['-C', knowledge, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...a]);
    g('init', '-q');
    writeFileSync(join(knowledge, 'STYLE.md'), '# Style\n\n- Short, warm, no sign-off.\n');
    writeFileSync(join(knowledge, 'MEMORY.md'), '# Memory\n\n- The demo with Alex is on Friday at 10.\n');
    g('add', '-A');
    g('commit', '-q', '-m', 'seed');
    const mirrors = join(dir, 'mirrors');
    await buildSyntheticRepo(FIXTURE, mirrorDir(mirrors, 'test-org/parser-demo'));
    const tpl = readFileSync(join(SYSTEM, 'agents', 'pl-template.md'), 'utf8');
    await addProject(db.sql, { name: 'parser-demo', repo: 'test-org/parser-demo', domain: 'work', url: 'file:///dev/null', defaultBranch: 'main',
      template: { file: 'system/agents/pl-template.md', sha: sha256(tpl).toString('hex') } });
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
      VALUES ('slack-work', 'slack', ${`${TEAM}/${OWNER}`}, 'work', ARRAY['in', 'out'], 'active', 'test')`;
    expect((await setOwnerSetting(db.sql, { key: 'autonomy', value: 'pull', actor: 'owner:cli', channel: 'cli' })).ok ?? true).toBeTruthy();

    // The Lead's claude: the scripted binary behind a shim, as SBRAIN_CLAUDE_BIN would name it.
    const REAL = process.env['E2E_REAL_LEAD'] ?? '';
    const shim = REAL || join(dir, 'claude');
    if (!REAL) writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(SUPPORT, 'fake-lead.mjs'))} "$@"\n`);
    if (!REAL) chmodSync(shim, 0o755);
    process.env['FAKE_LEAD_RECORD'] = leadRec;
    const credentials = planACredentials('sk-ant-oat01-fake-e2e-token');
    const proxyPort = await freePort();
    const webPort = await freePort();
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;
    const stepEngine: StepEngine = { name: 'fake', async run(spec, auth) {
      steps.push({ agent: spec.agent, ...(auth.lane ? { lane: auth.lane } : {}) });
      if (spec.agent === 'writer') {
        // Scripted runs get the fixed text; a real Lead gets its own brief back (it checks the draft against what it asked).
        const brief = String((spec.input as { brief?: string }).brief ?? '');
        writerBriefs.push(brief);
        const said = /:\s*(.+?\.)(\s|$)/.exec(brief)?.[1] ?? brief; // the content after "Reply to X: ", first sentence
        return { output: spec.output.parse({ v: 1, text: REAL_LEAD ? said : WRITER_TEXT }) };
      }
      throw new Error(`no model for ${spec.agent} in this test`);
    } };
    const { startServe } = await import('../src/serve.js');
    served = await startServe({ sql: db.sql, env: 'dev', log: process.env['E2E_LOUD'] ? loud : quiet, haltSentinel: join(dir, 'halt', 'HALT'), dataDir: join(dir, 'data'),
      mirrorsDir: mirrors, knowledgeDir: knowledge, stepEngine,
      leadEngine: { kind: 'claude-cli', proxyUrl, credentials, claudeBin: shim, models: defaultModels() },
      proxy: { host: '127.0.0.1', port: proxyPort }, mcp: { host: '127.0.0.1', port: 0 },
      pool: { lanes: { claude: [{ lane: 'claude-a', account: 'a' }], codex: [], gemini: { account: 'default' } }, models: defaultModels() },
      web: { host: '127.0.0.1', port: webPort, push: false },
      quick: { spawn: createWarmSpawn({ proxyUrl, credentials, command: [process.execPath, join(SUPPORT, 'fake-warm.mjs')], extraEnv: { FAKE_WARM_RECORD: warmRec } }) },
      mcpObserve: (c) => observed.push({ tool: c.tool, args: c.args, ok: c.ok, result: JSON.stringify(c.result).slice(0, 1500) }),
      executors: { slack: { client: send } }, systemDir: SYSTEM, orch: { pollMs: 50, outboxMs: 50 } });
    origin = `http://127.0.0.1:${webPort}`;
    const { code } = await createPairingCode(db.sql, new Date());
    const paired = await fetch(`${origin}/pair`, { method: 'POST', redirect: 'manual', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, name: 'phone' }) });
    cookie = /sb_dev=([A-Za-z0-9_-]{43})/.exec(paired.headers.get('set-cookie') ?? '')?.[1] ?? '';
    const [d] = await db.sql<{ csrf_token: string }[]>`SELECT csrf_token FROM web_devices ORDER BY created_at DESC LIMIT 1`;
    csrf = d?.csrf_token ?? '';

    // The Slack sweep (the connector's catch-up path) stores the raw rows; serve's orch runs normalize and route.
    const f = new IngestSlack();
    const src: SlackSource = withNameLookups({ id: 'slack-work', account: `${TEAM}/${OWNER}`, teamId: TEAM, ownerUserId: OWNER,
      teamUrl: 'https://synthetic-example.slack.com/' }, f);
    const sw = await sweepHistory(db.sql, src, f, { now: new Date() });
    expect(sw.stored).toBe(4);
    await until(async () => (await db.sql`SELECT 1 FROM events e JOIN event_stages s ON s.event_id = e.id AND s.stage = 'normalize'
      WHERE e.source_id = 'slack-work'`).length === 4, 15_000, 'normalize of 4 events');
    await until(async () => (await db.sql`SELECT 1 FROM jobs WHERE status NOT IN ('done', 'failed', 'dead')`).length === 0 || null, 15_000, 'pipeline idle')
      .catch(() => undefined);
  }, 60_000);

  afterAll(async () => {
    await served?.stop();
    killAll();
    await db?.drop();
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('workflow 1: "look at what Alex said on slack" from the web thread → message_find → draft card → one Slack send', async () => {
    expect(observed).toEqual([]);
    const opened = await req('/threads', { form: { _csrf: csrf, agent: 'pl:parser-demo', mode: 'discuss' } });
    const loc = opened.headers.get('location') ?? '';
    const threadId = /^\/thread\/([0-9a-f-]{36})$/.exec(loc)?.[1];
    expect(threadId, `POST /threads → ${opened.status} ${loc}`).toBeDefined();
    const t0 = Date.now();
    const sent = await req(`/thread/${threadId}/reply`, { form: { _csrf: csrf, text: process.env['E2E_ASK'] ?? 'look at what Alex said on slack' } });
    expect(sent.headers.get('location')).toBe(`/thread/${threadId}?n=sent`);
    // The live stream, opened before the message, like the page's script.
    const ctl = new AbortController();
    const events: { event: string; data: unknown }[] = [];
    const v0 = /id="thread-view" data-v="([^"]+)"/.exec(await (await req(`/thread/${threadId}?n=sent`)).text())?.[1] ?? '';
    const liveRes = await fetch(`${origin}/thread/${threadId}/live?v=${encodeURIComponent(v0)}`, { headers: { Cookie: `sb_dev=${cookie}` }, signal: ctl.signal });
    expect(liveRes.status).toBe(200);
    const pump = (async () => {
      const r = liveRes.body!.getReader();
      let buf = '';
      try {
        for (;;) {
          const { done, value } = await r.read();
          if (done) break;
          buf += new TextDecoder().decode(value);
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const b = buf.slice(0, i); buf = buf.slice(i + 2);
            const ev = /^event: (.*)$/m.exec(b)?.[1]; const data = /^data: (.*)$/m.exec(b)?.[1];
            if (ev) events.push({ event: ev, data: data ? JSON.parse(data) : null });
          }
        }
      } catch { /* aborted */ }
    })();
    const reply = await until(async () => {
      const [m] = await db.sql<{ text: string }[]>`SELECT text FROM messages WHERE thread_id = ${threadId!} AND author = 'agent' ORDER BY seq DESC LIMIT 1`;
      const [j] = await db.sql<{ status: string; last_error: string | null }[]>`SELECT status, last_error FROM jobs WHERE task = 'lead.turn' ORDER BY created_at DESC LIMIT 1`;
      if (j?.status === 'failed' || j?.status === 'dead') throw new Error(`lead.turn ${j.status}: ${j.last_error}`);
      return m?.text ?? null;
    }, REAL_LEAD ? 400_000 : 30_000, 'the agent reply');
    const turnMs = Date.now() - t0;
    say('E2E workflow 1: turn ms', turnMs, '\nreply:', reply);
    say('E2E observed MCP calls:', JSON.stringify(observed, null, 1));
    if (!REAL_LEAD) {
    const calls = readFileSync(leadRec, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
    say('E2E lead calls:', JSON.stringify(calls.filter((c) => c['method']).map((c) => ({ m: c['method'], p: c['params'], r: JSON.stringify(c['result']).slice(0, 600) })), null, 1));
    const start = calls[0]!;
    expect(start['prompt']).toContain('look at what Alex said on slack');
    expect(start['auth']).toBeGreaterThan(10); // the token was expanded from SBRAIN_SESSION_TOKEN
    const list = calls.find((c) => c['method'] === 'tools/list');
    expect((list?.['result']?.result?.tools ?? []).map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(['message_find', 'message_draft']));
    const find = calls.find((c) => c['method'] === 'tools/call' && c['params']?.name === 'message_find');
    const found = JSON.parse(find?.['result']?.result?.content?.[0]?.text ?? '{}');
    expect(found.ok).toBe(true);
    const alex = found.messages.filter((m: { author: string }) => m.author === 'Alex Synthetic');
    expect(alex.map((m: { text: string }) => m.text)).toEqual(expect.arrayContaining([`<@${OWNER}> did the scheduler fix ship? I need it for the demo.`]));
    expect(reply).toContain('did the scheduler fix ship?');
    expect(reply).toContain(WRITER_TEXT);
    }

    // The live view saw the tool calls and done.
    await until(async () => events.some((e) => e.event === 'done') || null, 5_000, 'done event').catch(() => undefined);
    ctl.abort();
    await pump;
    say('E2E live events:', JSON.stringify(events));

    // The card shows in the thread page, with Send.
    const [draft] = await db.sql<{ id: string; text: string; review: string | null; conversation: string; thread_key: string }[]>`
      SELECT id, text, review, conversation, thread_key FROM message_drafts ORDER BY created_at DESC LIMIT 1`;
    say('E2E writer briefs:', JSON.stringify(writerBriefs));
    const CARD_TEXT = REAL_LEAD ? draft!.text : WRITER_TEXT;
    expect(draft?.text).toBe(CARD_TEXT);
    const page = await (await req(`/thread/${threadId}`)).text();
    expect(page).toContain(`action="/draft/${draft!.id}/send"`);
    if (!REAL_LEAD) expect(page).toContain('scheduler fix shipped Tuesday');
    if (!REAL_LEAD) expect(steps.filter((s) => s.agent === 'writer')).toHaveLength(1);

    // Send, twice: one post, in the thread of Alex's message.
    const tap = await req(`/draft/${draft!.id}/send`, { form: { _csrf: csrf, back: `/thread/${threadId}` } });
    expect(tap.headers.get('location')).toBe(`/thread/${threadId}?n=draft_sent`);
    const tap2 = await req(`/draft/${draft!.id}/send`, { form: { _csrf: csrf, back: `/thread/${threadId}` } });
    say('E2E second tap →', tap2.status, tap2.headers.get('location'));
    await until(async () => send.posts >= 1 || null, 10_000, 'the Slack post');
    await new Promise((r) => setTimeout(r, 600));
    expect(send.posts).toBe(1);
    say('E2E card post:', JSON.stringify(send.messages.at(-1)));
    expect(send.messages.at(-1)).toMatchObject({ channel: 'C0PARSER01', thread_ts: ROOT, text: CARD_TEXT });
    const acts = await db.sql<{ type: string; status: string }[]>`SELECT type, status FROM actions WHERE type LIKE 'slack.%'`;
    say('E2E actions after workflow 1:', JSON.stringify(acts));
    expect(acts).toHaveLength(1);
  }, 600_000);

  it('workflow 2: latestAsks → /quick/ask (SSE) → /quick/send → one Slack send', async () => {
    const asks = await latestAsks(db.sql, { limit: 10 });
    say('E2E latestAsks:', JSON.stringify(asks.map((a) => ({ who: a.who, where: a.where, text: a.text, asksYou: a.asksYou, canSend: a.canSend }))));
    const dm = asks.find((a) => a.text === 'are we still on for the demo on Friday?');
    expect(dm).toMatchObject({ who: 'Alex Synthetic', where: 'Slack DM', asksYou: true, canSend: true });
    const page = await (await req('/quick')).text();
    expect(page).toContain(`value="${dm!.id}"`);
    const t0 = Date.now();
    const r = await req('/quick/ask', { json: { event_id: dm!.id }, headers: { 'X-CSRF': csrf } });
    expect(r.status).toBe(200);
    const body = await r.text();
    const total = Date.now() - t0;
    const evs = body.split('\n\n').filter((b) => b.trim()).map((b) => ({ event: /^event: (.*)$/m.exec(b)?.[1], data: JSON.parse(/^data: (.*)$/m.exec(b)?.[1] ?? '{}') }));
    say('E2E quick events:', JSON.stringify(evs), 'ms', total);
    const done = evs.find((e) => e.event === 'done')?.data as { answer_id: string; text: string; can_send: boolean };
    expect(evs.filter((e) => e.event === 'delta').length).toBeGreaterThan(1);
    expect(done).toMatchObject({ text: 'Yes, still on for Friday at 10, see you there.', can_send: true });
    const turns = readFileSync(warmRec, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
    const asked = turns.filter((t) => t['kind'] === 'turn' && t['asked'] !== '<warmup/>').at(-1)?.['asked'] as string;
    say('E2E quick turn sent to the warm process:\n', asked);
    expect(asked).toContain('are we still on for the demo on Friday?');
    const sys = turns.find((t) => t['kind'] === 'start')?.['argv'] as string[];
    expect(sys.at(-1)).toContain('The demo with Alex is on Friday at 10.');
    const before = send.posts;
    const s1 = await req('/quick/send', { json: { answer_id: done.answer_id }, headers: { 'X-CSRF': csrf } });
    expect(await s1.json()).toEqual({ ok: true, text: 'Sent.' });
    const s2 = await req('/quick/send', { json: { answer_id: done.answer_id }, headers: { 'X-CSRF': csrf } });
    expect((await s2.json() as { ok: boolean }).ok).toBe(false);
    await until(async () => send.posts > before || null, 10_000, 'the quick Slack post');
    await new Promise((r2) => setTimeout(r2, 600));
    expect(send.posts).toBe(before + 1);
    say('E2E quick post:', JSON.stringify(send.messages.at(-1)));
    expect(send.messages.at(-1)).toMatchObject({ channel: 'D0ALEX0001', text: 'Yes, still on for Friday at 10, see you there.' });
  }, 60_000);

  it('workflow 2 on a channel thread message: the quick answer goes into the thread, once', async () => {
    const asks = await latestAsks(db.sql, { limit: 10 });
    const t = asks.find((a) => a.text.includes('did the scheduler fix ship?'));
    expect(t).toMatchObject({ where: 'Slack #parser-demo-dev', canSend: true });
    const body = await (await req('/quick/ask', { json: { event_id: t!.id }, headers: { 'X-CSRF': csrf } })).text();
    const done = JSON.parse(/event: done\ndata: (.*)/.exec(body)?.[1] ?? '{}') as { answer_id: string; can_send: boolean };
    expect(done.can_send).toBe(true);
    const before = send.posts;
    const r = await (await req('/quick/send', { json: { answer_id: done.answer_id }, headers: { 'X-CSRF': csrf } })).json();
    say('E2E quick thread send:', JSON.stringify(r));
    await until(async () => send.posts > before || null, 10_000, 'the quick thread post');
    await new Promise((r2) => setTimeout(r2, 400));
    expect(send.posts).toBe(before + 1);
    expect(send.messages.at(-1)).toMatchObject({ channel: 'C0PARSER01', thread_ts: ROOT });
  }, 60_000);

  it('pull: nothing notified the owner about the messages they received, no Q-read ran', async () => {
    const n = await db.sql<{ kind: string; text: string | null }[]>`SELECT * FROM notifications`;
    say('E2E notifications:', JSON.stringify(n).slice(0, 1500));
    say('E2E steps:', JSON.stringify(steps));
    const runs = await db.sql<{ agent_id: string; trigger_kind: string; status: string }[]>`SELECT agent_id, trigger_kind, status FROM runs ORDER BY started_at`;
    say('E2E runs:', JSON.stringify(runs));
    const jobs = await db.sql<{ task: string; status: string; n: number }[]>`SELECT task, status, count(*)::int AS n FROM jobs GROUP BY 1, 2 ORDER BY 1`;
    say('E2E jobs:', JSON.stringify(jobs));
    expect(runs.filter((r) => !['turn', 'quick', 'draft', 'message'].includes(r.trigger_kind))).toEqual([]);
    expect(steps.filter((s) => s.agent === 'qreader')).toEqual([]);
    // Nothing was pushed: the one row is the thread turn's card, logged (shown inline where the owner asked for it).
    expect(await db.sql`SELECT kind, tier, delivery FROM notifications WHERE delivered_at IS NOT NULL OR delivery <> 'log'`).toEqual([]);
    expect(await db.sql`SELECT kind, tier FROM notifications`).toEqual([{ kind: 'send', tier: 'silent' }]);
    expect(existsSync(leadRec)).toBe(true);
  });
});
