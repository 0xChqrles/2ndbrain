// Google sign-in for the Gmail and Calendar connectors and executors (ROADMAP §16 step 5; D-364).
//
// The client: the owner's own Google Cloud OAuth client of type "Desktop app" (an installed app: loopback redirect,
// PKCE), downloaded from the Cloud console as JSON and stored as the credential `google-oauth-client` (one file in
// /etc/sbrain/creds, like every other secret, D-226), or `google-oauth-client-<label>` for one account (the work
// account's client lives in the Workspace's own Cloud project, an Internal app). Never a vendor's consumer token in a
// third-party harness (D-243): this is the owner's own client, used only by sbrain's own code.
//
// The sign-in: `sbrain google login <label>` (cli/google.ts) writes `<SBRAIN_GOOGLE_TOKEN_DIR>/<label>.json` (mode 0600
// in a 0700 directory, like the Telegram session file): the refresh token, the account's address, the client id it
// belongs to and the scopes granted. Not backed up (secrets never are): sign in again after a restore.
//
// Access tokens are minted from the refresh token when needed and kept in memory until a minute before they expire.
// A refresh Google answers `invalid_grant` means the sign-in is dead (revoked, a password change, or the 7-day expiry
// of a client whose consent screen is still in Testing, R14): GoogleAuthExpiredError, which the connectors turn into
// the `_auth` cursor alert 2 reads (ops/alerts.ts), and the executors into a clean not-sent.

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';

/** Gmail read, send, labels (gmail.modify covers sending too; gmail.send is asked for clarity) and Calendar read+write. */
export const GMAIL_READONLY = 'https://www.googleapis.com/auth/gmail.readonly';
export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/calendar',
] as const;

/** The scopes the connectors and executors cannot do without (a scope unticked on the consent screen is not granted). */
export const REQUIRED_SCOPES = ['https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/calendar'] as const;

export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export const GoogleLabel = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

/** The client JSON the Cloud console downloads ("Desktop app": `installed`; a "Web application" client: `web`). */
const ClientJson = z.union([
  z.looseObject({ installed: z.looseObject({ client_id: z.string().min(1), client_secret: z.string().min(1) }) }),
  z.looseObject({ web: z.looseObject({ client_id: z.string().min(1), client_secret: z.string().min(1) }) }),
  z.looseObject({ client_id: z.string().min(1), client_secret: z.string().min(1) }),
]);

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

/** Parses the credential's text: the console's JSON (either shape), or a bare {client_id, client_secret}. */
export function parseClient(text: string): GoogleClient {
  const j = ClientJson.parse(JSON.parse(text));
  const c = ('installed' in j ? j.installed : 'web' in j ? j.web : j) as { client_id: unknown; client_secret: unknown };
  return { clientId: String(c.client_id), clientSecret: String(c.client_secret) };
}

/** The credential name of a label's client, then the shared one. */
export function clientCredentialNames(label: string): string[] {
  return [`google-oauth-client-${label}`, 'google-oauth-client'];
}

export const GoogleTokenFile = z.strictObject({
  v: z.literal(1),
  label: GoogleLabel,
  /** The account's address (Gmail users.getProfile at login). */
  email: z.string().min(3).max(320),
  client_id: z.string().min(1),
  refresh_token: z.string().min(1),
  scopes: z.array(z.string()),
  created_at: z.string(),
});
export type GoogleTokenFile = z.infer<typeof GoogleTokenFile>;

export function tokenPath(dir: string, label: string): string {
  return join(dir, `${GoogleLabel.parse(label)}.json`);
}

export async function readTokenFile(dir: string, label: string): Promise<GoogleTokenFile> {
  return GoogleTokenFile.parse(JSON.parse(await readFile(tokenPath(dir, label), 'utf8')));
}

