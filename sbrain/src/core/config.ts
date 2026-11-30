// Config loader (stub). The real loader reads /etc/sbrain/instance.yaml and the deploy-owned system repo
// (agents, policy, floors, models, routing, modes, notify; ROADMAP.md §15.3 item 2). Until a YAML parser is
// chosen, the instance identity comes from the environment and secrets from systemd credentials.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export const InstanceConfig = z.object({
  instance: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), // e.g. `home` (§3.5)
  env: z.enum(['dev', 'prod']),
  domains: z.array(z.enum(['synthetic', 'personal', 'work'])).min(1),
  systemDir: z.string().min(1), // /srv/sbrain/system in prod (deploy-owned, read-only to services)
});
export type InstanceConfig = z.infer<typeof InstanceConfig>;

export function loadInstanceConfig(env: NodeJS.ProcessEnv = process.env): InstanceConfig {
  return InstanceConfig.parse({
    instance: env['SBRAIN_INSTANCE'] ?? 'home',
    env: env['SBRAIN_ENV'] ?? 'dev',
    domains: (env['SBRAIN_DOMAINS'] ?? 'synthetic').split(',').map((d) => d.trim()),
    systemDir: env['SBRAIN_SYSTEM_DIR'] ?? 'system',
  });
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
