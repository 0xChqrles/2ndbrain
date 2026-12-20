// The Knowledge conversation in the cockpit (/knowledge/ask; knowledge/conversation.ts, D-418): over HTTP on the web
// cockpit's own server with a paired device. Each question is read at knowledge HEAD as it is when asked (never the
// working tree), and the conversation goes on across a commit; a halt, a pause or no Gemini lane refuses the question
// before any call; a forget drops the conversations; with serve stopped the page says so; nothing typed is lost.
// Scripted model calls, synthetic data only. Runs only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPairingCode } from '../src/cockpit/web/auth.js';
import type { KnowledgeAskPort } from '../src/cockpit/web/knowledge/index.js';
import { CSP, createWebServer } from '../src/cockpit/web/server.js';
import { m0Registry } from '../src/gate/actions.js';
import { audit, type GateDeps } from '../src/gate/gateway.js';
import type { ArchiveCall } from '../src/orch/archive-input.js';
import { agyFailure } from '../src/runner/agy.js';
import { StepError } from '../src/runner/engine.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }
type Seen = [number, string, string, ...unknown[]][];

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args]);
}

describe.skipIf(!TEST_DB_URL)('the Knowledge conversation in the cockpit (live database, scripted model)', () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-ask-'));
  const knowledge = join(tmp, 'knowledge');
  const sentinel = join(tmp, 'halt', 'HALT');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', haltSentinel: sentinel, now: () => new Date() };
  /** Every model call's excerpts; the scripted answer cites the first excerpt that mentions the train. */
  const calls: Seen[] = [];
  let lane = true;
  /** When set, the model call fails with it (D-444). */
  let failure: unknown = null;
  const answer: ArchiveCall = async (page) => {
    if (failure !== null) throw failure;
    const excerpts = (page.input as { excerpts: Seen }).excerpts;
    calls.push(excerpts);
    const hit = excerpts.find((e) => /train/i.test(e[2]));
    if (!hit) throw new Error('no excerpt about the train');
    const value = page.schema.parse({ read: [], messages: [], search: [], moments: [], keep: [], list: false,
      paragraphs: [{ text: `Selon la mémoire : ${hit[2]}`, detail: '', sources: [hit[0]], basis: 'fact', asOf: '' }] });
    page.check?.(value);
    return value;
  };
  const port: KnowledgeAskPort = { call: () => (lane ? answer : null) };

  async function cockpit(o: { ask: boolean }) {
    const server = createWebServer({ sql: db.sql, gate, now: () => new Date(), haltSentinel: sentinel, knowledgeDir: knowledge,
      dataDir: tmp, ...(o.ask ? { knowledgeAsk: port } : {}) });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const p = (server.address() as AddressInfo).port;
    let cookie = '';
    const call = (method: string, path: string, form: Record<string, string> | null): Promise<Res> => {
      const body = form ? new URLSearchParams(form).toString() : null;
      const headers: Record<string, string> = {};
      if (cookie) headers['Cookie'] = `sb_dev=${cookie}`;
      if (method === 'POST') headers['Origin'] = `http://127.0.0.1:${p}`;
      if (body !== null) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      return new Promise((resolve, reject) => {
        const r = request({ host: '127.0.0.1', port: p, path, method, headers }, (res) => {
          let b = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => { b += c; });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
        });
        r.on('error', reject);
        if (body !== null) r.write(body);
        r.end();
      });
    };
    const { code } = await createPairingCode(db.sql, new Date());
    const paired = await call('POST', '/pair', { code, name: 'phone' });
    cookie = /sb_dev=([A-Za-z0-9_-]{43})/.exec(String(paired.headers['set-cookie']))?.[1] ?? '';
    const [d] = await db.sql<{ csrf_token: string }[]>`SELECT csrf_token FROM web_devices ORDER BY created_at DESC LIMIT 1`;
    const csrf = d?.csrf_token ?? '';
    const get = (path: string) => call('GET', path, null);
    const nonce = async (): Promise<string> => /name="nonce" value="([^"]+)"/.exec((await get('/knowledge/ask')).body)?.[1] ?? '';
    return {
      get, nonce,
      post: (path: string, form: Record<string, string>) => call('POST', path, { ...form, _csrf: csrf }),
      /** Asks, then reads the page again until the reading is over (the page refreshes itself while it runs). */
      async ask(question: string): Promise<string> {
        const r = await call('POST', '/knowledge/ask', { question, nonce: await nonce(), _csrf: csrf });
        expect(r.status, r.body).toBe(303);
        expect(r.headers['location']).toBe('/knowledge/ask');
        for (let i = 0; i < 200; i++) {
          const page = await get('/knowledge/ask');
          if (!page.body.includes('http-equiv="refresh"')) return page.body;
          await new Promise((done) => setTimeout(done, 20));
        }
        throw new Error('the reading never ended');
      },
      stop: () => new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
    };
  }

  beforeAll(async () => {
    db = await freshDb();
    mkdirSync(knowledge, { recursive: true });
    git(knowledge, 'init', '-q', '-b', 'master');
    writeFileSync(join(knowledge, 'MEMORY.md'), '# Mémoire\n\n## Voyage\n- Le train part samedi à 9 h.\n');
    git(knowledge, 'add', '-A');
    git(knowledge, 'commit', '-q', '-m', 'seed');
  });
  afterAll(async () => {
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('is linked from the Knowledge section; without serve it says so and shows back what was typed', async () => {
    const c = await cockpit({ ask: false });
    try {
      const home = await c.get('/knowledge');
      expect(home.status).toBe(200);
      expect(home.body).toContain('href="/knowledge/ask"');
      const r = await c.get('/knowledge/ask');
      expect(r.status).toBe(503);
      expect(r.headers['content-security-policy']).toBe(CSP);
      expect(r.body).toContain('<code>sbrain serve</code>, which is stopped');
      expect(r.body).toContain('aria-current="page"'); // the Ask entry of the section's navigation
      // A page left open from when serve ran: the question comes back, escaped, not lost.
      const kept = await c.post('/knowledge/ask', { question: 'Et le <b>retour</b> ?', nonce: 'stale' });
      expect(kept.status).toBe(503);
      expect(kept.body).toContain('Et le &lt;b&gt;retour&lt;/b&gt; ?</textarea>');
    } finally {
      await c.stop();
    }
  });

  it('reads each question at knowledge HEAD, never the working tree, and the conversation goes on across a commit', async () => {
    const c = await cockpit({ ask: true });
    try {
      const first = await c.ask('Quand part le train ?');
      expect(first).toContain('Selon la mémoire : Le train part samedi à 9 h.');
      // An agent half-way through an edit: not committed, not read.
      writeFileSync(join(knowledge, 'MEMORY.md'), '# Mémoire\n\n## Voyage\n- Le train part lundi.\n');
      expect(await c.ask('Et le train, alors ?')).not.toContain('lundi');
      writeFileSync(join(knowledge, 'MEMORY.md'), '# Mémoire\n\n## Voyage\n- Le train part dimanche à 10 h.\n');
      git(knowledge, 'commit', '-q', '-am', 'moved');
      const after = await c.ask('Le train part quand, finalement ?');
      expect(after).toContain('Selon la mémoire : Le train part dimanche à 10 h.');
      // The earlier turns are still on the page: the commit did not end the conversation.
      expect(after).toContain('Quand part le train ?');
      expect(after).toContain('Le train part samedi à 9 h.');
      expect(after).toContain('New conversation');
      // In the section's language; the next question right under the latest answer, the id check after it.
      expect(after).toContain('<h1>Ask my memory</h1>');
      const [latest = -1, field = -1, check = -1] = ['id="latest"', 'id="question"', 'id="expect"'].map((x) => after.indexOf(x));
      expect(latest).toBeGreaterThan(-1);
      expect(field).toBeGreaterThan(latest);
      expect(check).toBeGreaterThan(field);
    } finally {
      await c.stop();
    }
  });

  it('a halt, a pause or no Gemini lane refuses the question before any call; a stale form keeps the text', async () => {
    const c = await cockpit({ ask: true });
    try {
      const before = calls.length;
      mkdirSync(join(tmp, 'halt'), { recursive: true });
      writeFileSync(sentinel, 'halt');
      expect(await c.ask('Quand part le train ?')).toContain('sbrain is halted: the question was not asked');
      rmSync(sentinel);
      await db.sql`UPDATE system_flags SET value = '{"level": "soft"}' WHERE key = 'halt'`;
      expect(await c.ask('Quand part le train ?')).toContain('sbrain is halted');
      await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
      lane = false;
      expect(await c.ask('Quand part le train ?')).toContain('No Gemini lane');
      lane = true;
      expect(calls.length).toBe(before);
      // A form whose nonce is stale (another tab asked meanwhile): refused, the typed question is back in the field.
      const stale = await c.post('/knowledge/ask', { question: 'Une question à garder', nonce: 'not-the-nonce' });
      expect(stale.status).toBe(409);
      expect(stale.body).toContain('Une question à garder</textarea>');
      expect(stale.body).toContain('Your text is kept below.');
    } finally {
      await c.stop();
    }
  });

  it('a failed reading says why in one sentence, names the fix when the Google plan is not signed in, and keeps the question (D-444)', async () => {
    const c = await cockpit({ ask: true });
    try {
      /** The latest turn only: earlier turns stay on the page. */
      const latest = (page: string): string => page.slice(page.indexOf('id="latest"'), page.indexOf('</section>', page.indexOf('id="latest"')));
      // agy's own words in the step error.
      failure = agyFailure('Error: You are not signed in. Please sign in to continue.');
      const page = await c.ask('Une idée de cadeau pour Ada, 100 € au plus ?');
      expect(latest(page)).toContain('The Google plan is not signed in on this server, so Gemini could not read the question: run sudo sbrain agy login on the server, then ask it again.');
      expect(page).not.toContain('The answer failed.');
      expect(page).not.toContain('Please sign in to continue'); // the raw error is never shown
      // The question is back in the field, escaped: asking again needs no retyping.
      expect(page).toContain('Une idée de cadeau pour Ada, 100 € au plus ?</textarea>');
      // An error that does not say it: its own sentence, unless the agy poller's last reading of the lane is "not signed in".
      failure = new StepError('engine', 'agy: exit 1, no result');
      expect(latest(await c.ask('Et pour Grace ?'))).toContain('agy could not run this reading on the server: sudo sbrain agy status says why.');
      await db.sql`
        INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, representative, observed_at)
        VALUES ('gemini-plan', 'default', 'google', 'overall', 'rejected', NULL, NULL, false, now())`;
      expect(latest(await c.ask('Et pour Grace, alors ?'))).toContain('run sudo sbrain agy login on the server');
      // Not a refusal of the lane (a timeout): the reading of the lane is not used.
      failure = new StepError('timeout', 'agy: timed out');
      expect(latest(await c.ask('Encore une ?'))).toContain('Gemini stopped answering and the reading was given up after a long silence');
      await db.sql`DELETE FROM plan_windows WHERE lane = 'gemini-plan'`;
      failure = agyFailure('RESOURCE_EXHAUSTED: quota exceeded');
      expect(latest(await c.ask('Et une autre ?'))).toContain('The Google plan refused this reading (its quota is used up, or Google is overloaded)');
      failure = new Error('something odd');
      const odd = await c.ask('La dernière ?');
      expect(latest(odd)).toContain('for a reason the page does not know');
      expect(odd).not.toContain('something odd');
      // Once it works again the field is empty and the answer shows.
      failure = null;
      const ok = await c.ask('Quand part le train ?');
      expect(latest(ok)).toContain('Selon la mémoire');
      expect(ok).toContain('placeholder="What changed since last year?"></textarea>');
    } finally {
      failure = null;
      await c.stop();
    }
  });

  it('a forget drops the conversations at the next visit: an answer may quote what was forgotten', async () => {
    const c = await cockpit({ ask: true });
    try {
      expect(await c.ask('Quand part le train ?')).toContain('Quand part le train ?');
      await audit(db.sql, { actor: 'owner:cli', event: 'memory.forget', ref: null, payload: { kind: 'event' } });
      const page = await c.get('/knowledge/ask');
      expect(page.status).toBe(200);
      expect(page.body).not.toContain('Quand part le train ?');
      expect(page.body).not.toContain('New conversation');
    } finally {
      await c.stop();
    }
  });
});
