// `github.issue.create` (issue #19; ACTIONS.md §9.6; D-124): the action spec, the fetch client against a local
// mock server, reconcile, and the at-most-once path through the gateway. GitHub itself is never called.

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { gateRegistry } from '../src/gate/actions.js';
import { approve, getCard, openSession, propose, reconcileStuck, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import {
  bodyWithMarker,
  fetchGitHubClient,
  githubIssueCreate,
  GithubIssueCreateParams,
  idemMarker,
  type GitHubClient,
  type GitHubExecutorConfig,
  type ListedIssue,
  type RepoRef,
} from '../src/gate/github.js';
import { NotSentError } from '../src/gate/registry.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const REPO = 'example-org/sandbox';
const IDEM = Buffer.alloc(32, 0xab);

/** In-memory GitHub: issues per repo, newest first, with switches for each failure mode. */
class FakeGitHub implements GitHubClient {
  issues = new Map<string, ListedIssue[]>();
  creates = 0;
  mode: 'ok' | 'created_then_error' | 'error_before_create' | 'rejected' = 'ok';
  listFails = false;

  async createIssue(repo: RepoRef, input: { title: string; body: string; labels: readonly string[] }) {
    this.creates++;
    if (this.mode === 'rejected') throw new NotSentError('HTTP 422');
    if (this.mode === 'error_before_create') throw new Error('socket hang up');
    const key = `${repo.owner}/${repo.name}`;
    const list = this.issues.get(key) ?? [];
    const number = list.length + 1;
    list.unshift({ number, htmlUrl: `https://github.example/${key}/issues/${number}`, body: input.body, isPullRequest: false });
    this.issues.set(key, list);
    if (this.mode === 'created_then_error') throw new Error('HTTP 502');
    return { number, htmlUrl: `https://github.example/${key}/issues/${number}` };
  }

  async listIssuesSince(repo: RepoRef, _since: Date, page: number, perPage: number) {
    if (this.listFails) throw new Error('HTTP 503');
    const list = this.issues.get(`${repo.owner}/${repo.name}`) ?? [];
    return list.slice((page - 1) * perPage, page * perPage);
  }
}

const params = (over: Partial<Record<string, unknown>> = {}) => GithubIssueCreateParams.parse({
  repo: REPO, title: 'Scheduler strategy X', body: 'Feasible, about 1d.\nSee ADR-002.', ...over,
});
const derive = { domain: 'personal' };

describe('github.issue.create spec', () => {
  const fake = new FakeGitHub();
  const spec = githubIssueCreate({ client: fake, domains: { personal: { repos: 'any' }, synthetic: { repos: ['Example-Org/Sandbox'] } } });

  it('validates params; labels default to none', () => {
    expect(params().labels).toEqual([]);
    for (const repo of ['nope', 'a/b/c', '-bad/x', 'ok/..', 'ok/', '/x', 'o/'.padEnd(120, 'x')]) {
      expect(GithubIssueCreateParams.safeParse({ repo, title: 't', body: '' }).success, repo).toBe(false);
    }
    expect(GithubIssueCreateParams.safeParse({ repo: REPO, title: 'two\nlines', body: '' }).success).toBe(false);
    expect(GithubIssueCreateParams.safeParse({ repo: REPO, title: 't', body: '', extra: 1 }).success).toBe(false);
  });

  it('derives the recipient from the repo (case-insensitive) and renders the full text', () => {
    const d = spec.derive(params({ repo: 'Example-Org/Sandbox', body: 'see https://example.org/x @sam' }), derive);
    expect(d).toEqual({ recipients: ['github:example-org/sandbox'], urls: ['https://example.org/x'], mentions: ['@sam'] });
    expect(spec.render(params({ labels: ['bug'] }), d, { timeZone: 'UTC' })).toEqual([
      'Create GitHub issue in example-org/sandbox with labels bug:',
      '   Title: Scheduler strategy X',
      '> Feasible, about 1d.\n> See ADR-002.',
    ]);
  });

  it('is unavailable wherever no executor is configured; a real domain reaches any repo, synthetic only listed ones', () => {
    const p = params();
    const d = spec.derive(p, derive);
    const deny = (s: typeof spec, domain: string, pp = p) => s.unavailable?.(pp, d, { domain }) ?? null;
    expect(deny(githubIssueCreate(null), 'personal')).toBe('no_executor_for_domain');
    expect(deny(githubIssueCreate(null), 'synthetic')).toBe('no_executor_for_domain');
    expect(deny(spec, 'work')).toBe('no_executor_for_domain');
    expect(deny(spec, 'personal')).toBeNull();
    expect(deny(spec, 'synthetic')).toBeNull();
    expect(deny(spec, 'synthetic', params({ repo: 'example-org/real' }))).toBe('repo_not_allowed_for_domain');
    const anySynth = githubIssueCreate({ client: fake, domains: { synthetic: { repos: 'any' } } });
    expect(deny(anySynth, 'synthetic')).toBe('synthetic_needs_repo_allowlist');
    // No per-domain repo allowlist for a real domain any more (D-256): a list there is ignored.
    const listed = githubIssueCreate({ client: fake, domains: { work: { repos: ['example-org/only'] }, personal: {} } });
    expect(deny(listed, 'work', params({ repo: 'example-org/other' }))).toBeNull();
    expect(deny(listed, 'personal')).toBeNull();
  });

  it('marks the body with the idempotency key', () => {
    expect(idemMarker(IDEM)).toBe(`<!-- sbrain:idem:${'ab'.repeat(32)} -->`);
    expect(bodyWithMarker('hi', IDEM)).toBe(`hi\n\n${idemMarker(IDEM)}`);
    expect(bodyWithMarker('', IDEM)).toBe(idemMarker(IDEM));
  });

  it('reconcile: found → sent, the whole window listed without it → not_sent, too many pages → unknown', async () => {
    const f = new FakeGitHub();
    const cfg: GitHubExecutorConfig = { client: f, domains: { personal: { repos: 'any' } }, reconcilePages: 2 };
    const s = githubIssueCreate(cfg);
    const ctx = { sql: undefined as never, idemKey: IDEM, domain: 'personal', startedAt: new Date(), now: new Date() };
    expect(await s.reconcile?.(params(), ctx)).toEqual({ status: 'not_sent' });
    const filler = (n: number): ListedIssue => ({ number: n, htmlUrl: '', body: `other ${n}`, isPullRequest: false });
    f.issues.set(REPO, [
      { number: 999, htmlUrl: '', body: bodyWithMarker('a PR', IDEM), isPullRequest: true }, // PRs never match
      ...Array.from({ length: 150 }, (_, i) => filler(i)),
      { number: 7, htmlUrl: '', body: bodyWithMarker('mine', IDEM), isPullRequest: false },
    ]);
    expect(await s.reconcile?.(params(), ctx)).toEqual({ status: 'sent', externalRef: 'github:example-org/sandbox#7' });
    f.issues.set(REPO, Array.from({ length: 250 }, (_, i) => filler(i)));
    expect(await s.reconcile?.(params(), ctx)).toEqual({ status: 'unknown' });
    expect(await s.reconcile?.(params(), { ...ctx, domain: 'work' })).toEqual({ status: 'unknown' });
  });
});

describe('fetchGitHubClient (local mock server)', () => {
  let server: Server;
  let base: string;
  const seen: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[] = [];
  let reply: { status: number; body: unknown } | 'hang' = { status: 201, body: { number: 12, html_url: 'https://github.example/i/12' } };

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); });
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
        if (reply === 'hang') return; // never answers: the client times out
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  beforeEach(() => {
    seen.length = 0;
  });

  const client = (timeoutMs = 2000) => fetchGitHubClient({ token: 'test-token-not-real', baseUrl: base, timeoutMs });
  const repo = { owner: 'example-org', name: 'sandbox' };
  const input = { title: 't', body: bodyWithMarker('b', IDEM), labels: ['x'] };

  it('creates an issue with the REST shape', async () => {
    reply = { status: 201, body: { number: 12, html_url: 'https://github.example/i/12' } };
    expect(await client().createIssue(repo, input)).toEqual({ number: 12, htmlUrl: 'https://github.example/i/12' });
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/repos/example-org/sandbox/issues' });
    expect(seen[0]?.headers['authorization']).toBe('Bearer test-token-not-real');
    expect(seen[0]?.headers['x-github-api-version']).toBe('2022-11-28');
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({ title: 't', body: input.body, labels: ['x'] });
  });

  it('4xx → NotSentError; 5xx, timeouts and unreadable 201s → ambiguous', async () => {
    reply = { status: 422, body: { message: 'Validation Failed' } };
    await expect(client().createIssue(repo, input)).rejects.toBeInstanceOf(NotSentError);
    reply = { status: 502, body: {} };
    await expect(client().createIssue(repo, input)).rejects.toSatisfy((e) => !(e instanceof NotSentError));
    reply = { status: 201, body: { nope: true } };
    await expect(client().createIssue(repo, input)).rejects.toSatisfy((e) => !(e instanceof NotSentError));
    reply = 'hang';
    await expect(client(150).createIssue(repo, input)).rejects.toSatisfy((e) => !(e instanceof NotSentError));
  });

  it('a refused connection is NotSentError (nothing reached GitHub)', async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const c = fetchGitHubClient({ token: 'x', baseUrl: `http://127.0.0.1:${port}` });
    await expect(c.createIssue(repo, input)).rejects.toBeInstanceOf(NotSentError);
  });

  it('lists issues with the window and marks pull requests', async () => {
    reply = { status: 200, body: [{ number: 3, html_url: 'u3', body: 'x' }, { number: 2, html_url: 'u2', body: null, pull_request: {} }] };
    const since = new Date('2026-12-01T08:50:00Z');
    expect(await client().listIssuesSince(repo, since, 2, 100)).toEqual([
      { number: 3, htmlUrl: 'u3', body: 'x', isPullRequest: false },
      { number: 2, htmlUrl: 'u2', body: null, isPullRequest: true },
    ]);
    const url = new URL(seen[0]?.url ?? '', base);
    expect(url.pathname).toBe('/repos/example-org/sandbox/issues');
    expect(Object.fromEntries(url.searchParams)).toEqual({ state: 'all', sort: 'created', direction: 'desc',
      since: '2026-12-01T08:50:00.000Z', per_page: '100', page: '2' });
    reply = { status: 500, body: {} };
    await expect(client().listIssuesSince(repo, since, 1, 100)).rejects.toThrow(/HTTP 500/);
  });
});