export async function writeTokenFile(dir: string, data: GoogleTokenFile): Promise<string> {
  const path = tokenPath(dir, data.label);
  const body = `${JSON.stringify(GoogleTokenFile.parse(data))}\n`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.tmp-${randomBytes(8).toString('hex')}`);
  try {
    await writeFile(tmp, body, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return path;
}

/** Every label with a sign-in file, sorted. */
export async function listLabels(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((n) => /^[a-z][a-z0-9-]{0,31}\.json$/.test(n)).map((n) => n.slice(0, -5)).sort();
}

// ─────────────────────────────── the authorization request ───────────────────────────────

export interface AuthRequest {
  url: string;
  state: string;
  verifier: string;
  redirectUri: string;
}

/** The consent URL for an installed app (PKCE S256, offline access, the consent screen every time so a refresh token comes back). */
export function authRequest(client: GoogleClient, redirectUri: string, opts: { mailOnly?: boolean; loginHint?: string; random?: (n: number) => Buffer } = {})
  : AuthRequest {
  const rand = opts.random ?? randomBytes;
  const verifier = rand(48).toString('base64url');
  const state = rand(16).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ client_id: client.clientId, redirect_uri: redirectUri, response_type: 'code',
    scope: opts.mailOnly ? GMAIL_READONLY : GOOGLE_SCOPES.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: opts.mailOnly ? 'false' : 'true',
    code_challenge: challenge, code_challenge_method: 'S256', state });
  if (opts.loginHint) q.set('login_hint', opts.loginHint);
  return { url: `${AUTH_URL}?${q.toString()}`, state, verifier, redirectUri };
}

/**
 * What the owner pasted (or the loopback listener received): the whole redirect address (`http://127.0.0.1:…/?code=…&
 * state=…`), its query alone, or the bare code. Returns the code, the state when there is one, or the error Google sent.
 */
export function parseRedirect(input: string): { code: string; state: string | null } | { error: string } {
  const t = input.trim();
  if (t === '') return { error: 'empty' };
  const query = t.includes('?') ? t.slice(t.indexOf('?') + 1) : t.includes('code=') || t.includes('error=') ? t : null;
  if (query === null) return /^[\w./-]{10,}$/.test(t) ? { code: t, state: null } : { error: 'not_a_code' };
  const p = new URLSearchParams(query.split('#')[0]);
  const err = p.get('error');
  if (err) return { error: err };
  const code = p.get('code');
  return code ? { code, state: p.get('state') } : { error: 'no_code' };
}

// ─────────────────────────────── tokens ───────────────────────────────

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal })
  => Promise<{ status: number; text(): Promise<string> }>;

/** The sign-in is dead: log in again (`sbrain google login <label>`). */
export class GoogleAuthExpiredError extends Error {
  override name = 'GoogleAuthExpiredError';
}

const TokenAnswer = z.looseObject({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
});

async function tokenCall(fetcher: FetchLike, body: Record<string, string>, timeoutMs: number): Promise<z.infer<typeof TokenAnswer>> {
  const res = await fetcher(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(), signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (res.status !== 200) {
    let error = `http_${res.status}`;
    try {
      const j = JSON.parse(text) as { error?: unknown };
      if (typeof j.error === 'string') error = j.error;
    } catch { /* not JSON */ }
    if (error === 'invalid_grant') throw new GoogleAuthExpiredError('invalid_grant');
    throw new Error(`google token endpoint: ${error}`);
  }
  return TokenAnswer.parse(JSON.parse(text));
}

/** Exchanges the authorization code (login). */
export async function exchangeCode(fetcher: FetchLike, client: GoogleClient, req: Pick<AuthRequest, 'verifier' | 'redirectUri'>,
  code: string): Promise<{ accessToken: string; refreshToken: string; scopes: string[] }> {
  const t = await tokenCall(fetcher, { grant_type: 'authorization_code', code, client_id: client.clientId,
    client_secret: client.clientSecret, redirect_uri: req.redirectUri, code_verifier: req.verifier }, 30_000);
  if (!t.refresh_token) throw new Error('Google returned no refresh token: remove sbrain from the account\'s third-party access and log in again');
  return { accessToken: t.access_token, refreshToken: t.refresh_token, scopes: (t.scope ?? '').split(' ').filter((s) => s !== '') };
}

/** Mints access tokens for one sign-in, cached until a minute before they expire. */
export class GoogleAuth {
  #token: { value: string; until: number } | null = null;
  #pending: Promise<string> | null = null;
  readonly label: string;
  readonly email: string;
  readonly #client: GoogleClient;
  readonly #refreshToken: string;
  readonly #fetcher: FetchLike;
  readonly #now: () => number;

  constructor(label: string, email: string, client: GoogleClient, refreshToken: string,
    fetcher: FetchLike = fetch as unknown as FetchLike, now: () => number = Date.now) {
    this.label = label;
    this.email = email;
    this.#client = client;
    this.#refreshToken = refreshToken;
    this.#fetcher = fetcher;
    this.#now = now;
  }

  async accessToken(): Promise<string> {
    if (this.#token && this.#token.until > this.#now()) return this.#token.value;
    this.#pending ??= tokenCall(this.#fetcher, { grant_type: 'refresh_token', refresh_token: this.#refreshToken,
      client_id: this.#client.clientId, client_secret: this.#client.clientSecret }, 20_000).then((t) => {
      this.#token = { value: t.access_token, until: this.#now() + (t.expires_in - 60) * 1000 };
      return t.access_token;
    }).finally(() => {
      this.#pending = null;
    });
    return this.#pending;
  }

  /** Forgets the cached token (a 401 from an API: it was revoked early). */
  invalidate(): void {
    this.#token = null;
  }
}

/**
 * The sign-in of `label`: its token file and the client it was made with (the label's own credential, else the shared
 * one). `readCred` reads a credential by name or throws.
 */
export async function loadGoogleAuth(dir: string, label: string, readCred: (name: string) => Promise<string>,
  fetcher?: FetchLike): Promise<GoogleAuth> {
  const file = await readTokenFile(dir, label).catch(() => {
    throw new GoogleAuthExpiredError(`no sign-in for ${label}: sbrain google login ${label}`);
  });
  const client = await loadClient(label, readCred);
  if (client.clientId !== file.client_id) throw new GoogleAuthExpiredError(`the OAuth client changed since ${label} signed in: log in again`);
  return new GoogleAuth(label, file.email, client, file.refresh_token, fetcher);
}

export async function loadClient(label: string, readCred: (name: string) => Promise<string>): Promise<GoogleClient> {
  for (const name of clientCredentialNames(label)) {
    const text = await readCred(name).catch(() => null);
    if (text !== null) return parseClient(text);
  }
  throw new Error('no Google OAuth client: store the console\'s JSON as the credential google-oauth-client');
}
