// `sbrain brief [--send]` (M3, issue #28): today's daily brief in the terminal. Without --send it prints the stored
// brief, or a preview of what one built now would say (nothing is stored). With --send it builds today's brief (once
// per owner-local date) and hands it to the notifier; a running `sbrain serve` delivers it within a second (this
// process holds no Telegram bot, so the notification row waits, due, for serve's delivery tick).

import type { Sql } from '../core/db.js';
import type { Now } from '../core/clock.js';
import type { GateDeps } from '../gate/gateway.js';
import type { HeadroomConfig } from '../llmproxy/headroom.js';
import { briefNow, renderBrief, selectBrief } from '../orch/brief.js';
import { toCheckAtHead } from '../orch/knowledge.js';
import { loadAttention } from '../orch/notifier.js';

export const BRIEF_USAGE = 'usage: sbrain brief [--send]';

/** `lanes`: the instance's lanes (D-295); absent, the observed ones. `knowledgeDir`: the "To check" section (D-346). */
export async function runBrief(argv: readonly string[], sql: Sql, gate: GateDeps, now: Now, out: (line: string) => void,
  lanes: HeadroomConfig | null = null, knowledgeDir: string | null = null): Promise<number> {
  const send = argv.includes('--send');
  if (argv.some((a) => a !== '--send')) {
    out(BRIEF_USAGE);
    return 64;
  }
  if (send) {
    const r = await briefNow({ sql, gate, now, notifier: { deliver: async () => ({ status: 'unavailable' }) }, lanes,
      ...(knowledgeDir ? { knowledgeDir } : {}) });
    out(r.text);
    out('');
    out(`brief ${r.id} ${r.created ? 'built' : 'already built today'}; ${r.delivered ? 'delivered' : 'sbrain serve delivers it'}`);
    return 0;
  }
  const a = await loadAttention(sql, gate.timeZone);
  const t = now();
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: a.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
  const [stored] = await sql<{ card_text: string }[]>`SELECT card_text FROM briefs WHERE local_date = ${date}::date`;
  if (stored) {
    out(stored.card_text);
    return 0;
  }
  // A preview: the same selection and wording, read-only (nothing is marked as listed).
  const [prev] = await sql<{ built_at: Date; created_at: Date }[]>`
    SELECT built_at, created_at FROM briefs WHERE local_date < ${date}::date ORDER BY local_date DESC LIMIT 1`;
  const [db] = await sql<{ now: Date }[]>`SELECT now() AS now`;
  const content = await selectBrief(sql, { date, timeZone: a.timeZone, now: t, since: prev?.built_at ?? new Date(t.getTime() - 86_400_000),
    sinceDb: prev?.created_at ?? new Date((db?.now ?? t).getTime() - 86_400_000), lanes,
    toCheck: await toCheckAtHead(knowledgeDir) });
  out(renderBrief(content).text);
  out('');
  out('(preview: not stored; sbrain brief --send builds and delivers it)');
  return 0;
}
