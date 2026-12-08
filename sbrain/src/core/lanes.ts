// The engine pool's lane configuration (ARCHITECTURE.md §12.1; ROADMAP §16 step 4, plan L1, L3, C9; D-288): which
// lanes this instance has and the credential each runs on. The one source for serve, every CLI that runs a model,
// both Claude spawners and, from the next commits, the proxy's attribution, the picker, the brief and the poller.
//
//   lane         account    credential (systemd, /etc/sbrain/creds)   env in the child (never both)
//   claude-a     a          claude-oauth-token     (plan A)           CLAUDE_CODE_OAUTH_TOKEN
//   claude-b     b          claude-oauth-token-b   (plan B)           CLAUDE_CODE_OAUTH_TOKEN
//   claude-api   default    anthropic-api-key      (Console key)      ANTHROPIC_API_KEY
//   gemini-api   default    gemini-api-key         (billing-enabled)  none: the proxy injects it (D-118)
//   codex        <name>     <dataDir>/codex/<name>, a CODEX_HOME (mode 0700) signed in with `sbrain codex login <name>`
//                           (`codex login --device-auth` under it, plan C9); never copied from another machine
//   gemini-plan  default    the owner's Google AI plan, held by the official Antigravity CLI (`agy`) in its own home
//                           (SBRAIN_AGY_HOME, default <dataDir>/agy, mode 0700), signed in with `sbrain agy login`;
//                           sbrain never reads its tokens: it only runs the unmodified binary (D-354)
//
// The codex runtime (D-303): SBRAIN_CODEX_BIN (default `codex`; on the VPS the pinned /opt/sbrain/codex/bin/codex,
// deploy/codex/). No per-account session cap (D-316).
// The agy runtime (D-354): SBRAIN_AGY_BIN (default /opt/sbrain/agy/agy, the pinned CLI, deploy/agy/), SBRAIN_AGY_HOME. The
// lane is configured when both the binary and the home exist; whether the plan still serves is the vendor's answer (the
// usage poller's windows, the engine's `shed`), never a check of sbrain's.
// Dev (SBRAIN_ENV=dev): `SBRAIN_CRED_<NAME>` (core/config.ts readCredential), e.g. SBRAIN_CRED_CLAUDE_OAUTH_TOKEN_B
// in ~/.config/2ndbrain/dev.env; the older names CLAUDE_CODE_OAUTH_TOKEN (plan A) and GEMINI_API_KEY are still read.
// There is no dev ANTHROPIC_API_KEY variable: one in a shell would reach every Claude Code the owner runs.
// D-243: a Claude credential only ever goes into the env of the unmodified `claude` binary, whose ANTHROPIC_BASE_URL
// is the metering proxy, which forwards to api.anthropic.com only.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readCredential, type InstanceConfig } from './config.js';

export const LANES = ['claude-a', 'claude-b', 'claude-api', 'codex', 'gemini-api', 'gemini-plan'] as const;
export type Lane = (typeof LANES)[number];
/** The Claude lanes, in config order (ties in the picker go to this order, plan L4). */
export const CLAUDE_LANES = ['claude-a', 'claude-b', 'claude-api'] as const;
export type ClaudeLane = (typeof CLAUDE_LANES)[number];
/** The two subscription plans (D-247): owner TUIs and chats run only on these (plan L7). */
export const CLAUDE_PLAN_LANES: readonly ClaudeLane[] = ['claude-a', 'claude-b'];

/** How a Claude lane authenticates: a `claude setup-token` token (a plan) or a Console API key. */
export type ClaudeAuth = { kind: 'oauth'; token: string } | { kind: 'apikey'; key: string };
/** The configured Claude lanes' credentials, what the spawners take. */
export type ClaudeCredentials = Readonly<Partial<Record<ClaudeLane, ClaudeAuth>>>;

export interface ClaudeLaneConfig {
  lane: ClaudeLane;
  /** A config label, never an email or an id (plan L1). */
  account: string;
  credential: string;
  auth: ClaudeAuth;
  /** sha256 (hex) of the secret: the proxy files a request's plan headers by it (plan L8). */
  fingerprint: string;
}

