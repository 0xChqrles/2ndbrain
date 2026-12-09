// `sbrain bear ingest <source>` (D-360): the server end of the Bear pusher. Reads the pusher's NDJSON on stdin
// (conn/bear/raw.ts) and stores it (conn/bear/ingest.ts); prints one JSON line, `{"ok":true,…}` with the counts, which
// the pusher reads before it moves its state forward. The pusher runs it over ssh: `ssh <vps> sbrain bear ingest bear`.

import type { Readable } from 'node:stream';
import type { Sql } from '../core/db.js';
import { BearIngestError, ingestBear, linesOf } from '../conn/bear/ingest.js';

export const BEAR_USAGE = `usage: sbrain bear ingest <source>
  The server end of the Bear pusher on the Mac (deploy/mac/README.md): reads its lines on stdin, stores each changed
  note as a new version and each note deleted in Bear as a deletion, idempotently (a resend stores nothing twice), and
  prints {"ok":true,…} with the counts. The notes are absorbed into knowledge/, never triaged (D-360).
  Register the source first: sbrain source add bear --connector bear --account mac --domain personal`;

interface Io {
  out: (l: string) => void;
  err: (l: string) => void;
}

export async function runBear(argv: readonly string[], deps: { sql: Sql; dataDir: string; stdin: Readable; io: Io }): Promise<number> {
  const [sub, source, ...extra] = argv;
  if (sub !== 'ingest' || source === undefined || extra.length > 0) {
    deps.io.err(BEAR_USAGE);
    return 64;
  }
  try {
    const r = await ingestBear(deps.sql, source, linesOf(deps.stdin), { dataDir: deps.dataDir });
    deps.io.out(JSON.stringify({ ok: true, source, ...r }));
    return 0;
  } catch (e) {
    const error = e instanceof BearIngestError ? e.message : `${e instanceof Error ? e.name : 'Error'}: ${e instanceof Error ? e.message.slice(0, 200) : ''}`;
    deps.io.out(JSON.stringify({ ok: false, source, error }));
    return 1;
  }
}
