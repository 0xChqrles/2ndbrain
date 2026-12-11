// `sbrain location [today|yesterday|<YYYY-MM-DD>] [--days <n>]` (D-386): where the owner was, day by day, in the owner's
// time zone: stays, moves and region transitions from the location sources (orch/location.ts). Read-only, no model.

import type { Db } from '../core/db.js';
import { localDay } from '../orch/calendar.js';
import { locationSpan, locationText } from '../orch/location.js';

export const LOCATION_USAGE = `usage: sbrain location [today|yesterday|<YYYY-MM-DD>] [--days <n>]
  Where you were (the OwnTracks location sources, D-385): each day's stays (one place for 10 minutes or more, named by
  the phone's region when there is one) and moves between them, and the regions entered and left, in your time zone.
  --days n: the n days ending with that day (default 1).`;

export async function runLocation(argv: readonly string[], deps: { sql: Db; timeZone: string; now: () => Date;
  io: { out: (l: string) => void; err: (l: string) => void } }): Promise<number> {
  const di = argv.indexOf('--days');
  const days = di >= 0 ? Number(argv[di + 1]) : 1;
  const rest = argv.filter((_a, i) => di < 0 || (i !== di && i !== di + 1));
  const which = rest[0] ?? 'today';
  if (rest.length > 1 || !Number.isInteger(days) || days < 1 || !/^(today|yesterday|\d{4}-\d{2}-\d{2})$/.test(which)
    || (/^\d/.test(which) && Number.isNaN(new Date(`${which}T12:00:00Z`).getTime()))) {
    deps.io.err(LOCATION_USAGE);
    return 64;
  }
  const { timeZone } = deps;
  const now = deps.now();
  const base = /^\d/.test(which) ? new Date(`${which}T12:00:00Z`) : now;
  const last = localDay(base, timeZone, which === 'yesterday' ? -1 : 0);
  for (let d = days - 1; d >= 0; d--) {
    const day = localDay(last.from, timeZone, -d);
    const label = new Intl.DateTimeFormat('fr-FR', { timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(day.from);
    deps.io.out(`${label} (${timeZone})`);
    if (day.from >= now) {
      deps.io.out('  not yet');
      continue;
    }
    const sources = await locationSpan(deps.sql, day.from, day.to, now);
    if (sources.length === 0) {
      deps.io.out('  no location source (sbrain source add location --connector owntracks --account <user>/<device> --domain personal)');
      continue;
    }
    for (const s of sources) {
      if (sources.length > 1) deps.io.out(`  ${s.source} (${s.account})`);
      for (const l of locationText(s, { timeZone, to: day.to, now })) deps.io.out(`${sources.length > 1 ? '    ' : '  '}${l}`);
    }
  }
  return 0;
}
