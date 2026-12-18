// `sbrain context <project> [--out <file>] [--json]`: the project context (orch/context.ts, D-437), what a session on
// the project should know before its first question. Prints it; --out writes it to a file instead (a temporary file
// renamed over it, so a session that reads it never sees half of one); --json prints {project, hash, commit,
// repo_head, items, bytes} after writing it, or with the text when there is no --out. Read-only. Under a halt it
// prints nothing and exits 75: a session must not start then.

import { rename, writeFile } from 'node:fs/promises';
import type { Sql } from '../core/db.js';
import { sentinelPresent } from '../halt/sentinel.js';
import { buildProjectContext, UnknownProject } from '../orch/context.js';

export const CONTEXT_USAGE = `usage: sbrain context <project> [--out <file>] [--json]
  what a session on the project should know before its first question: the owner's essentials and priorities, the
  project's memory, its repository's docs, the people involved, its commitments, decisions and open questions, the
  latest messages about it and what recent sessions on it did (D-437). --out writes it to <file>; --json prints its
  hash, commit and items (and the text, without --out)`;

export interface ContextIo {
  out: (text: string) => void;
  err: (line: string) => void;
  knowledgeDir: string | null;
  mirrorsDir: string | null;
  timeZone: string;
  now: () => Date;
  haltSentinel: string;
}

export async function runContext(argv: readonly string[], sql: Sql, io: ContextIo): Promise<number> {
  let out: string | null = null;
  let json = false;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--out') {
      const v = argv[++i];
      if (v === undefined || v === '') {
        io.err('--out needs a file');
        return 64;
      }
      out = v;
    } else if (a === '--json') json = true;
    else if (a.startsWith('-')) {
      io.err(`unknown option ${a}\n${CONTEXT_USAGE}`);
      return 64;
    } else positional.push(a);
  }
  if (positional.length !== 1) {
    io.err(CONTEXT_USAGE);
    return 64;
  }
  if (sentinelPresent(io.haltSentinel)) {
    io.err('halted: no context is built (sbrain resume --confirm)');
    return 75;
  }
  let c;
  try {
    c = await buildProjectContext({ sql, knowledgeDir: io.knowledgeDir, mirrorsDir: io.mirrorsDir, now: io.now(), timeZone: io.timeZone },
      positional[0] ?? '');
  } catch (err) {
    if (err instanceof UnknownProject) {
      io.err(err.message);
      return 1;
    }
    throw err;
  }
  if (out !== null) {
    const tmp = `${out}.${process.pid}.tmp`;
    await writeFile(tmp, `${c.text}\n`);
    await rename(tmp, out);
  }
  const bytes = Buffer.byteLength(c.text);
  if (json) {
    io.out(`${JSON.stringify({ project: c.project, hash: c.hash, commit: c.commit, repo_head: c.repoHead, bytes, items: c.items,
      ...(out === null ? { text: c.text } : { file: out }) })}\n`);
  } else if (out === null) io.out(`${c.text}\n`);
  else io.err(`context of ${c.project}: ${bytes} bytes, sha256 ${c.hash.slice(0, 12)}, written to ${out}`);
  return 0;
}
