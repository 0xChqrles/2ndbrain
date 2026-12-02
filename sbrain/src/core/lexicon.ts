// EN/FR commitment lexicon (SECURITY.md §9.4 containment call site (a), ROADMAP.md §15.1 step 7). Pure code, no
// model: finds the parts of a draft where the owner would promise something, and flags each one whose content
// words don't come from the ContentSpec's `commitments[]` (or the thread being answered).
//
// A commitment scope starts at a trigger ("I'll", "we will", "je vais", "j'enverrai", …) and runs to the end of
// the sentence, so "I'll support it by Friday and update the docs" is checked as one scope and "update the docs"
// can't hide behind a conjunction. Weak triggers ("I can", "on peut") count only when the scope also carries a
// deadline word ("by", "tomorrow", "d'ici", a weekday). Words that carry no deliverable (pronouns, auxiliaries,
// dates, "send", "ready", "keep you posted", and hedges like "if", "assuming", "you mean" that only qualify a mapped
// promise: the M0 live run flagged "…by Friday, assuming it's the priority strategy") are ignored. It errs on the side of flagging: a flag costs one Writer
// retry or the CoS's plain draft, a missed promise costs the owner a commitment they never made.

/** One flagged commitment scope: the text from the trigger to the end of its sentence, and the unmapped words. */
export interface CommitmentFlag {
  scope: string;
  unmapped: string[];
}

export interface CommitmentAllowance {
  /** ContentSpec `commitments[].what`. */
  commitments: readonly string[];
  /** Text of the thread being answered (the ask), whose words may be echoed in a mapped promise. */
  context: readonly string[];
}

