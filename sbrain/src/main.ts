#!/usr/bin/env node
// `sbrain <entrypoint> [args]`: one binary, one entrypoint per systemd unit (ARCHITECTURE.md §3.2, D-04).
// Anything that is not a unit name is a CLI command (`sbrain migrate`, later `sbrain status`, `sbrain trace`, ...).
//
// Units are loaded lazily (dynamic import of a literal path), so each process loads only its own code:
// `sbrain runner` must never load the DB driver and `sbrain gate` must never load the AI SDK. Everything this file
// imports statically is loaded by every unit, so it stays dependency-free (enforced by test/boundaries.test.ts).

import { UNITS, type EntryMain, type Unit } from './core/entry.js';
import { createLogger } from './core/log.js';

const loaders: Record<Unit | 'cli', () => Promise<{ main: EntryMain }>> = {
  gate: () => import('./gate/main.js'),
  llmproxy: () => import('./llmproxy/main.js'),
  orch: () => import('./orch/main.js'),
  runner: () => import('./runner/main.js'),
  cockpit: () => import('./cockpit/main.js'),
  conn: () => import('./conn/main.js'),
  serve: () => import('./serve.js'),
  cli: () => import('./cli/main.js'),
};

function isUnit(name: string | undefined): name is Unit {
  return (UNITS as readonly string[]).includes(name ?? '');
}

const [first, ...rest] = process.argv.slice(2);
// A reader that closed early (`sbrain status | head -2`) is not an error.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw err;
});
try {
  const { main } = isUnit(first) ? await loaders[first]() : await loaders.cli();
  process.exitCode = await main(isUnit(first) ? rest : process.argv.slice(2));
} catch (err) {
  // Our own error messages carry no content; revisit before DB errors (which can quote values) reach here (§13.1).
  const e = err instanceof Error ? err : new Error(String(err));
  createLogger(isUnit(first) ? first : 'cli').error('fatal', { error: e.name, detail: e.message });
  process.exitCode = 1;
}
