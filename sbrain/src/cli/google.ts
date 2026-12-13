// `sbrain google login <label> | status` (D-364): sign a Google account in for the Gmail and Calendar connectors and
// executors, on the VPS, from the owner's laptop.
//
//   login   reads the OAuth client (credential `google-oauth-client-<label>`, else `google-oauth-client`: the JSON of a
//           "Desktop app" client from the owner's Google Cloud console), listens on 127.0.0.1:<port> (default 8793) and
//           prints Google's consent URL (PKCE, offline access, the consent screen every time). The owner opens it in a
//           browser signed in to the account and allows it; Google then sends the browser to
//           http://127.0.0.1:<port>/?code=…: with an SSH tunnel (`ssh -L 8793:127.0.0.1:8793 <vps>`) that lands here
//           by itself; without one the page fails to load on the laptop, and the owner pastes its whole address (or the
//           code) at the prompt. The code is exchanged for a refresh token, the scopes checked (an unticked box is a
//           missing scope), the account's address read (Gmail's profile), and `<SBRAIN_GOOGLE_TOKEN_DIR>/<label>.json`
//           written (mode 0600). Running it again for a label replaces the sign-in: a running serve uses the new one at
//           its next call (the connectors restart within 15 min, at once with `systemctl restart sbrain`).
//   status  each sign-in: its address, its scopes, and whether Google still accepts it (a token is minted).

import { createServer, type Server } from 'node:http';
import { GMAIL_BASE } from '../conn/google/api.js';
import { GMAIL_READONLY, authRequest, exchangeCode, GoogleLabel, listLabels, loadClient, loadGoogleAuth, parseRedirect, readTokenFile, REQUIRED_SCOPES,
  writeTokenFile, type FetchLike } from '../conn/google/oauth.js';

export const GOOGLE_USAGE = `usage: sbrain google login <label> [--mail-readonly] [--port <n>] [--email <address>] | status
  login    sign a Google account in (a short label: perso, work): open the URL it prints in a browser signed in to that
           account and allow it. With an SSH tunnel on the port (ssh -L 8793:127.0.0.1:8793 <vps>) the browser's
           redirect finishes it by itself; otherwise the browser shows a page that cannot load: copy its whole address
           and paste it here. Needs the credential google-oauth-client (or google-oauth-client-<label>). Then:
             sbrain source add <id> --connector gmail --account <label> --domain personal|work
             sbrain source add <id> --connector google_calendar --account <label> --domain personal|work
  status   each sign-in: its address, its scopes, and whether Google still accepts it`;

export const DEFAULT_LOGIN_PORT = 8793;

interface Io { out: (l: string) => void; err: (l: string) => void }

export interface GoogleCliDeps {
  tokenDir: string;
  readCred: (name: string) => Promise<string>;
  /** Reads one pasted line; aborted when the loopback listener got the redirect first. */
  ask: (prompt: string, signal: AbortSignal) => Promise<string>;
  fetcher?: FetchLike;
  now?: () => Date;
}

