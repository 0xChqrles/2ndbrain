// The halt sentinel (SECURITY.md §9.8, D-59): a file whose presence halts everything, read by every module
// without the gate or the DB. Its path is `SBRAIN_HALT_SENTINEL`, default `/run/sbrain/halt/HALT` (§3.2; created
// under a tmpfiles.d directory on the VPS). The gate (`isHalted`) and the metering proxy (`pgMeterStore.halted`)
// only test for existence; the content (when, who, why) is for people.
// Dependency-free: the metering proxy and every unit import it.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_HALT_SENTINEL = '/run/sbrain/halt/HALT';

export function haltSentinelPath(env: NodeJS.ProcessEnv = process.env): string {
  const p = env['SBRAIN_HALT_SENTINEL'];
  return p !== undefined && p !== '' ? p : DEFAULT_HALT_SENTINEL;
}

export function sentinelPresent(path: string): boolean {
  return existsSync(path);
}

/**
 * Writes the sentinel durably (temp file, fsync, rename), creating its directory if needed. Throws if it can't:
 * the caller reports that loudly, because without the sentinel the halt depends on the DB.
 */
export function writeSentinel(path: string, info: { by: string; reason?: string | null; at?: Date }): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  const tmp = `${path}.${process.pid}.tmp`;
  const body = `${JSON.stringify({ at: (info.at ?? new Date()).toISOString(), by: info.by, reason: info.reason ?? null })}\n`;
  const fd = openSync(tmp, 'w', 0o644);
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/** Removes the sentinel (resume only). Missing is fine. */
export function clearSentinel(path: string): void {
  rmSync(path, { force: true });
}
