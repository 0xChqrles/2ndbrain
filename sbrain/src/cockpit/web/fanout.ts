// Push fan-out for the web cockpit (D-204). The notifier (src/orch/notifier.ts) still decides what reaches the owner
// and when; this only adds a second surface to the delivery it already decided:
//
//   Telegram delivered the row       → a push to every paired device's subscription too (best effort; a push
//                                       failure never fails the delivery)
//   no Telegram configured           → the push is the delivery: sent to at least one device → the row is delivered
//   already delivered / skipped      → nothing is pushed
//
// A push carries a title, a short line and a cockpit path; the card itself is read and decided in the cockpit or
// in Telegram, bound to its rendered hash as always. 404/410 from the push service delete the subscription.

import type { Db, Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import type { NotificationToDeliver, Notifier, NotifierResult } from '../../orch/ports.js';
import type { PushMessage, PushSender } from './push.js';

/** Sends one message to every subscription of a live device; returns how many push services accepted it. */
export async function pushAll(sql: Sql, sender: PushSender, msg: PushMessage, opts: { urgency?: 'normal' | 'high'; now?: Date } = {})
  : Promise<number> {
  const subs = await sql<{ id: string; endpoint: string; p256dh: string; auth: string }[]>`
    SELECT s.id, s.endpoint, s.p256dh, s.auth FROM web_push_subscriptions s JOIN web_devices d ON d.id = s.device_id
    WHERE d.revoked_at IS NULL ORDER BY s.created_at`;
  let sent = 0;
  for (const s of subs) {
    const r = await sender.send(s, msg, opts.urgency ? { urgency: opts.urgency } : {});
    if (r === 'sent') {
      sent++;
      await sql`UPDATE web_push_subscriptions SET last_ok_at = ${opts.now ?? new Date()}, failures = 0 WHERE id = ${s.id}`;
    } else if (r === 'gone') {
      await sql`DELETE FROM web_push_subscriptions WHERE id = ${s.id}`;
    } else {
      await sql`UPDATE web_push_subscriptions SET failures = failures + 1 WHERE id = ${s.id}`;
    }
  }
  return sent;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What a push says for a notification row (its card's first line, or the plain body), or null for nothing. */
export async function pushMessageFor(sql: Db, n: NotificationToDeliver): Promise<PushMessage | null> {
  const [row] = await sql<{ kind: string; tier: string; what: string | null; body_what: string | null; proposal_id: string | null }[]>`
    SELECT n.kind, n.tier, p.what, n.body->>'what' AS body_what, n.proposal_id
    FROM notifications n LEFT JOIN proposals p ON p.id = n.proposal_id WHERE n.id = ${n.id}`;
  if (!row) return null;
  if (row.kind === 'proposal' && row.proposal_id) {
    return { title: row.tier === 'interrupt' ? 'Needs you now' : 'Decision', body: clip(row.what ?? 'A card waits', 160),
      url: `/card/${row.proposal_id}`, tag: `card-${row.proposal_id}` };
  }
  if (row.kind === 'recap' || row.kind === 'claim') return { title: 'Recap', body: 'A conversation recap waits for your taps.', url: '/', tag: n.id };
  if (row.kind === 'brief') return { title: 'Daily brief', body: clip(row.body_what ?? 'Your brief is ready.', 160), url: '/', tag: 'brief' };
  return { title: 'sbrain', body: clip(row.body_what ?? 'Something needs a look.', 160), url: '/', tag: n.id };
}

/** The notifier serve hands orch: Telegram first (when configured), then web push. */
export function webPushNotifier(o: { sql: Sql; telegram: Notifier | null; push: PushSender | null; now: () => Date; log?: Logger }): Notifier {
  return {
    async deliver(n): Promise<NotifierResult> {
      const r: NotifierResult = o.telegram ? await o.telegram.deliver(n) : { status: 'unavailable' };
      if (!o.push || (r.status !== 'sent' && r.status !== 'unavailable')) return r;
      try {
        const msg = await pushMessageFor(o.sql, n);
        if (!msg) return r;
        const sent = await pushAll(o.sql, o.push, msg, { urgency: n.tier === 'interrupt' ? 'high' : 'normal', now: o.now() });
        if (r.status === 'unavailable' && sent > 0) {
          // The push was the delivery (no Telegram): record it, like the cockpit records a Telegram send.
          const rows = await o.sql`UPDATE notifications SET delivered_at = ${o.now()} WHERE id = ${n.id} AND delivered_at IS NULL RETURNING id`;
          return rows.length === 1 ? { status: 'sent' } : { status: 'already_delivered' };
        }
      } catch (err) {
        o.log?.warn('push failed', { notification: n.id, error: err instanceof Error ? err.name : 'Error' });
      }
      return r;
    },
  };
}