export interface GeminiLaneConfig {
  lane: 'gemini-api';
  account: 'default';
  credential: 'gemini-api-key';
  key: string;
}

export interface CodexLaneConfig {
  lane: 'codex';
  /** The CODEX_HOME directory's name. */
  account: string;
  /** CODEX_HOME. */
  home: string;
}

/** The owner's Google AI plan through the Antigravity CLI (D-354): the binary and the home it keeps its sign-in in. */
export interface AgyLaneConfig {
  lane: 'gemini-plan';
  account: 'default';
  /** The unmodified `agy` binary (SBRAIN_AGY_BIN). */
  bin: string;
  /** HOME (and the XDG dirs) of every agy child (SBRAIN_AGY_HOME): its settings, sign-in state and conversations. */
  home: string;
}

/** The pinned CLI on the VPS (deploy/agy, installed by deploy.sh). */
export const AGY_BIN_DEFAULT = '/opt/sbrain/agy/agy';

/** The agy binary and home from the env (SBRAIN_AGY_BIN, SBRAIN_AGY_HOME), whether or not they exist. */
export function agyRuntime(dataDir: string, env: NodeJS.ProcessEnv = process.env): { bin: string; home: string } {
  return { bin: env['SBRAIN_AGY_BIN']?.trim() || AGY_BIN_DEFAULT, home: env['SBRAIN_AGY_HOME']?.trim() || join(dataDir, 'agy') };
}

/** The gemini-plan lane when its binary is a file and its home a directory (`sbrain agy login` makes it); else null. */
export function agyLane(dataDir: string, env: NodeJS.ProcessEnv = process.env): AgyLaneConfig | null {
  const { bin, home } = agyRuntime(dataDir, env);
  try {
    if (!existsSync(bin) || !statSync(bin).isFile() || !statSync(home).isDirectory()) return null;
  } catch {
    return null;
  }
  return { lane: 'gemini-plan', account: 'default', bin, home };
}

/** How sbrain runs codex for every account: the binary (plan C10; D-303). */
export interface CodexRuntime {
  bin: string;
}

export interface Lanes {
  /** Configured Claude lanes, in config order. */
  claude: readonly ClaudeLaneConfig[];
  gemini: GeminiLaneConfig | null;
  /** Codex accounts (existing `<dataDir>/codex/<account>` directories), by name. */
  codex: readonly CodexLaneConfig[];
  codexRuntime: CodexRuntime;
  /** The owner's Google AI plan through agy (D-354), null when its binary or home is missing. */
  agy: AgyLaneConfig | null;
}

/** The codex runtime from the env (SBRAIN_CODEX_BIN). */
export function codexRuntime(env: NodeJS.ProcessEnv = process.env): CodexRuntime {
  return { bin: env['SBRAIN_CODEX_BIN']?.trim() || 'codex' };
}

/** A codex account's CODEX_HOME: `<dataDir>/codex/<account>` (plan C9). Throws on a name that is not a label. */
export function codexHome(dataDir: string, account: string): string {
  if (!CODEX_ACCOUNT_RE.test(account)) throw new Error(`codex account names are short labels (${CODEX_ACCOUNT_RE.source}), not ${JSON.stringify(account)}`);
  return join(dataDir, 'codex', account);
}

const CLAUDE_SPECS: readonly { lane: ClaudeLane; account: string; credential: string; kind: ClaudeAuth['kind']; devAlias?: string }[] = [
  { lane: 'claude-a', account: 'a', credential: 'claude-oauth-token', kind: 'oauth', devAlias: 'CLAUDE_CODE_OAUTH_TOKEN' },
  { lane: 'claude-b', account: 'b', credential: 'claude-oauth-token-b', kind: 'oauth' },
  { lane: 'claude-api', account: 'default', credential: 'anthropic-api-key', kind: 'apikey' },
];

/** Whether a value names a Claude lane. */
export function isClaudeLane(v: unknown): v is ClaudeLane {
  return typeof v === 'string' && (CLAUDE_LANES as readonly string[]).includes(v);
}

