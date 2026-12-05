// `sbrain gate`: the Action Gateway (TCB). No LLM, no AI SDK. Sessions, memory read API, MCP facade, registry,
// policy, approvals, executors, audit, halt (ACTIONS.md §9). Until `sbrain serve` hosts every module in one process
// (D-113), it runs the MCP endpoint for harness sessions standalone:
//   SBRAIN_DATABASE_URL=postgres://… sbrain gate [--port 8791]

import { createPool } from '../core/db.js';
import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';
import { gateRegistry } from './actions.js';
import { createMcpServer } from './mcp.js';

const log = createLogger('gate');

export const main: EntryMain = async (argv) => {
  const url = process.env['SBRAIN_DATABASE_URL'];
  if (!url) {
    log.error('SBRAIN_DATABASE_URL is not set');
    return 2;
  }
  const portArg = argv.indexOf('--port');
  const port = Number(portArg >= 0 ? argv[portArg + 1] : (process.env['SBRAIN_GATE_MCP_PORT'] ?? 8791));
  const sql = createPool({ url, role: 'sbrain_gate' });
  const haltSentinel = process.env['SBRAIN_HALT_SENTINEL'];
  const server = createMcpServer({ sql, log,
    gate: { registry: gateRegistry(), timeZone: process.env['SBRAIN_TIME_ZONE'] ?? 'UTC', ...(haltSentinel ? { haltSentinel } : {}) } });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  log.info('mcp_listening', { port });
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      server.close(() => resolve());
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
  await sql.end();
  return 0;
};