describe.skipIf(!TEST_DB_URL)('github.issue.create through the gateway (live database)', () => {
  let db: FreshDb;
  const fake = new FakeGitHub();
  let now = new Date('2026-12-01T09:00:00Z');
  const deps: GateDeps = {
    registry: gateRegistry({ github: { client: fake, domains: { personal: { repos: 'any' } } } }),
    timeZone: 'UTC',
    now: () => now,
  };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => {
    const [r] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(r?.broken).toBeNull();
    await db.drop();
  });
  beforeEach(() => {
    fake.mode = 'ok';
    fake.listFails = false;
    fake.creates = 0;
    now = new Date('2026-12-01T09:00:00Z');
  });

  async function approvedIssue(domain = 'personal', title = 'Scheduler strategy X') {
    const s = await openSession(db.sql, deps, { agentId: 'cos', domain, originChannel: 'event', ttlSeconds: 600, budgetTokens: 1 });
    const p = await propose(db.sql, deps, { ask: true, sessionId: s.id, caseId: null, what: 'Track the follow-up', why: 'Owner asked', recommend: 'Open an issue',
      actions: [{ type: 'github.issue.create', params: { repo: REPO, title, body: 'Body text.' } }] });
    if (!p.ok) return p;
    const card = await getCard(db.sql, deps, p.proposalId);
    const a = await approve(db.sql, deps, { proposalId: p.proposalId, renderedHash: card?.renderedHash.slice(0, 8) ?? '', channel: 'telegram' });
    if (!a.ok) throw new Error(a.reason);
    return p;
  }
  const execRow = async (proposalId: string) => (await db.sql<{ status: string; external_ref: string | null; idem_key: Buffer; error: string | null }[]>`
    SELECT e.status, e.external_ref, e.idem_key, e.error FROM executions e JOIN actions a ON a.id = e.action_id
    WHERE a.proposal_id = ${proposalId}`)[0];

  it('creates the issue once, with the idempotency marker of its execution', async () => {
    const p = await approvedIssue();
    if (!p.ok) throw new Error('propose failed');
    expect(p.cardText).toContain('1. Create GitHub issue in example-org/sandbox:\n   Title: Scheduler strategy X\n> Body text.');
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'succeeded', externalRef: expect.stringMatching(/^github:example-org\/sandbox#\d+$/) }]);
    const e = await execRow(p.proposalId);
    expect(fake.issues.get(REPO)?.[0]?.body).toBe(bodyWithMarker('Body text.', e?.idem_key ?? Buffer.alloc(0)));
    expect(fake.creates).toBe(1);
  });

  it('is denied in the synthetic domain when no executor covers it', async () => {
    expect(await approvedIssue('synthetic')).toMatchObject({ ok: false, denied: [{ seq: 0, reason: 'no_executor_for_domain' }] });
  });

  it('ambiguous failure after the issue was created → unknown → reconcile → succeeded, never re-sent', async () => {
    fake.mode = 'created_then_error';
    const p = await approvedIssue('personal', 'created then 502');
    if (!p.ok) throw new Error('propose failed');
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['unknown']);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    fake.listFails = true; // GitHub still down: stays unknown, nothing rewritten
    expect(await reconcileStuck(db.sql, deps)).toEqual([]);
    expect((await execRow(p.proposalId))?.status).toBe('unknown');
    fake.listFails = false;
    const [r] = await reconcileStuck(db.sql, deps);
    expect(r).toMatchObject({ status: 'succeeded', externalRef: expect.stringMatching(/^github:example-org\/sandbox#\d+$/) });
    expect(await execRow(p.proposalId)).toMatchObject({ status: 'succeeded', external_ref: r?.status === 'succeeded' ? r.externalRef : '' });
    expect(fake.creates).toBe(1);
    expect(await reconcileStuck(db.sql, deps)).toEqual([]);
  });

  it('ambiguous failure with nothing created → unknown → reconcile → failed', async () => {
    fake.mode = 'error_before_create';
    const p = await approvedIssue('personal', 'never created');
    if (!p.ok) throw new Error('propose failed');
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['unknown']);
    expect(await reconcileStuck(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'failed', reason: 'reconcile:not_sent' }]);
    expect(await execRow(p.proposalId)).toMatchObject({ status: 'failed', error: 'reconcile:not_sent' });
    expect(fake.creates).toBe(1);
  });

  it('a provable rejection fails at once, and an unknown past the reconcile window is left alone', async () => {
    fake.mode = 'rejected';
    const p = await approvedIssue('personal', 'rejected');
    if (!p.ok) throw new Error('propose failed');
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: expect.any(String), status: 'failed', reason: 'not_sent' }]);

    fake.mode = 'error_before_create';
    const q = await approvedIssue('personal', 'old unknown');
    if (!q.ok) throw new Error('propose failed');
    await runOutbox(db.sql, deps);
    await db.sql`UPDATE executions SET finished_at = now() - interval '2 days' WHERE status = 'unknown'`;
    expect(await reconcileStuck(db.sql, deps)).toEqual([]);
    expect((await execRow(q.proposalId))?.status).toBe('unknown');
  });
});
