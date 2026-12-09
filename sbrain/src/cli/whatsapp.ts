// `sbrain whatsapp login [--phone <number>] | status` (D-368, D-369): link sbrain to the owner's WhatsApp as a
// companion device, read-only, and see how the link is doing. Both run the Go sidecar (conn/whatsapp/connector.ts
// whatsappBin) on the device store (SBRAIN_WHATSAPP_STORE).

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Sql } from '../core/db.js';
import { PHONE_CURSOR, readState } from '../conn/whatsapp/ingest.js';

export const WHATSAPP_USAGE = `usage: sbrain whatsapp login [--phone <number>]
       sbrain whatsapp status
  login: link sbrain to your WhatsApp as a companion device, once (read-only: it never sends anything, D-368). Without
  --phone it prints QR codes: WhatsApp > Settings > Linked devices > Link a device, and scan. With --phone <number>
  (international, digits only, e.g. 33612345678) it prints an 8-character code to type on the phone instead
  ("Link with phone number instead"). Then register the source with the command it prints; a running serve
  --connectors starts reading within a minute, beginning with the history your phone uploads.
  status: linked or not, the connector's state, and when your phone was last seen (WhatsApp unlinks a companion after
  about 14 days without the phone online: open WhatsApp on it now and then).`;

interface Io {
  out: (l: string) => void;
  err: (l: string) => void;
}

export interface WhatsAppCliDeps {
  bin: string;
  storeFile: string;
  /** The database, for status (optional: login needs none). */
  sql?: Sql | null;
  now?: Date;
}

export async function runWhatsApp(argv: readonly string[], io: Io, deps: WhatsAppCliDeps): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'login') {
    let phone: string | null = null;
    if (rest.length === 2 && rest[0] === '--phone') phone = (rest[1] ?? '').replace(/[^\d]/g, '');
    else if (rest.length !== 0) {
      io.err(WHATSAPP_USAGE);
      return 64;
    }
    if (phone !== null && !/^[1-9]\d{6,14}$/.test(phone)) {
      io.err('--phone is the international number, digits only, without a leading 0 (e.g. 33612345678)');
      return 64;
    }
    const { code, lines } = await runSidecar(deps.bin, ['login', '--store', deps.storeFile, ...(phone ? ['--phone', phone] : [])], true);
    const paired = lines.find((l) => l['t'] === 'paired');
    if (code !== 0 || !paired || typeof paired['number'] !== 'string') {
      io.err(code === 7 ? 'The WhatsApp store is in use: try again in a minute.' : `Not linked (sbrain-whatsapp exited ${code}).`);
      return 1;
    }
    const n = paired['number'];
    io.out(`${paired['already'] === true ? 'Already linked' : 'Linked'} as +${n}. Device store: ${deps.storeFile} (mode 0600, not backed up).`);
    io.out(`Register the source once: sbrain source add whatsapp --connector whatsapp --account ${n} --domain personal`);
    io.out('A running serve --connectors starts it within 30 s; the history your phone uploads is absorbed into memory, not triaged (D-348).');
    return 0;
  }
  if (sub === 'status') {
    const { code, lines } = await runSidecar(deps.bin, ['status', '--store', deps.storeFile], false);
    const st = lines.find((l) => l['t'] === 'status');
    if (code !== 0 || !st) {
      io.err(`sbrain-whatsapp status failed (exit ${code}); is the sidecar built? (deploy.sh builds it)`);
      return 1;
    }
    io.out(st['busy'] === true ? 'device store: in use by the running connector (linked)'
      : st['paired'] === true ? `device store: linked as +${String(st['number'])} (device ${String(st['device'])})`
      : 'device store: not linked (sbrain whatsapp login)');
    if (deps.sql) {
      const now = deps.now ?? new Date();
      const sources = await deps.sql<{ id: string; status: string; phone: string | null }[]>`
        SELECT s.id, s.status, c.value AS phone FROM sources s
        LEFT JOIN source_cursors c ON c.source_id = s.id AND c.cursor_key = ${PHONE_CURSOR}
        WHERE s.connector = 'whatsapp' ORDER BY s.id`;
      if (sources.length === 0) io.out('no whatsapp source (sbrain source add … --connector whatsapp)');
      for (const s of sources) {
        const state = await readState(deps.sql, s.id);
        const phone = s.phone === null ? 'never' : `${Math.floor((now.getTime() / 1000 - Number(s.phone)) / 86_400)} d ago`;
        io.out(`source ${s.id} (${s.status}): ${state ? `${state.state} since ${state.since.toISOString()}` : 'never ran'}`
          + `${state?.detail ? ` (${state.detail})` : ''}; phone last seen ${phone}`);
      }
    }
    return 0;
  }
  io.err(WHATSAPP_USAGE);
  return 64;
}

/** Runs the sidecar; its stdout JSON lines are collected, its stderr (QR codes, prompts) goes to the terminal. */
function runSidecar(bin: string, args: string[], interactive: boolean): Promise<{ code: number; lines: Record<string, unknown>[] }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: [interactive ? 'inherit' : 'ignore', 'pipe', 'inherit'] });
    const lines: Record<string, unknown>[] = [];
    createInterface({ input: child.stdout }).on('line', (l) => {
      try {
        const j = JSON.parse(l) as unknown;
        if (j !== null && typeof j === 'object') lines.push(j as Record<string, unknown>);
      } catch { /* not a line of the contract */ }
    });
    child.once('error', () => resolve({ code: 127, lines }));
    child.once('close', (code) => resolve({ code: code ?? 1, lines }));
  });
}