const STRONG_TRIGGERS: readonly RegExp[] = [
  /\bi(?:'ll| will| shall| am going to|'m going to|m going to| promise| commit)\b/,
  /\bwe(?:'ll| will| shall| are going to|'re going to| promise| commit)\b/,
  /\b(?:will do|let me|count on me|i'll make sure|leave it with me)\b/,
  /\b(?:je vais|j'vais|je m'engage|je m'en occupe|on va|nous allons|on s'en occupe|promis|je compte)\b/,
  /\bje\s+(?:te|vous|t'|l'|le|la|les|lui|leur)?\s*[a-zà-ÿ]+rai\b/, // future: je ferai, je vous enverrai
  /\bj'[a-zà-ÿ]+rai\b/, // j'enverrai, j'ajouterai
  /\bon\s+(?:te|vous|t'|l'|le|la|les)?\s*[a-zà-ÿ]+ra\b/, // on livrera
  /\bnous\s+(?:te|vous|l'|le|la|les)?\s*[a-zà-ÿ]+rons\b/, // nous livrerons
];
const WEAK_TRIGGERS: readonly RegExp[] = [
  // "I can't say yet" is a refusal, not a promise (D-171); "whether we can …" / "if we can …" is a question (M3, S-async)
  /(?<!\b(?:whether|if) )\b(?:i|we) (?:can|could)\b(?!'t|n't| not)/,
  /\b(?:je peux|je pourrai|je pourrais|on peut|on pourra|nous pouvons|nous pourrons)\b/,
];
const DEADLINE_WORD = /\b(?:by|until|before|tomorrow|tonight|eod|cob|asap|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week|end of|d'ici|avant|demain|ce soir|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|semaine prochaine|fin de)\b/;
/**
 * Follow-up phrases that promise a reply, not a deliverable, with an optional "once I know (more)" (M3: the CoS's
 * no-answer reply). Only knowledge verbs: "once I've shipped the fix" stays a promise to check.
 */
const COMMUNICATION = /\b(?:keep (?:you|u) (?:posted|updated|informed|in the loop)|(?:get|come|circle) back to (?:you|u)|circle back|be in touch|let (?:you|u) know|reach out|follow up|je (?:te|vous) tiens au courant|je reviens vers (?:toi|vous)|je (?:te|vous) redis|je (?:te|vous) dis)\b(?: (?:once|when|as soon as) (?:i|we) (?:know|hear|have|learn)(?: (?:more|back|an? (?:answer|update)|news|one))?\b)?/g;

const STOP = new Set(`
a an the this that these those it its it's there here and or but also too as at by for from in into of on onto to
with without about over under up out off so then than just only even still yet sure happy glad will shall would
should could can may might must i me my mine we us our ours you your yours he him his she her they them their
i'll we'll you'll i'm im i've we've i'd let make sure count leave promise commit going go get got gets have has
had having be been being is are was were am do does did done doing ready able send sent sending share give
provide look take back again soon asap today tomorrow tonight morning afternoon evening week weekend month day
days hour hours minute minutes time next last end eod cob latest before after until till within early late
monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thurs fri sat sun january february
march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct
nov dec ok okay yes no not thanks thank please hi hello hey one
if unless assuming assume assumes provided providing suppose supposing mean meant means
once gone through
je j' j vais vas va allons allez vont on nous vous tu te t' toi moi me m' m le la les l' l un une des de du d'
d à a au aux pour par sur dans avec sans et ou mais aussi donc puis alors ça ca cela ce cet cette ces c'est
c est que qui quoi oui non merci peux peut pouvons pourrai pourrais pourra pourrons compte occupe engage promis
faire fais fait ferai fera ferons envoyer envoie envoies enverrai enverra prêt prete prête prêts d'ici ici avant
après apres demain aujourd'hui soir matin semaine prochaine prochain fin mois jour jours heure heures lundi mardi
mercredi jeudi vendredi samedi dimanche janvier février fevrier mars avril mai juin juillet août aout septembre
octobre novembre décembre decembre bien sûr sur
si sauf supposer suppose supposant condition
`.split(/\s+/).filter(Boolean));

/** Lowercase, unify apostrophes and quotes, collapse whitespace. */
export function normalizeText(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/[‘’ʼ`´]/g, "'").replace(/[“”«»]/g, '"')
    .replace(/\s+/g, ' ').trim();
}

function stem(w: string): string {
  const bare = w.normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (bare.length > 4 && bare.endsWith('ies')) return `${bare.slice(0, -3)}y`;
  return bare.length > 3 && bare.endsWith('s') && !bare.endsWith('ss') ? bare.slice(0, -1) : bare;
}

/** Content words of a normalized text: no stopwords, no numbers, plural `s` dropped, accents stripped. */
export function contentWords(text: string): string[] {
  const out: string[] = [];
  for (const raw of normalizeText(text).split(/[^a-zà-ÿ0-9']+/)) {
    const w = raw.replace(/^'+|'+$/g, '').replace(/^(?:l|d|j|m|t|s|c|n|qu)'/, '');
    if (w.length < 2 || STOP.has(w) || STOP.has(raw) || /^\d/.test(w)) continue;
    out.push(stem(w));
  }
  return out;
}

function sentences(text: string): string[] {
  return normalizeText(text).split(/(?<=[.!?;])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

function firstMatch(sentence: string, triggers: readonly RegExp[]): number {
  let at = -1;
  for (const re of triggers) {
    const m = re.exec(sentence);
    if (m && (at < 0 || m.index < at)) at = m.index;
  }
  return at;
}

/** The commitment scopes of a text (trigger to end of sentence), normalized. */
export function commitmentScopes(text: string): string[] {
  const out: string[] = [];
  for (const s of sentences(text)) {
    const strong = firstMatch(s, STRONG_TRIGGERS);
    const weak = firstMatch(s, WEAK_TRIGGERS);
    const weakCounts = weak >= 0 && DEADLINE_WORD.test(s.slice(weak));
    const at = [strong, weakCounts ? weak : -1].filter((i) => i >= 0).sort((a, b) => a - b)[0];
    if (at !== undefined) out.push(s.slice(at));
  }
  return out;
}

/** EN/FR weekday words → day of week (0 = Sunday). `sat`/`sun` left out: too often ordinary words. */
const WEEKDAYS: Readonly<Record<string, number>> = {
  sunday: 0, dimanche: 0, monday: 1, mon: 1, lundi: 1, tuesday: 2, tue: 2, tues: 2, mardi: 2,
  wednesday: 3, wed: 3, mercredi: 3, thursday: 4, thu: 4, thur: 4, thurs: 4, jeudi: 4,
  friday: 5, fri: 5, vendredi: 5, saturday: 6, samedi: 6,
};

function weekdayWords(text: string): { word: string; day: number }[] {
  return normalizeText(text).split(/[^a-z]+/).flatMap((w) => (WEEKDAYS[w] !== undefined ? [{ word: w, day: WEEKDAYS[w] }] : []));
}

/**
 * Flags weekday names in `draft` that match neither a date of the spec (ISO `YYYY-MM-DD`) nor a weekday named in
 * the thread. Observed live: a Writer turned 2026-12-04 (a Friday) into "Thu 4 Dec".
 */
export function unmappedWeekdays(draft: string, allow: { dates: readonly string[]; context: readonly string[] }): CommitmentFlag[] {
  const ok = new Set<number>(allow.context.flatMap((c) => weekdayWords(c).map((w) => w.day)));
  for (const d of allow.dates) {
    const t = Date.parse(`${d}T12:00:00Z`);
    if (Number.isFinite(t)) ok.add(new Date(t).getUTCDay());
  }
  const bad = [...new Set(weekdayWords(draft).filter((w) => !ok.has(w.day)).map((w) => w.word))];
  return bad.map((w) => ({ scope: w, unmapped: [`weekday:${w}`] }));
}

/**
 * Flags every commitment scope in `draft` that isn't covered by the allowance. With no ContentSpec commitments,
 * every promise of a deliverable is flagged; otherwise a scope is flagged when one of its content words appears
 * in neither the commitments nor the context. Pure promises to reply ("I'll keep you posted") are never flagged.
 */
export function unmappedCommitments(draft: string, allow: CommitmentAllowance): CommitmentFlag[] {
  const allowed = new Set([...allow.commitments, ...allow.context].flatMap(contentWords));
  const flags: CommitmentFlag[] = [];
  for (const scope of commitmentScopes(draft)) {
    const words = contentWords(scope.replace(COMMUNICATION, ' '));
    const deadline = DEADLINE_WORD.test(scope.replace(COMMUNICATION, ' '));
    if (allow.commitments.length === 0) {
      if (words.length > 0 || deadline) flags.push({ scope: scope.slice(0, 200), unmapped: words.length > 0 ? [...new Set(words)] : ['(deadline)'] });
      continue;
    }
    const unmapped = [...new Set(words.filter((w) => !allowed.has(w)))];
    if (unmapped.length > 0) flags.push({ scope: scope.slice(0, 200), unmapped });
  }
  return flags;
}