/** Listens for Google's redirect on 127.0.0.1:port; resolves with the request's URL. */
function listenOnce(port: number): { url: Promise<string>; ready: Promise<void>; close: () => void } {
  let server: Server | null = null;
  let resolveUrl: (u: string) => void = () => {};
  const url = new Promise<string>((r) => {
    resolveUrl = r;
  });
  const ready = new Promise<void>((resolve, reject) => {
    server = createServer((req, res) => {
      const u = req.url ?? '/';
      if (!u.includes('code=') && !u.includes('error=')) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('sbrain: received. Go back to the terminal.\n');
      resolveUrl(u);
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return { url, ready, close: () => server?.close() };
}

async function gmailAddress(fetcher: FetchLike, accessToken: string): Promise<string> {
  const res = await fetcher(`${GMAIL_BASE}/profile`, { method: 'GET', headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`Gmail refused the new sign-in (HTTP ${res.status}): is the Gmail API enabled in the Cloud project?`);
  const email = (JSON.parse(text) as { emailAddress?: unknown }).emailAddress;
  if (typeof email !== 'string' || !email.includes('@')) throw new Error('Gmail gave no address');
  return email.toLowerCase();
}

export async function runGoogleCli(argv: readonly string[], deps: GoogleCliDeps, io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  const fetcher = deps.fetcher ?? (fetch as unknown as FetchLike);
  if (sub === 'status') {
    const labels = await listLabels(deps.tokenDir);
    if (labels.length === 0) io.out(`no Google sign-in in ${deps.tokenDir}: sbrain google login <label>`);
    for (const label of labels) {
      const f = await readTokenFile(deps.tokenDir, label).catch(() => null);
      if (!f) {
        io.out(`${label}: unreadable file`);
        continue;
      }
      const state = await loadGoogleAuth(deps.tokenDir, label, deps.readCred, fetcher).then((a) => a.accessToken()).then(() => 'accepted',
        (err: unknown) => (err instanceof Error && err.name === 'GoogleAuthExpiredError' ? `REFUSED (${err.message}): sbrain google login ${label}`
          : `not checked (${err instanceof Error ? err.message.slice(0, 120) : 'error'})`));
      const missing = f.scopes.includes(GMAIL_READONLY) ? [] : REQUIRED_SCOPES.filter((s) => !f.scopes.includes(s));
      io.out(`${label}: ${f.email}, ${f.scopes.includes(GMAIL_READONLY) ? 'mail read only, ' : ''}signed in ${f.created_at.slice(0, 10)}, ${state}${missing.length > 0 ? `; missing scopes ${missing.join(' ')}` : ''}`);
    }
    return 0;
  }
  if (sub !== 'login') {
    io.err(GOOGLE_USAGE);
    return 64;
  }
  const label = rest[0];
  if (label === undefined || !GoogleLabel.safeParse(label).success) {
    io.err('the label is lowercase letters, digits and dashes (e.g. perso, work)');
    return 64;
  }
  const opt = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const port = Number(opt('--port') ?? DEFAULT_LOGIN_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    io.err('--port is a port number above 1023');
    return 64;
  }
  let client;
  try {
    client = await loadClient(label, deps.readCred);
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 78;
  }
  const redirectUri = `http://127.0.0.1:${port}/`;
  const email = opt('--email');
  const mailOnly = rest.includes('--mail-readonly');
  const req = authRequest(client, redirectUri, { mailOnly, ...(email ? { loginHint: email } : {}) });
  const listener = listenOnce(port);
  const listening = await listener.ready.then(() => true, () => false);
  io.out(`Open this URL in a browser signed in to the Google account for "${label}", and allow every box:\n\n${req.url}\n`);
  io.out(listening
    ? `Then the browser goes to ${redirectUri}. With an SSH tunnel (ssh -L ${port}:127.0.0.1:${port} <this host>) this finishes by`
      + ' itself. Otherwise that page fails to load: copy its whole address from the address bar and paste it below.'
    : `(Port ${port} is busy here: when the browser lands on a page that fails to load, copy its whole address and paste it below.)`);
  const stop = new AbortController();
  try {
    const got = await Promise.race([
      listener.url.then((u) => ({ via: 'loopback' as const, text: u })),
      (async () => {
        for (;;) {
          const line = await deps.ask('Address (or code): ', stop.signal);
          if (line.trim() !== '') return { via: 'paste' as const, text: line };
        }
      })(),
    ]);
    stop.abort();
    const r = parseRedirect(got.text);
    if ('error' in r) {
      io.err(r.error === 'access_denied' ? 'Google says access was denied: nothing was saved' : `not a code: ${r.error}`);
      return 1;
    }
    if (r.state !== null && r.state !== req.state) {
      io.err('the address is from another login attempt (state mismatch): run the command again');
      return 1;
    }
    const tokens = await exchangeCode(fetcher, client, req, r.code);
    const missing = (mailOnly ? [GMAIL_READONLY] : REQUIRED_SCOPES).filter((s) => !tokens.scopes.includes(s));
    if (missing.length > 0) {
      io.err(`Google did not grant ${missing.join(', ')}: run it again and tick every box on the consent screen`);
      return 1;
    }
    const address = await gmailAddress(fetcher, tokens.accessToken);
    const path = await writeTokenFile(deps.tokenDir, { v: 1, label, email: address, client_id: client.clientId,
      refresh_token: tokens.refreshToken, scopes: tokens.scopes, created_at: (deps.now?.() ?? new Date()).toISOString() });
    io.out(`Signed in: ${label} is ${address}. Saved to ${path} (mode 0600; not backed up: sign in again after a restore).`);
    if (!mailOnly) io.out(`Register its sources (once): sbrain source add <id> --connector gmail --account ${label} --domain personal|work`);
    if (!mailOnly) io.out(`                             sbrain source add <id> --connector google_calendar --account ${label} --domain personal|work`);
    return 0;
  } catch (err) {
    io.err(`google login: ${err instanceof Error ? err.message.slice(0, 300) : 'failed'}`);
    return 1;
  } finally {
    stop.abort();
    listener.close();
  }
}
