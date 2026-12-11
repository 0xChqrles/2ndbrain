// Config loader (stub). The real loader reads /etc/sbrain/instance.yaml and the deploy-owned system repo
// (agents, models, routing, modes, notify; ROADMAP.md §15.3 item 2). Until a YAML parser is
// chosen, the instance identity comes from the environment and secrets from systemd credentials.

import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const InstanceConfig = z.object({
  instance: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), // e.g. `home` (§3.5)
  env: z.enum(['dev', 'prod']),
  domains: z.array(z.enum(['synthetic', 'personal', 'work'])).min(1),
  systemDir: z.string().min(1), // /srv/sbrain/system in prod (deploy-owned, read-only to services)
  /** Where services keep files (attachments under `files/<sha256>`, D-128). Writable by the sbrain user only. */
  dataDir: z.string().min(1),
  /** The Telegram session file `sbrain telegram login` writes and the `telegram_user` connector reads (D-127). */
  telegramSessionFile: z.string().min(1),
  /** The Google sign-ins `sbrain google login <label>` writes, one `<label>.json` each (mode 0600; D-364). */
  googleTokenDir: z.string().min(1),
  /** Read-only mirrors of the projects' repos, `<mirrors>/<owner>/<name>`: the Leads' checkout source (§13.4). */
  mirrorsDir: z.string().min(1),
  /** The owner's knowledge repository (plan A6): the main agent works at its root (D-325). */
  knowledgeDir: z.string().min(1),
  /**
   * The owner's private git remote of knowledge/ (an https URL; the sbrain user's git credential helper authenticates
   * it), synced both ways (D-357). null: no sync.
   */
  knowledgeRemote: z.string().min(1).nullable(),
  /** whatsmeow's device store (SQLite) `sbrain whatsapp login` links and the `whatsapp` connector's sidecar uses (D-369). */
  whatsappStoreFile: z.string().min(1),
});
export type InstanceConfig = z.infer<typeof InstanceConfig>;

/**
 * Paths (D-110: everything an instance owns lives under its instance directory, default `/srv/sbrain/<instance>`):
 *   SBRAIN_DATA_DIR               default `/srv/sbrain/<instance>/data`
 *   SBRAIN_TELEGRAM_SESSION_FILE  default `/srv/sbrain/<instance>/secrets/telegram.session` (mode 0600)
 *   SBRAIN_GOOGLE_TOKEN_DIR       default `/srv/sbrain/<instance>/secrets/google` (one `<label>.json` per Google account)
 *   SBRAIN_MIRRORS_DIR            default `<data dir>/mirrors`
 *   SBRAIN_KNOWLEDGE_DIR          default `<data dir>/../knowledge` (`/srv/sbrain/<instance>/knowledge`)
 *   SBRAIN_KNOWLEDGE_REMOTE       unset or empty: knowledge/ is not synced (D-357)
 *   SBRAIN_WHATSAPP_STORE         default `/srv/sbrain/<instance>/secrets/whatsapp.db` (mode 0600, not backed up; D-369)
 */
export function loadInstanceConfig(env: NodeJS.ProcessEnv = process.env): InstanceConfig {
  const instance = env['SBRAIN_INSTANCE'] ?? 'home';
  return InstanceConfig.parse({
    instance,
    env: env['SBRAIN_ENV'] ?? 'dev',
    domains: (env['SBRAIN_DOMAINS'] ?? 'synthetic').split(',').map((d) => d.trim()),
    systemDir: env['SBRAIN_SYSTEM_DIR'] ?? 'system',
    dataDir: env['SBRAIN_DATA_DIR'] ?? `/srv/sbrain/${instance}/data`,
    telegramSessionFile: env['SBRAIN_TELEGRAM_SESSION_FILE'] ?? `/srv/sbrain/${instance}/secrets/telegram.session`,
    googleTokenDir: env['SBRAIN_GOOGLE_TOKEN_DIR'] ?? `/srv/sbrain/${instance}/secrets/google`,
    mirrorsDir: env['SBRAIN_MIRRORS_DIR'] ?? join(env['SBRAIN_DATA_DIR'] ?? `/srv/sbrain/${instance}/data`, 'mirrors'),
    knowledgeDir: env['SBRAIN_KNOWLEDGE_DIR'] ?? defaultKnowledgeDir(env['SBRAIN_DATA_DIR'] ?? `/srv/sbrain/${instance}/data`),
    knowledgeRemote: env['SBRAIN_KNOWLEDGE_REMOTE']?.trim() || null,
    whatsappStoreFile: env['SBRAIN_WHATSAPP_STORE'] ?? `/srv/sbrain/${instance}/secrets/whatsapp.db`,
  });
}

/** The knowledge repository next to the data directory (`/srv/sbrain/<instance>/knowledge`, D-110 layout). */
export function defaultKnowledgeDir(dataDir: string): string {
  return join(dataDir, '..', 'knowledge');
}

/** The repository root (the checkout `sbrain` runs from): `system/`, `fixtures/` and `deploy/` live there. */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** The deploy-owned system dir (agents, modes, policy); a relative SBRAIN_SYSTEM_DIR is taken from the repo root. */
export function systemDirPath(cfg: InstanceConfig): string {
  return isAbsolute(cfg.systemDir) ? cfg.systemDir : join(REPO_ROOT, cfg.systemDir);
}

function envPort(env: NodeJS.ProcessEnv, name: string, dflt: number): number {
  const p = Number(env[name] ?? dflt);
  if (!Number.isInteger(p) || p < 0 || p > 65535) throw new Error(`${name} is not a port`);
  return p;
}

/**
 * Where `sbrain serve` listens, as a client on this host reaches it (D-153): the metering proxy
 * (SBRAIN_LLMPROXY_HOST:PORT, default 127.0.0.1:8790) and the gate MCP endpoint (SBRAIN_GATE_MCP_HOST:PORT, default
 * 127.0.0.1:8791, path /mcp). A wildcard bind address is reached on loopback.
 */
export function serviceAddresses(env: NodeJS.ProcessEnv = process.env): {
  proxy: { host: string; port: number }; mcp: { host: string; port: number }; proxyUrl: string; mcpUrl: string;
} {
  const loopback = (h: string): string => (h === '0.0.0.0' || h === '::' ? '127.0.0.1' : h);
  const proxy = { host: env['SBRAIN_LLMPROXY_HOST'] ?? '127.0.0.1', port: envPort(env, 'SBRAIN_LLMPROXY_PORT', 8790) };
  const mcp = { host: env['SBRAIN_GATE_MCP_HOST'] ?? '127.0.0.1', port: envPort(env, 'SBRAIN_GATE_MCP_PORT', 8791) };
  return { proxy, mcp, proxyUrl: `http://${loopback(proxy.host)}:${proxy.port}`, mcpUrl: `http://${loopback(mcp.host)}:${mcp.port}/mcp` };
}

/**
 * Reads a secret delivered by systemd `LoadCredentialEncrypted=` (§13.4) from $CREDENTIALS_DIRECTORY.
 * In dev only, falls back to the environment variable SBRAIN_CRED_<NAME> (upper-cased, '-' → '_').
 */
export async function readCredential(name: string, cfg: InstanceConfig, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`invalid credential name: ${name}`);
  const dir = env['CREDENTIALS_DIRECTORY'];
  if (dir) return (await readFile(join(dir, name), 'utf8')).trim();
  const fallback = env[`SBRAIN_CRED_${name.toUpperCase().replaceAll('-', '_')}`];
  if (cfg.env === 'dev' && fallback) return fallback;
  throw new Error(`credential ${name} not available`);
}
