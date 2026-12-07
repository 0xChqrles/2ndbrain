// `github.issue.create` with an idempotency marker and reconcile (ACTIONS.md §9.6; issue #19; D-124).
//
// The executor never retries. An HTTP or network failure that proves nothing was created throws NotSentError
// (→ failed); anything else that may have created the issue throws a plain error (→ unknown). Reconcile then
// lists the repo's recent issues and looks for the marker `<!-- sbrain:idem:<hex> -->` that every created body ends
// with: found → succeeded, provably absent → failed, otherwise still unknown.
//
// The HTTP calls sit behind `GitHubClient`. `fetchGitHubClient` is plain `fetch` against the REST API, so the gate
// gains no dependency. Tests use a fake client or a local mock server; nothing here is ever pointed at GitHub
// without a token the owner configured.

import { z } from 'zod';
import { extractMentions, extractUrls, NotSentError, type ActionSpec } from './registry.js';

// ─────────────────────────────── client ───────────────────────────────

export interface RepoRef {
  owner: string;
  name: string;
}

export interface CreatedIssue {
  number: number;
  htmlUrl: string;
}

export interface ListedIssue {
  number: number;
  htmlUrl: string;
  body: string | null;
  isPullRequest: boolean;
}

export interface GitHubClient {
  /** Throws NotSentError when GitHub provably created nothing; any other error means "maybe created". */
  createIssue(repo: RepoRef, input: { title: string; body: string; labels: readonly string[] }): Promise<CreatedIssue>;
  /** One page of the repo's issues updated since `since`, newest first (issues and pull requests). */
  listIssuesSince(repo: RepoRef, since: Date, page: number, perPage: number): Promise<ListedIssue[]>;
}

