// `sbrain memory …` (M2; MEMORY.md §8.4, ARCHITECTURE.md §5.7): the owner's own view of the claim memory, and the CLI
// confirm path. A confirm here is an owner action on the CLI, so a directive takes effect at once (from Telegram it
// waits 24 h, SEC-11). Nothing here writes a claim except through the gate's confirm/reject functions.
//
//   sbrain memory list [--status <s>] [--kind <k>] [--all] [--limit <n>]   current claims, newest first
//   sbrain memory show <id>                                                 one claim with its evidence and history
//   sbrain memory search <query>                                            the agents' search (events and claims)
//   sbrain memory confirm <id>…  |  reject <id>…                            owner decisions (one tap each)
//   sbrain memory l0 [--domain <d>]                                         the directives in standing context
//   sbrain memory correct <id> <new text>                                   the owner's correction (M4, D-211)

import type { Sql } from '../core/db.js';
import { confirmClaims, correctClaim, l0Directives, rejectClaims } from '../gate/claims.js';
import type { GateDeps } from '../gate/gateway.js';
import { memoryGetClaim, memorySearch } from '../gate/memory.js';

export const MEMORY_USAGE = `usage: sbrain memory list [--status <status>] [--kind <kind>] [--all] [--limit <n>]
       sbrain memory show <claim id>
       sbrain memory search <query>
       sbrain memory confirm <claim id>…
       sbrain memory reject <claim id>…
       sbrain memory l0 [--domain <domain>]
       sbrain memory correct <claim id> <new text>`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function runMemory(argv: readonly string[], sql: Sql, gate: GateDeps, out: (l: string) => void,
  opts: { domain?: string } = {}): Promise<number> {
  const [sub, ...rest] = argv;
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const domain = flag('--domain') ?? opts.domain ?? 'synthetic';
  switch (sub) {
    case 'list': {
      const status = flag('--status') ?? null;
      const kind = flag('--kind') ?? null;
      const all = rest.includes('--all');
      const limit = Math.max(1, Math.min(500, Number(flag('--limit') ?? 50) || 50));
      const rows = await sql<{ id: string; kind: string; status: string; origin: string; clean_chain: boolean; text: string;
        at: Date; project: string | null }[]>`
        SELECT c.id::text, c.kind, c.status, c.origin, c.clean_chain, c.text, lower(c.recorded) AS at, p.name AS project
        FROM claims c LEFT JOIN entities p ON p.id = c.project_id
        WHERE (${all} OR upper_inf(c.recorded)) AND (${status}::text IS NULL OR c.status = ${status})
          AND (${kind}::text IS NULL OR c.kind = ${kind})
        ORDER BY lower(c.recorded) DESC LIMIT ${limit}`;
      for (const r of rows) {
        out(`${r.id}  ${r.at.toISOString().slice(0, 16)}  ${r.kind}/${r.status}/${r.origin}${r.clean_chain ? '' : ' (unclean)'}`
          + `${r.project ? ` [${r.project}]` : ''}  ${r.text.replace(/\s+/g, ' ').slice(0, 120)}`);
      }
      if (rows.length === 0) out('(no claims)');
      return 0;
    }
    case 'show': {
      const id = rest[0] ?? '';
      if (!UUID.test(id)) return usage(out);
      const [d] = await sql<{ domain: string }[]>`SELECT domain FROM claims WHERE id = ${id}`;
      const c = d ? await memoryGetClaim(sql, { domain: d.domain }, id) : null;
      if (!c) { out('not found'); return 1; }
      const history = await sql<{ from_status: string | null; to_status: string; actor: string; reason: string | null; at: Date }[]>`
        SELECT from_status, to_status, actor, reason, at FROM claim_transitions
        WHERE claim_id IN (SELECT id FROM claims WHERE lineage_id = (SELECT lineage_id FROM claims WHERE id = ${id}))
        ORDER BY at, id`;
      const [k] = await sql<{ corrections: number }[]>`
        SELECT corrections FROM claim_lineage_corrections WHERE lineage_id = (SELECT lineage_id FROM claims WHERE id = ${id})`;
      out(JSON.stringify({ ...c, corrections: k?.corrections ?? 0, history: history.map((h) => ({ ...h, at: h.at.toISOString() })) },
        null, 2));
      return 0;
    }
    case 'correct': {
      const [id = '', ...words] = rest;
      const text = words.join(' ').trim();
      if (!UUID.test(id) || text === '') return usage(out);
      const r = await correctClaim(sql, gate, { claimId: id, text, channel: 'cli' });
      if (!r.ok) { out(`not corrected: ${r.error}`); return 1; }
      out(`corrected ${id} → ${r.claimId} (confirmed, owner; ${r.corrections} correction${r.corrections === 1 ? '' : 's'} on this lineage)`);
      return 0;
    }
    case 'search': {
      const q = rest.join(' ').trim();
      if (q === '') return usage(out);
      for (const h of await memorySearch(sql, { domain }, q)) {
        out(`${h.type === 'claim' ? `claim ${h.kind}/${h.status}/${h.origin}` : `event ${h.source}`}  ${h.id}  ${h.occurred_at}  `
          + `${h.snippet.replace(/\s+/g, ' ').slice(0, 120)}`);
      }
      return 0;
    }
    case 'confirm':
    case 'reject': {
      const ids = rest.filter((x) => !x.startsWith('--'));
      if (ids.length === 0 || !ids.every((x) => UUID.test(x))) return usage(out);
      if (sub === 'confirm') {
        const r = await confirmClaims(sql, gate, { claimIds: ids, bulk: false, channel: 'cli' });
        for (const [from, to] of Object.entries(r.confirmed)) out(`confirmed ${from}${from === to ? '' : ` → ${to} (owner_confirmed)`}`);
        for (const s of r.skipped) out(`skipped ${s.id}: ${s.reason}`);
        return r.skipped.length === 0 ? 0 : 1;
      }
      const n = await rejectClaims(sql, gate, { claimIds: ids, channel: 'cli' });
      out(`rejected ${n} of ${ids.length}`);
      return n === ids.length ? 0 : 1;
    }
    case 'l0': {
      for (const d of await l0Directives(sql, { domain })) out(`${d.id}  ${d.text}`);
      return 0;
    }
    default:
      return usage(out);
  }
}

function usage(out: (l: string) => void): number {
  out(MEMORY_USAGE);
  return 64;
}
