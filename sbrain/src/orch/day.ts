// Owner-local experience (D-387). Events stay in Postgres. Journal entries only change
// visibility, so memory_search and memory_get can still recover older evidence.
import type { Db } from '../core/db.js';
import { addDays, localParts, zonedTime } from './deadline.js';
import { locationSpan, locationText } from './location.js';
import { splitSections } from './knowledge.js';

export function localDate(at: Date, timeZone: string): string {
  const { y, m, d } = localParts(at, timeZone);
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function shiftDay(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

export function dayBounds(day: string, zone: string) {
  const civil = { y: Number(day.slice(0, 4)), m: Number(day.slice(5, 7)), d: Number(day.slice(8)) };
  return { from: zonedTime(civil, 0, 0, zone), to: zonedTime(addDays(civil, 1), 0, 0, zone) };
}

export interface Experience {
  id: string;
  at: Date;
  source: string;
  conversation: string | null;
  author: string | null;
  authorId?: string | null;
  text: string;
  thread: string | null;
}

/** One chronological record across channels. The archival import has its own absorb pass.
 * Inbound readers get existing gists of other conversations where available. Owner turns
 * and sleep get the original text. Context never counts as a new inbound activation. */
export async function experiences(sql: Db, day: string, zone: string, opts: {
  until?: Date; compact?: boolean; excludeThread?: string | null; ownerDialogue?: boolean;
} = {}): Promise<Experience[]> {
  const { from, to } = dayBounds(day, zone);
  const rows = await sql<Experience[]>`
    SELECT * FROM (
      SELECT e.id::text, e.occurred_at AS at, s.connector AS source, e.author_id::text AS "authorId",
        coalesce(n.result->'conversation'->>'title', e.thread_key) AS conversation,
        CASE WHEN e.origin = 'owner' THEN 'owner' WHEN e.origin = 'owner_approved' THEN 'assistant'
          ELSE coalesce(a.name, n.result->>'author_name') END AS author,
        CASE WHEN ${opts.compact === true} AND e.direction='in'
          THEN coalesce(nullif(q.result->'output'->>'gist',''), e.text) ELSE e.text END AS text,
        e.thread_key AS thread
      FROM events e JOIN sources s ON s.id=e.source_id
      JOIN event_stages r ON r.event_id=e.id AND r.stage='route'
      LEFT JOIN event_stages n ON n.event_id=e.id AND n.stage='normalize'
      LEFT JOIN event_stages q ON q.event_id=e.id AND q.stage='qread'
      LEFT JOIN entities a ON a.id=e.author_id
      WHERE e.occurred_at >= ${from} AND e.occurred_at < ${to} AND e.occurred_at >= s.activated_at
        AND e.erased_at IS NULL AND e.text IS NOT NULL AND e.text <> ''
        AND (r.result->>'next' IN ('qread','edited','calendar','location','own_echo','owner_outbound')
          OR (s.connector='bear' AND r.result->>'next'='absorb'))
        AND (${opts.excludeThread ?? null}::text IS NULL OR e.thread_key IS DISTINCT FROM ${opts.excludeThread ?? null})
        AND NOT EXISTS (SELECT 1 FROM events v WHERE v.source_id=e.source_id AND v.object_key=e.object_key
          AND v.object_version>e.object_version AND v.occurred_at<=${opts.until ?? to})
      UNION ALL
      SELECT m.id::text, m.at, 'sbrain', NULL, t.agent_id, m.author, m.text, m.thread_id::text
      FROM messages m JOIN threads t ON t.id=m.thread_id
      WHERE ${opts.ownerDialogue === true} AND m.at >= ${from} AND m.at < ${to}
    ) stream WHERE at <= ${opts.until ?? to} ORDER BY at, id`;
  // D-386: expose the day's stays and moves, never a stream of individual phone fixes.
  // The latest record identifies this version of each source's timeline.
  const fixes = rows.filter((x) => x.source === 'owntracks');
  if (!fixes.length) return rows;
  const until = opts.until ?? to;
  const result = rows.filter((x) => x.source !== 'owntracks');
  for (const span of await locationSpan(sql, from, until, until)) {
    const last = fixes.findLast((x) => x.thread === `owntracks:${span.account}`);
    if (last) result.push({ ...last, text: locationText(span, { timeZone: zone, now: until, to }).join('\n') });
  }
  return result.sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id));
}

export const JOURNAL = /^journal\/\d{4}\/(\d{4}-\d\d-\d\d)\.md$/;

/** Machine-written headings are also memory_get section addresses. Archive by omission
 * from fresh context only. A resolved entry supersedes the older evidence it closes. */
export function activeJournal(files: ReadonlyMap<string, string>, today: string) {
  const rows: { id: string; text: string }[] = [];
  const closed = new Set<string>();
  for (const [path, body] of [...files].filter(([p]) => JOURNAL.test(p)).sort(([a], [b]) => b.localeCompare(a))) {
    const date = JOURNAL.exec(path)?.[1];
    if (!date || date >= today) continue;
    for (const s of splitSections(body)) {
      const match = /^(observation|situation|pattern|summary) through (\d{4}-\d\d-\d\d|archive|open)$/.exec(s.heading ?? '');
      if (!match) continue;
      for (const ref of / · closes ([a-f0-9 -]+?)(?= · state \{|$)/.exec(s.text)?.[1]?.split(' ') ?? []) closed.add(ref);
      const evidence = / · evidence ([a-f0-9-]+)/.exec(s.text)?.[1];
      if (!evidence || (match[1] === 'situation' && closed.has(evidence))) continue;
      const id = `${path}#${s.section}`;
      if (match[2] !== 'open' && (match[2] === 'archive' || (match[2] ?? '') < today)) continue;
      rows.push({ id, text: `${date} · ${s.text}` });
    }
  }
  return rows.reverse();
}

/** Differences go in the live tail, leaving the frozen pack and resumed prefix untouched. */
export function experienceBlock(rows: readonly Experience[], zone: string) {
  if (!rows.length) return '';
  return [`<today zone="${zone}">`, 'Observations from other sources, in order. Use memory_get on an id for the original.',
    ...rows.map(({ thread: _thread, ...row }) => JSON.stringify(row)), '</today>'].join('\n');
}
