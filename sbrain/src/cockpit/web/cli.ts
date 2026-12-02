// `sbrain cockpit pair | devices | revoke <id>` (M3, issue #44; D-201): pairing and revoking the web cockpit's
// devices, from the server's shell only. `pair` prints a one-time link valid 10 minutes; open it on the phone.

import type { Sql } from '../../core/db.js';
import { createPairingCode, listDevices, revokeDevice } from './auth.js';
import { webOptionsFromEnv } from './index.js';

export const WEB_CLI_USAGE = `usage: sbrain cockpit pair        a one-time link (10 min) that pairs a phone or laptop with the web cockpit
       sbrain cockpit devices     paired devices
       sbrain cockpit revoke <id> revoke a device: its cookie and its push subscriptions stop at once`;

export function isWebCliCommand(argv: readonly string[]): boolean {
  return argv[0] === 'pair' || argv[0] === 'devices' || argv[0] === 'revoke';
}

export interface WebCliIo {
  out(line: string): void;
  err(line: string): void;
}

/** The pairing link's base: SBRAIN_COCKPIT_URL, else the local listener (development on the laptop). */
export function pairingBase(env: NodeJS.ProcessEnv): string {
  const o = webOptionsFromEnv(env);
  if (o?.publicUrl) return o.publicUrl;
  const host = !o || o.host === '0.0.0.0' || o.host === '::' ? '127.0.0.1' : o.host;
  return `http://${host === '127.0.0.1' ? 'localhost' : host}:${o?.port ?? 8792}`;
}

export async function runWebCli(argv: readonly string[], sql: Sql, io: WebCliIo, env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date()): Promise<number> {
  switch (argv[0]) {
    case 'pair': {
      if (argv.length !== 1) break;
      const { code, expiresAt } = await createPairingCode(sql, now());
      io.out(`${pairingBase(env)}/pair?code=${code}`);
      io.out(`Open it on the device within 10 minutes (until ${expiresAt.toISOString()}); it works once.`);
      return 0;
    }
    case 'devices': {
      if (argv.length !== 1) break;
      const rows = await listDevices(sql);
      if (rows.length === 0) io.out('no paired device');
      for (const d of rows) {
        io.out(`${d.id}  ${d.name}  paired ${d.created_at.toISOString()}  last seen ${d.last_seen_at?.toISOString() ?? '-'}`
          + `  push ${d.push}${d.revoked_at ? `  REVOKED ${d.revoked_at.toISOString()}` : ''}`);
      }
      return 0;
    }
    case 'revoke': {
      const id = argv[1] ?? '';
      if (argv.length !== 2 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) break;
      const ok = await revokeDevice(sql, id, now());
      io.out(ok ? `revoked ${id}` : `no live device ${id}`);
      return ok ? 0 : 1;
    }
    default:
      break;
  }
  io.err(WEB_CLI_USAGE);
  return 64;
}
