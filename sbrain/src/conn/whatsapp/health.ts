// The WhatsApp link's health (D-369), read by `sbrain status` (ops/status.ts) and the alert monitor (ops/alerts.ts,
// alert 2): the sidecar's last state and since when, and when the owner's phone was last seen. Deterministic SQL over
// the connector's own cursors (conn/whatsapp/ingest.ts).

import type { Db } from '../../core/db.js';
import { PHONE_CURSOR, STATE_CURSOR, type StoredState } from './ingest.js';

export interface WhatsAppHealth {
  id: string;
  status: string;
  state: StoredState['state'] | null;
  detail: string | null;
  since: Date | null;
  expireAt: Date | null;
  phoneSeen: Date | null;
}

/** WhatsApp unlinks a companion after about 14 days without its phone online; alert 2 at 10 days [ASSUMPTION: the
 * 14-day rule as WhatsApp's help pages state it]. */
export const PHONE_ALERT_DAYS = 10;
/** A link down this long (connecting or disconnected) is alert 2; shorter drops are the sidecar's backoff at work. */
export const OFFLINE_ALERT_MS = 15 * 60_000;

export async function whatsappHealth(sql: Db): Promise<WhatsAppHealth[]> {
  const rows = await sql<{ id: string; status: string; state: string | null; since: Date | null; phone: string | null }[]>`
    SELECT s.id, s.status, st.value AS state, st.updated_at AS since, ph.value AS phone FROM sources s
    LEFT JOIN source_cursors st ON st.source_id = s.id AND st.cursor_key = ${STATE_CURSOR}
    LEFT JOIN source_cursors ph ON ph.source_id = s.id AND ph.cursor_key = ${PHONE_CURSOR}
    WHERE s.connector = 'whatsapp' ORDER BY s.id`;
  return rows.map((r) => {
    let st: StoredState | null = null;
    try {
      st = r.state === null ? null : JSON.parse(r.state) as StoredState;
    } catch { /* unreadable: shown as never ran */ }
    const phone = r.phone === null ? NaN : Number(r.phone);
    return { id: r.id, status: r.status, state: st?.state ?? null, detail: st?.detail ?? null, since: st ? r.since : null,
      expireAt: st?.expire_at ? new Date(st.expire_at) : null, phoneSeen: Number.isFinite(phone) ? new Date(phone * 1000) : null };
  });
}

/** What each unhealthy state tells the owner (alert 2 and the status line). */
export function healthProblem(h: WhatsAppHealth, now: Date): { key: string; what: string; why: string; recommend: string } | null {
  if (h.status !== 'active') return null;
  const mins = h.since ? Math.max(1, Math.round((now.getTime() - h.since.getTime()) / 60_000)) : 0;
  switch (h.state) {
    case 'unpaired':
    case 'logged_out':
      return { key: `whatsapp:${h.id}:unlinked`, what: `WhatsApp ${h.id} is not linked${h.state === 'logged_out' ? ' (logged out)' : ''}`,
        why: 'its messages are not read', recommend: 'sudo sbrain whatsapp login on the VPS, then scan the code' };
    case 'wrong_account':
      return { key: `whatsapp:${h.id}:account`, what: `WhatsApp ${h.id} is linked to another number`,
        why: 'the connector refuses it', recommend: 'sbrain whatsapp status; sbrain source add with the right --account' };
    case 'temp_ban':
      return { key: `whatsapp:${h.id}:ban`, what: `WhatsApp temporarily banned the account${h.expireAt ? ` until ${h.expireAt.toISOString().slice(0, 16)}Z` : ''}`,
        why: 'WhatsApp refused the companion; the connector waits it out', recommend: 'leave it; check the phone app' };
    case 'outdated':
      return { key: `whatsapp:${h.id}:outdated`, what: 'WhatsApp refuses this whatsmeow version (client outdated)',
        why: 'no WhatsApp message is read', recommend: 'bump whatsmeow in sbrain/sidecars/whatsapp/go.mod, deploy' };
    case 'replaced':
      return { key: `whatsapp:${h.id}:replaced`, what: `Another client took over WhatsApp ${h.id}'s session`,
        why: 'two processes share the device store', recommend: 'stop the other sbrain conn or serve; sbrain status' };
    case 'connecting':
    case 'disconnected':
      if (h.since && now.getTime() - h.since.getTime() >= OFFLINE_ALERT_MS) {
        return { key: `whatsapp:${h.id}:offline`, what: `WhatsApp ${h.id} offline for ${mins} min`,
          why: 'new WhatsApp messages are not coming in', recommend: 'sbrain whatsapp status; journalctl -u sbrain' };
      }
      return null;
    default:
      return null;
  }
}

/** The phone not seen for PHONE_ALERT_DAYS while the link is up: open WhatsApp on it before the companion is unlinked. */
export function phoneProblem(h: WhatsAppHealth, now: Date): { key: string; what: string; why: string; recommend: string } | null {
  if (h.status !== 'active' || h.phoneSeen === null || (h.state !== 'connected' && h.state !== 'disconnected' && h.state !== 'connecting')) return null;
  const days = Math.floor((now.getTime() - h.phoneSeen.getTime()) / 86_400_000);
  if (days < PHONE_ALERT_DAYS) return null;
  return { key: `whatsapp:${h.id}:phone`, what: `WhatsApp: your phone was last seen ${days} days ago`,
    why: 'WhatsApp unlinks sbrain after about 14 days without the phone online', recommend: 'open WhatsApp on your phone' };
}
