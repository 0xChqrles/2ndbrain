// `sbrain cockpit pair | devices | revoke <id>` (M3, issue #44; D-201): pairing and revoking the web cockpit's
// devices, from the server's shell only. `pair` prints a one-time link valid 10 minutes; open it on the phone.
// `sbrain cockpit expose` (D-413) publishes the cockpit on the tailnet: tailnet.ts, dispatched by ../main.ts (no DB).
// `sbrain cockpit web` (issue #103): the web cockpit alone, without serve's workers, so the Knowledge section (explore,
// history, the recall inspector, feedback) works while the autonomous workers are stopped. It is the same server serve
// starts (createWebServer through startWeb), with the same knowledge repository and data directory and the owner's
// time zone; what it queues (a reply, a review card's Send) waits in the database for serve's workers.

import { mkdirSync } from 'node:fs';
import { OffsetClock } from '../../core/clock.js';
import type { InstanceConfig } from '../../core/config.js';
import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { gateRegistry } from '../../gate/actions.js';
import type { GateDeps } from '../../gate/gateway.js';
import { haltSentinelPath } from '../../halt/sentinel.js';
import { createPairingCode, listDevices, revokeDevice } from './auth.js';
import { startWeb, webOptionsFromEnv, type WebHandle } from './index.js';

export const WEB_CLI_USAGE = `usage: sbrain cockpit web        the web cockpit alone, without serve's workers (the Knowledge section with the
                                  workers stopped); SBRAIN_WEB_HOST / SBRAIN_WEB_PORT as for serve (127.0.0.1:8792)
       sbrain cockpit pair        a one-time link (10 min) that pairs a phone or laptop with the web cockpit
       sbrain cockpit devices     paired devices
       sbrain cockpit revoke <id> revoke a device: its cookie and its push subscriptions stop at once
       sbrain cockpit expose [--off | --check]   publish the web cockpit on your tailnet (tailscale serve, https on
                                  443) and set SBRAIN_COCKPIT_URL in /etc/sbrain/sbrain.env; --check shows the state
                                  (exit 0 when all agree), --off removes the mapping (D-413)`;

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
      if (!webOptionsFromEnv(env)?.publicUrl) {
        io.out('SBRAIN_COCKPIT_URL is not set: this link works on this machine only. `sudo sbrain cockpit expose` publishes '
          + 'the cockpit on your tailnet (https://<host>.<tailnet>.ts.net) and sets it.');
      }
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

/**
 * `sbrain cockpit web`: starts the web cockpit with no worker (no orch, proxy, gate MCP, connectors or Telegram). The
 * instance's knowledge repository and data directory come from the instance config, as for serve; the time zone is
 * the owner's setting (else UTC, as serve); in dev the clock starts from the `sbrain sim clock` offset. SBRAIN_WEB=off
 * does not apply: the command asks for the web cockpit explicitly.
 */
export async function startCockpitWeb(o: { sql: Sql; cfg: InstanceConfig; env?: NodeJS.ProcessEnv; log?: Logger; clock?: OffsetClock })
  : Promise<WebHandle> {
  const env = o.env ?? process.env;
  const web = webOptionsFromEnv({ ...env, SBRAIN_WEB: 'on' });
  if (web === null) throw new Error('web cockpit options unavailable');
  const [tzRow] = await o.sql<{ tz: string | null }[]>`SELECT value #>> '{}' AS tz FROM owner_settings WHERE key = 'time_zone'`;
  const clock = o.clock ?? new OffsetClock();
  if (o.cfg.env === 'dev' && !o.clock) {
    const [row] = await o.sql<{ offset_ms: string }[]>`SELECT offset_ms::text FROM sim_clock WHERE id`;
    clock.setOffset(Number(row?.offset_ms ?? 0));
  }
  const haltSentinel = haltSentinelPath(env);
  const gate: GateDeps = { registry: gateRegistry(), timeZone: tzRow?.tz ?? 'UTC', haltSentinel, now: clock.now };
  mkdirSync(o.cfg.dataDir, { recursive: true });
  return startWeb({ ...web, sql: o.sql, gate, now: clock.now, dataDir: o.cfg.dataDir, haltSentinel, knowledgeDir: o.cfg.knowledgeDir,
    ...(o.log ? { log: o.log } : {}) });
}
