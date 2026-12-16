// D-422. What the Knowledge reader may see, fixed once per reading: a date, a snapshot and a source scope that every
// lookup shares. The retrieval is the agents' own (gate/state.ts situationAt); this file only turns it into numbered
// passages. Labels are in French like the rest of the conversation.
import type { Db } from '../../../core/db.js';
import { moment, situationAt, type MemoryRecordState, type Situation, type StateRecord, recordStates } from '../../../gate/state.js';
import type { MemoryScope } from '../../../gate/memory.js';
import { localDate } from '../../../orch/day.js';
import { splitSections } from '../../../orch/knowledge.js';
import { recordUrl, type Passage } from './ask.js';

export interface View {
  about: string;
  situation: Situation;
  /** Consolidated entries, beliefs and commitments. */
  state: Passage[];
  /** Promises read in single messages: dated by them, what came of them unknown. */
  promises: Passage[];
  /** Records by conversation, the best match first, each conversation oldest first. */
  records: Passage[];
}

export interface Evidence {
  /** The reading's own moment and snapshot, as the model sees them. */
  at: string;
  snapshot: string | null;
  zone: string;
  /** Null: `at` is not a date. A date past the reading's own is brought back to it. */
  view(about: string, at: string | null, seeds: readonly string[]): Promise<View | null>;
  /** Leaves out file passages that rest on erased, later or out-of-scope records. */
  screen(passages: readonly Passage[]): Promise<Passage[]>;
  /** Why a record could or could not be seen, for the trace. */
  states(ids: readonly string[]): Promise<Map<string, MemoryRecordState>>;
}

export interface EvidenceOptions {
  at: Date;
  known?: Date | null;
  sources?: readonly string[] | null;
  ownerOnly?: boolean;
  zone: string;
  /** Null: the owner, everything. */
  scope?: MemoryScope;
  /** The pinned files. */
  files: ReadonlyMap<string, string>;
}

