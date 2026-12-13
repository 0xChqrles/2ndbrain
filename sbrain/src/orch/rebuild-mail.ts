// D-403. A view of already routed Gmail history for the offline rebuild.
// Original text, labels, live routing, search and non-mail replay stay intact.
import type { RecordRow } from './rebuild-history.js';

export type MailSelection = 'all' | 'selective' | 'correspondence';
const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const access = [
  /\b(verification|security|confirmation|authentication|pass|access) code\b/,
  /\b(one.time (pass(word|code)|code|pin)|sign.in (code|link)|login (code|link)|magic link|otp)\b/,
  /\b(password reset|reset (your )?password|reinitialis\w* (votre |le )?mot de passe|lien de connexion)\b/,
  /\bcode (de |d.)(connexion|confirmation|validation|verification|securite|authentification|acces)\b/,
  /\b(verify|confirm|activate|validate) (your )?(e.?mail|account|address)\b/,
  /\b(verifie|confirme|active|valide)[rz] (votre |l.)(adresse|compte|e.?mail)\b/,
];
const records = [
  /\b(boarding pass|e.?ticket|your (flight|trip|itinerary|booking|reservation|train|stay|ticket|appointment))\b/,
  /\b(booking|flight|appointment|reservation|travel|hotel) (confirmed|confirmation|cancelled|details|itinerary|receipt|reminder)\b/,
  /\b(votre|vos) (vols?|trains?|billets?|voyages?|reservations?|sejour|trajet|rendez.vous|rdv)\b/,
  /\bconfirmation (du |de |de votre )(vol|billet|voyage|trajet|reservation|rendez.vous|rdv)\b/,
  /\b(carte d.embarquement|rendez.vous (confirme|du|avec|annule)|itineraire|convocation|attestation|bail|contrat|contract)\b/,
  /\b(employment offer|job offer|entretien d.embauche|job interview|calendar invitation|invitation (a|to|pour))\b/,
];
const robot = /no[._-]?reply|do[._-]?not[._-]?reply|ne[._-]?pas[._-]?repondre|newsletters?|notifications?|mailer.daemon|automated|^alerts?$|norepondre|no[._-]?response/i;
const bulk = /\b(unsubscribe|se desinscrire|me desinscrire|desabonner|ne plus recevoir|view (this )?(email )?in (your )?browser|voir dans le navigateur)\b/;
const threadKey = (r: RecordRow) => JSON.stringify([r.source, r.thread]);

export function selectMail(rows: RecordRow[], mode: MailSelection) {
  const counts: Record<string, number> = {};
  if (mode === 'all') return { records: rows, counts };
  const threads = new Set(rows.filter((r) => r.connector === 'gmail' && r.direction === 'out' && r.thread).map(threadKey));
  function classify(r: RecordRow) {
    if (r.direction === 'out') return 'sent';
    const title = fold(r.title ?? '');
    const labels = r.mailLabels ?? [];
    const automated = robot.test((r.mailSender ?? '').split('@')[0]!) || labels.includes('CATEGORY_UPDATES')
      || labels.includes('CATEGORY_FORUMS') || r.kind === 'email_list';
    const body = fold(r.text);
    if (access.some((pattern) => pattern.test(title) || (automated && pattern.test(body)))) return 'authentication';
    if (threads.has(threadKey(r))) return 'correspondence';
    if (labels.includes('STARRED')) return 'starred';
    if (mode === 'selective' && records.some((pattern) => pattern.test(title))) return 'record';
    if (automated || bulk.test(body)) return 'automated';
    return 'direct';
  }
  const selected = rows.filter((r) => {
    if (r.connector !== 'gmail') return true;
    const why = classify(r);
    counts[why] = (counts[why] ?? 0) + 1;
    return why !== 'authentication' && why !== 'automated';
  });
  return { records: selected, counts };
}