export interface FetchGitHubClientOptions {
  token: string;
  baseUrl?: string; // https://api.github.com, or a GitHub Enterprise / mock server URL
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Network errors raised before any byte of the request could reach GitHub. */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

export function fetchGitHubClient(opts: FetchGitHubClientOptions): GitHubClient {
  const base = (opts.baseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const headers = {
    authorization: `Bearer ${opts.token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'sbrain-gate',
  };
  const path = (r: RepoRef): string => `${base}/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}/issues`;

  return {
    async createIssue(repo, input) {
      let res: Response;
      try {
        res = await doFetch(path(repo), {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ title: input.title, body: input.body, labels: [...input.labels] }),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error',
        });
      } catch (err) {
        if (NOT_CONNECTED.has(errorCode(err))) throw new NotSentError(`github: ${errorCode(err)}`);
        throw new Error('github: request failed after it may have been sent', { cause: err });
      }
      // 4xx: GitHub rejected the request (auth, validation, rate limit, missing repo) and created nothing.
      // 5xx and anything unexpected: the issue may exist (a 502 after the write is a known GitHub failure mode).
      if (res.status >= 400 && res.status < 500) {
        await res.body?.cancel();
        throw new NotSentError(`github: HTTP ${res.status}`);
      }
      if (res.status !== 201) {
        await res.body?.cancel();
        throw new Error(`github: HTTP ${res.status}`);
      }
      const json = CreatedIssueJson.safeParse(await res.json().catch(() => null));
      if (!json.success) throw new Error('github: unreadable create response'); // created, but we can't tell what
      return { number: json.data.number, htmlUrl: json.data.html_url };
    },

    async listIssuesSince(repo, since, page, perPage) {
      const url = new URL(path(repo));
      url.search = new URLSearchParams({
        state: 'all', sort: 'created', direction: 'desc', since: since.toISOString(),
        per_page: String(perPage), page: String(page),
      }).toString();
      const res = await doFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
      if (res.status !== 200) {
        await res.body?.cancel();
        throw new Error(`github: list HTTP ${res.status}`);
      }
      const json = z.array(ListedIssueJson).parse(await res.json());
      return json.map((i) => ({ number: i.number, htmlUrl: i.html_url, body: i.body ?? null, isPullRequest: i.pull_request !== undefined }));
    },
  };
}

const CreatedIssueJson = z.object({ number: z.number().int().positive(), html_url: z.string() });
const ListedIssueJson = z.object({
  number: z.number().int().positive(),
  html_url: z.string(),
  body: z.string().nullable().optional(),
  pull_request: z.unknown().optional(),
});

function errorCode(err: unknown): string {
  for (let e: unknown = err, depth = 0; e !== null && typeof e === 'object' && depth < 4; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    e = (e as { cause?: unknown }).cause;
  }
  return '';
}

// ─────────────────────────────── action ───────────────────────────────

/** What bodyWithMarker appends: a blank line and `<!-- sbrain:idem:<64 hex> -->`. */
const MARKER_CHARS = '\n\n<!-- sbrain:idem: -->'.length + 64;
const Owner = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const Name = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

export const GithubIssueCreateParams = z.strictObject({
  repo: z.string().refine((r) => {
    const [o, n, ...rest] = r.split('/');
    return rest.length === 0 && o !== undefined && n !== undefined && Owner.test(o) && Name.test(n);
  }, 'owner/name'),
  title: z.string().min(1).max(256).regex(/^[^\r\n]*$/),
  /** GitHub's own body limit (65 536) less the idempotency marker bodyWithMarker appends (D-319). */
  body: z.string().max(65_536 - MARKER_CHARS),
  labels: z.array(z.string().min(1).max(50).regex(/^[^\r\n,]*$/)).default([]),
});
export type GithubIssueCreateParams = z.infer<typeof GithubIssueCreateParams>;

/**
 * The executor (D-124, D-318): every real domain reaches any repo the token can; nothing to configure per domain.
 * `domains.synthetic.repos` binds only the synthetic domain, as test hygiene: synthetic content only ever goes to a
 * test repo named in config, never to whatever repo a draft names; without it the synthetic domain has no executor.
 */
export interface GitHubExecutorConfig {
  client: GitHubClient;
  domains?: Readonly<Partial<Record<string, { repos?: readonly string[] | 'any' }>>>;
  /** How far reconcile pages through recent issues before giving up with `unknown`. */
  reconcilePages?: number;
}

export function idemMarker(idemKey: Buffer): string {
  return `<!-- sbrain:idem:${idemKey.toString('hex')} -->`;
}

/** The body actually sent: the approved body, a blank line, then the marker (not shown on the card). */
export function bodyWithMarker(body: string, idemKey: Buffer): string {
  return body.length === 0 ? idemMarker(idemKey) : `${body}\n\n${idemMarker(idemKey)}`;
}

export function repoRef(repo: string): RepoRef {
  const [owner = '', name = ''] = repo.split('/');
  return { owner, name };
}

function unavailableReason(cfg: GitHubExecutorConfig | null, domain: string, repo: string): string | null {
  // Every real domain (D-318): without a token the send fails cleanly at execution (`github_not_configured`).
  if (domain !== 'synthetic') return null;
  const d = cfg?.domains?.[domain];
  if (!cfg || !d) return 'no_executor_for_domain';
  if (d.repos === undefined || d.repos === 'any') return 'synthetic_needs_repo_allowlist';
  const want = repo.toLowerCase();
  return d.repos.some((r) => r.toLowerCase() === want) ? null : 'repo_not_allowed_for_domain';
}

export function githubIssueCreate(cfg: GitHubExecutorConfig | null): ActionSpec<GithubIssueCreateParams> {
  return {
    type: 'github.issue.create',
    version: 1,
    schema: GithubIssueCreateParams,
    derive(p) {
      const recipient = `github:${p.repo.toLowerCase()}`; // GitHub names are case-insensitive
      const text = `${p.title}\n${p.body}`;
      return {
        recipients: [recipient],
        urls: extractUrls(text),
        mentions: extractMentions(text),
      };
    },
    render(p) {
      const labels = p.labels.length === 0 ? '' : ` with labels ${p.labels.join(', ')}`;
      const body = p.body.length === 0 ? ['   (empty body)'] : [quote(p.body)];
      return [`Create GitHub issue in ${p.repo}${labels}:`, `   Title: ${p.title}`, ...body];
    },
    unavailable(p, _d, ctx) {
      return unavailableReason(cfg, ctx.domain, p.repo);
    },
    async execute(p, { idemKey, domain }) {
      const deny = unavailableReason(cfg, domain, p.repo);
      if (deny !== null) throw new NotSentError(deny);
      if (!cfg) throw new NotSentError('github_not_configured');
      const repo = repoRef(p.repo);
      const issue = await cfg.client.createIssue(repo, { title: p.title, body: bodyWithMarker(p.body, idemKey), labels: p.labels });
      return { externalRef: `github:${repo.owner}/${repo.name}#${issue.number}`, result: { number: issue.number, url: issue.htmlUrl } };
    },
    async reconcile(p, { idemKey, domain, startedAt }) {
      if (!cfg || unavailableReason(cfg, domain, p.repo) !== null) return { status: 'unknown' };
      const repo = repoRef(p.repo);
      const marker = idemMarker(idemKey);
      // `since` filters on updated_at, and creating an issue updates it, so the issue (if any) is in this window.
      const since = new Date((startedAt?.getTime() ?? Date.now() - 24 * 3_600_000) - 10 * 60_000);
      const perPage = 100;
      for (let page = 1; page <= (cfg.reconcilePages ?? 5); page++) {
        const issues = await cfg.client.listIssuesSince(repo, since, page, perPage);
        const hit = issues.find((i) => !i.isPullRequest && i.body?.includes(marker));
        if (hit) return { status: 'sent', externalRef: `github:${repo.owner}/${repo.name}#${hit.number}` };
        if (issues.length < perPage) return { status: 'not_sent' }; // the whole window was listed
      }
      return { status: 'unknown' };
    },
  };
}

function quote(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map((l) => `> ${l}`)
    .join('\n');
}