const PART = 4_000;
/** A long record becomes several passages on the same record: its last paragraph can carry the condition. */
function parts(text: string): string[] {
  if (text.length <= PART) return [text];
  const out: string[] = [];
  let cur = '';
  for (const piece of text.split(/(?<=\n)|(?<=[.!?] )/)) {
    if (cur && cur.length + piece.length > PART) { out.push(cur); cur = ''; }
    cur += piece;
    while (cur.length > PART) { out.push(cur.slice(0, PART)); cur = cur.slice(PART); }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

export function snapshotEvidence(sql: Db, o: EvidenceOptions): Evidence {
  const files = [...o.files].flatMap(([path, body]) => splitSections(body).map((s) => ({ path, ...s })));
  const base = { at: o.at, known: o.known ?? null, sources: o.sources ?? null, ownerOnly: o.ownerOnly === true, scope: o.scope ?? null };
  const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: o.zone, dateStyle: 'short', timeStyle: 'short' });
  const stamp = (d: Date): string => clock.format(d);
  const day = (d: Date): string => localDate(d, o.zone);

  const record = (x: StateRecord, shared: ReadonlySet<string>): Passage[] => {
    const who = [x.author ?? 'auteur inconnu', x.author && shared.has(x.author) ? x.profile ?? 'compte sans fiche' : null,
      x.origin === 'owner' ? null : x.origin].filter(Boolean).join(', ');
    const label = [x.source, x.title ?? `fil ${x.conversation.slice(-12)}`, stamp(x.at), who,
      x.edited ? 'message modifié' : null,
      x.learned.getTime() - x.at.getTime() > 86_400_000 ? `reçu le ${day(x.learned)}` : null].filter(Boolean).join(' · ');
    const texts = parts(x.text);
    return texts.map((text, i) => ({ label: texts.length > 1 ? `${label} · partie ${i + 1}/${texts.length}` : label,
      href: recordUrl(x.id), text, records: [x.id], day: day(x.at), conversation: `${x.source} ${x.conversation}`, found: x.why !== 'around' }));
  };

  const toView = (about: string, s: Situation): View => {
    const all = s.exchanges.flatMap((e) => e.records);
    const days = new Map(all.map((x) => [x.id, day(x.at)]));
    // A name two accounts share, or that a second profile answers to, is shown with the profile that binds the account.
    const accounts = new Map<string, Set<string>>();
    for (const x of all) if (x.author && x.authorId) accounts.set(x.author, (accounts.get(x.author) ?? new Set()).add(x.authorId));
    const shared = new Set([...accounts].filter(([, ids]) => ids.size > 1).map(([n]) => n));
    for (const x of s.subjects) if (x.ambiguous) { shared.add(x.title); for (const a of x.aliases) shared.add(a); }
    const latest = (ids: readonly string[], fallback: string): string => ids.map((i) => days.get(i)).filter((d) => d !== undefined).sort().at(-1) ?? fallback;
    const state: Passage[] = s.entries.map((e) => ({
      label: ['Suivi', e.day, e.mark?.nature ?? e.kind,
        e.status === 'closed' ? `clos le ${e.closedBy!.day}` : e.status === 'open' ? 'ouvert' : 'noté',
        e.mark?.by ? `par ${e.mark.by}` : null, e.mark?.about ? `à propos de ${e.mark.about}` : null,
        e.mark?.waits ? `attend : ${e.mark.waits}` : null, e.mark?.against?.length ? 'contredit par un autre message' : null,
        e.changed.length ? 'message d’origine modifié depuis' : null, e.missing.length ? 'message d’origine absent' : null,
        e.since.length ? `${e.since.length} message(s) plus récent(s) dans ce fil` : null].filter(Boolean).join(' · '),
      href: `/knowledge/doc?path=${encodeURIComponent(e.id.split('#')[0]!)}&section=${e.id.split('#')[1]}#s${e.id.split('#')[1]}`,
      text: e.text, records: e.evidence, day: latest(e.evidence, e.day) }));
    state.push(...s.claims.map((c): Passage => ({ label: ['Mémoire', c.kind, c.status, `depuis le ${day(c.since)}`, c.past ? 'remplacé depuis' : null]
      .filter(Boolean).join(' · '), href: recordUrl(c.id), text: c.text, records: c.evidence.length ? c.evidence : [c.id], day: latest(c.evidence, day(c.since)) })));
    // One message's promise, as an extractor read it that day. Shown as that and nothing more: never as today's state.
    const promises = s.commitments.map((k): Passage => ({ label: [`Promesse relevée dans un message du ${day(k.said)}`,
      k.side === 'me' ? 'par le propriétaire' : `par ${k.counterparty ?? 'quelqu’un'}`,
      k.due ? `prévue pour le ${day(k.due)}` : null,
      k.status === 'done' ? 'faite' : k.status === 'dropped' ? 'abandonnée' : 'suite inconnue'].filter(Boolean).join(' · '),
      href: recordUrl(k.event ?? k.id), text: k.text, records: [k.event ?? k.id], day: day(k.said) }));
    return { about, situation: s, state, promises, records: s.exchanges.flatMap((e) => e.records.flatMap((x) => record(x, shared))) };
  };

  return {
    at: stamp(o.at), snapshot: o.known ? stamp(o.known) : null, zone: o.zone,
    async view(about, at, seeds) {
      const asked = at === null ? o.at : await moment(sql, at, o.zone);
      if (!asked) return null;
      const s = await situationAt(sql, { ...base, about, at: new Date(Math.min(asked.getTime(), o.at.getTime())), seeds, files });
      return toView(about, s);
    },
    async screen(passages) {
      const st = await recordStates(sql, { ...base, about: '' }, passages.flatMap((p) => p.records ?? []));
      return passages.flatMap((p) => {
        const mine = (p.records ?? []).map((id) => st.get(id));
        if (mine.some((x) => x && x.state !== 'ok' && x.state !== 'edited')) return [];
        const last = mine.map((x) => x?.at.getTime()).filter((t) => t !== undefined).sort((a, b) => b - a)[0];
        return [{ ...p, ...(last === undefined ? {} : { day: day(new Date(last)) }),
          ...(mine.some((x) => x?.state === 'edited') ? { label: p.label + ' · message d’origine modifié depuis' } : {}) }];
      });
    },
    states: (ids) => recordStates(sql, { ...base, about: '' }, ids),
  };
}
