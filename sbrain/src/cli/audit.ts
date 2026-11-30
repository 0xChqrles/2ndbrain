// `sbrain audit verify|head` (SECURITY.md §9.12; issue #20). Prints one JSON object on stdout.
//
//   sbrain audit verify [--anchor <seq>:<hash>]   exit 0 when the chain verifies, 1 when it is broken
//   sbrain audit head [--as-of <ISO 8601>]        the head {seq, hash, at} to anchor off-box (daily)

import type { Sql } from '../core/db.js';
import { auditHead, verifyAuditChain } from '../gate/audit.js';

export const AUDIT_USAGE = `usage: sbrain audit verify [--anchor <seq>:<sha256 hex>]
       sbrain audit head [--as-of <ISO 8601 time>]`;

export const EXIT_BROKEN = 1;
export const EXIT_USAGE = 64;

export async function runAudit(argv: readonly string[], sql: Sql, out: (line: string) => void): Promise<number> {
  const [sub, flag, value, ...rest] = argv;
  if (rest.length > 0 || (flag !== undefined && value === undefined)) return usage(out);
  switch (sub) {
    case 'verify': {
      let anchor: { seq: number; hash: string } | undefined;
      if (flag !== undefined) {
        const m = flag === '--anchor' ? /^(\d{1,15}):([0-9a-fA-F]{64})$/.exec(value ?? '') : null;
        if (!m) return usage(out);
        anchor = { seq: Number(m[1]), hash: (m[2] ?? '').toLowerCase() };
      }
      const r = await verifyAuditChain(sql, anchor ? { anchor } : {});
      out(JSON.stringify(r));
      return r.ok ? 0 : EXIT_BROKEN;
    }
    case 'head': {
      let asOf: Date | undefined;
      if (flag !== undefined) {
        asOf = flag === '--as-of' ? new Date(value ?? '') : new Date(Number.NaN);
        if (Number.isNaN(asOf.getTime())) return usage(out);
      }
      out(JSON.stringify(await auditHead(sql, asOf)));
      return 0;
    }
    default:
      return usage(out);
  }
}

function usage(out: (line: string) => void): number {
  out(JSON.stringify({ error: 'usage', usage: AUDIT_USAGE }));
  return EXIT_USAGE;
}