/** A Claude lane's account label (each Claude lane has one account: `a`, `b`, `default`). */
export function claudeLaneAccount(lane: ClaudeLane): string {
  return CLAUDE_SPECS.find((s) => s.lane === lane)?.account ?? 'default';
}

/** A codex account name: a short label (it names a directory and a plan_windows row). */
export const CODEX_ACCOUNT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** sha256 hex of a credential: what the proxy compares a request's bearer or `x-api-key` with. */
export function credentialFingerprint(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/**
 * A credential's value, null when it is not configured: no such file in the credentials directory, or (without one)
 * no dev variable. Any other read error (a file serve cannot read after a forgotten chgrp/chmod, a directory) is
 * thrown: counting it as absent would start serve on whatever other lane is left.
 */
async function secret(name: string, cfg: InstanceConfig, env: NodeJS.ProcessEnv, devAlias?: string): Promise<string | null> {
  try {
    const v = await readCredential(name, cfg, env);
    if (v !== '') return v;
  } catch (e) {
    // without a credentials directory, readCredential throws "not available" when the dev variable is unset
    if (env['CREDENTIALS_DIRECTORY'] && (e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`credential ${name} cannot be read: ${(e as NodeJS.ErrnoException).code ?? (e instanceof Error ? e.message : String(e))}`);
    }
  }
  const dev = devAlias ? env[devAlias]?.trim() : undefined;
  return cfg.env === 'dev' && dev ? dev : null;
}

/** The codex homes under `<dataDir>/codex/`, sorted by name; none when the directory does not exist. */
export function codexAccounts(dataDir: string): CodexLaneConfig[] {
  const root = join(dataDir, 'codex');
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  return names.filter((n) => CODEX_ACCOUNT_RE.test(n)).sort().map((account) => ({ lane: 'codex', account, home: join(root, account) }));
}

/** Reads this instance's lanes. A lane whose credential is missing or empty is not configured; one that exists but
 *  cannot be read throws. */
export async function loadLanes(cfg: InstanceConfig, env: NodeJS.ProcessEnv = process.env): Promise<Lanes> {
  const claude: ClaudeLaneConfig[] = [];
  for (const s of CLAUDE_SPECS) {
    const v = await secret(s.credential, cfg, env, s.devAlias);
    if (v === null) continue;
    const auth: ClaudeAuth = s.kind === 'oauth' ? { kind: 'oauth', token: v } : { kind: 'apikey', key: v };
    claude.push({ lane: s.lane, account: s.account, credential: s.credential, auth, fingerprint: credentialFingerprint(v) });
  }
  const g = await secret('gemini-api-key', cfg, env, 'GEMINI_API_KEY');
  return {
    claude,
    gemini: g === null ? null : { lane: 'gemini-api', account: 'default', credential: 'gemini-api-key', key: g },
    codex: codexAccounts(cfg.dataDir),
    codexRuntime: codexRuntime(env),
    agy: agyLane(cfg.dataDir, env),
  };
}

/**
 * The Claude lanes' credentials, as the spawners take them; `plansOnly`: the subscription plans only (the eval and
 * replay test tools, so a recording never bills the Console key).
 */
export function claudeCredentials(lanes: Lanes, o: { plansOnly?: boolean } = {}): ClaudeCredentials {
  const out: Partial<Record<ClaudeLane, ClaudeAuth>> = {};
  for (const l of lanes.claude) if (!o.plansOnly || CLAUDE_PLAN_LANES.includes(l.lane)) out[l.lane] = l.auth;
  return out;
}

/** One plan-A credential (tests, fixtures). */
export function planACredentials(token: string): ClaudeCredentials {
  return { 'claude-a': { kind: 'oauth', token } };
}

/**
 * The lane a spawn runs on when no pick names one: the first configured subscription plan (a, then b), else the
 * Console key (`claude-api`): an instance with only a Console key runs (D-316, superseding D-289's "waiting beats
 * paying").
 */
export function defaultClaudeLane(creds: ClaudeCredentials): ClaudeLane | null {
  return CLAUDE_PLAN_LANES.find((l) => creds[l] !== undefined) ?? (creds['claude-api'] !== undefined ? 'claude-api' : null);
}

/** The default lane's config (lane and account): what the proxy files a Claude call under when neither its credential
 *  nor its session names a lane (D-290). */
export function defaultPlanLane(lanes: Lanes): { lane: ClaudeLane; account: string } | null {
  const l = defaultClaudeLane(claudeCredentials(lanes));
  const c = lanes.claude.find((x) => x.lane === l);
  return c ? { lane: c.lane, account: c.account } : null;
}

/** The credential a spawn runs on: the named lane's, else the default (plan) lane's; null when none is configured. */
export function resolveClaudeAuth(creds: ClaudeCredentials, lane?: ClaudeLane): { lane: ClaudeLane; auth: ClaudeAuth } | null {
  const l = lane ?? defaultClaudeLane(creds);
  if (l === null) return null;
  const auth = creds[l];
  return auth ? { lane: l, auth } : null;
}

/** Inherited Anthropic credentials a Claude child never keeps: its lane's one credential is set after the strip. */
export const CLAUDE_AUTH_ENV: readonly string[] = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

/** The child's credential variable: CLAUDE_CODE_OAUTH_TOKEN for a plan, ANTHROPIC_API_KEY for the API lane. */
export function claudeAuthEnv(auth: ClaudeAuth): Record<string, string> {
  const v = auth.kind === 'oauth' ? auth.token : auth.key;
  if (/[\r\n]/.test(v)) throw new Error('invalid Claude credential');
  return auth.kind === 'oauth' ? { CLAUDE_CODE_OAUTH_TOKEN: v } : { ANTHROPIC_API_KEY: v };
}

/** Every Claude secret (for redaction of a child's output). */
export function claudeSecrets(creds: ClaudeCredentials): string[] {
  return CLAUDE_LANES.flatMap((l) => {
    const a = creds[l];
    return a ? [a.kind === 'oauth' ? a.token : a.key] : [];
  });
}

/** Fingerprint → lane and account, for the proxy's attribution of plan headers (plan L8). */
export function laneFingerprints(lanes: Lanes): ReadonlyMap<string, { lane: ClaudeLane; account: string }> {
  return new Map(lanes.claude.map((l) => [l.fingerprint, { lane: l.lane, account: l.account }]));
}

/** The lanes as the picker takes them (llmproxy/pool.ts PoolLanes): names and account labels only, no secret. */
export function poolLanes(lanes: Lanes): { claude: { lane: ClaudeLane; account: string }[]; codex: { account: string }[];
  gemini: { account: string } | null; geminiPlan: { account: string } | null } {
  return { claude: lanes.claude.map((l) => ({ lane: l.lane, account: l.account })), codex: lanes.codex.map((c) => ({ account: c.account })),
    gemini: lanes.gemini === null ? null : { account: lanes.gemini.account },
    geminiPlan: lanes.agy === null ? null : { account: lanes.agy.account } };
}

/** Names only, for a log line (never a secret): comma-separated Claude lanes and codex accounts. */
export function laneSummary(lanes: Lanes): { claude: string; gemini: boolean; codex: string; gemini_plan: boolean } {
  return { claude: lanes.claude.map((l) => l.lane).join(','), gemini: lanes.gemini !== null, codex: lanes.codex.map((c) => c.account).join(','),
    gemini_plan: lanes.agy !== null };
}

/** The operator's hint when serve, chat or attach finds no Claude credential at all (a plan token or the Console key). */
export const NO_CLAUDE_LANE = 'no Claude credential (credential claude-oauth-token, claude-oauth-token-b or anthropic-api-key; '
  + 'in dev CLAUDE_CODE_OAUTH_TOKEN or SBRAIN_CRED_CLAUDE_OAUTH_TOKEN_B)';

/**
 * The operator's hint when a test tool (eval, replay) needs a Claude plan and neither is configured: a recording runs
 * on the plans only.
 */
export const NO_CLAUDE_PLAN = 'no Claude subscription token (credential claude-oauth-token or claude-oauth-token-b; '
  + 'in dev CLAUDE_CODE_OAUTH_TOKEN or SBRAIN_CRED_CLAUDE_OAUTH_TOKEN_B)';
