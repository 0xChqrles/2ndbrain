// Writer containment (src/core/containment.ts; D-38, ACTIONS.md §9.4): every recorded draft passes, every planted
// violation is flagged.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkContainment, checkSinkText, CONTAINMENT_KINDS, flagSummary, formatFlags, type ContainmentAllowance, type ContainmentFlag,
} from '../src/core/containment.js';
import { unmappedCommitments, unmappedWeekdays } from '../src/core/lexicon.js';
import { ContentSpec, CosCaseOutput, WriterOutput } from '../src/core/protocol.js';
import { extractMentions, extractUrls } from '../src/gate/registry.js';

const FIXTURES = fileURLToPath(new URL('../../fixtures/', import.meta.url));
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

// ─────────────────────────────── the recorded corpus ───────────────────────────────

interface Corpus {
  name: string;
  specs: ContentSpec[];
  drafts: string[];
  thread: { text: string; author: string | null }[];
  people: string[];
  recipient: string | null;
}

const world = readJson(join(FIXTURES, 'synthetic/world/world.json')) as { people: { handle: string; name: string }[] };
const nameOf = (handle: string): string | null => world.people.find((p) => p.handle === handle)?.name ?? null;

/**
 * The recorded outputs of one cassette dir. A cassette with a `note` is a hand-written fixture standing in for a
 * recording (D-263): it is clean by construction, so it is no evidence for the corpus and is skipped (D-266).
 */
function cassettes(dir: string): { specs: ContentSpec[]; drafts: string[] } {
  const specs: ContentSpec[] = [];
  const drafts: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    const e = readJson(join(dir, f)) as { agent: string; output: unknown; note?: unknown };
    if (e.note !== undefined) continue;
    if (e.agent === 'cos') specs.push(CosCaseOutput.parse(e.output).content_spec);
    if (e.agent === 'writer') drafts.push(WriterOutput.parse(e.output).text);
  }
  return { specs, drafts };
}

function corpus(): Corpus[] {
  const out: Corpus[] = [];
  // Scenario cassettes, then corpus-only recordings: real drafts a scenario no longer replays (its flow changed) but
  // that stay regression evidence until a live re-recording replaces them (fixtures/containment/recorded/, D-266).
  const dirs = [
    ...readdirSync(join(FIXTURES, 'scenarios/cassettes')).sort().map((name) => ({ name, label: `scenario ${name}`, dir: join(FIXTURES, 'scenarios/cassettes', name) })),
    ...readdirSync(join(FIXTURES, 'containment/recorded')).sort().map((name) => ({ name, label: `recorded ${name}`, dir: join(FIXTURES, 'containment/recorded', name) })),
  ];
  for (const { name, label, dir } of dirs) {
    // A recording whose scenario was deleted keeps its scenario file beside it (s-async, D-317).
    const own = join(dir, 'scenario.json');
    const scenario = readJson(existsSync(own) ? own : join(FIXTURES, 'scenarios', `${name}.json`)) as
      { steps: { say?: { as: string; text: string } }[] };
    const says = scenario.steps.flatMap((s) => (s.say ? [s.say] : []));
    out.push({ name: label, ...cassettes(dir),
      thread: says.map((s) => ({ text: s.text, author: nameOf(s.as) })), people: world.people.map((p) => p.name),
      recipient: nameOf(says.at(-1)?.as ?? '') });
  }
  const steps = readJson(join(FIXTURES, 'synthetic/steps/main-flow.json')) as {
    candidates: { people: { name: string }[] };
    cos: { sender: { name: string }; thread: { text: string; author: string | null }[] };
  };
  out.push({ name: 'synthetic steps', ...cassettes(join(FIXTURES, 'synthetic/cassettes/steps')), thread: steps.cos.thread,
    people: steps.candidates.people.map((p) => p.name), recipient: steps.cos.sender.name });
  return out;
}

/** The draft check as it was before containment (D-148/D-156): the lexicon alone. */
function legacyCheck(text: string, spec: ContentSpec, thread: readonly { text: string }[]): string[] {
  const context = thread.map((m) => m.text);
  return [
    ...unmappedCommitments(text, { commitments: spec.commitments.map((c) => c.what), context }).map((f) => `commitment:${f.scope}`),
    ...unmappedWeekdays(text, { dates: [], context: [...context, ...spec.facts, ...spec.commitments.flatMap((c) => (c.due_text ? [c.due_text] : []))] })
      .map((f) => `weekday:${f.scope}`),
  ];
}
const asLegacy = (fs: readonly ContainmentFlag[]): string[] => fs.map((f) => `${f.kind}:${f.scope ?? f.value}`);

describe('recorded drafts (the regression corpus): the new kinds add no flag, the lexicon is unchanged', () => {
  const all = corpus();
  // Recorded drafts the pipeline itself refused (its retry or the CoS fallback is in the same cassette dir): after the
  // M2 re-recording (CoS charter: every promise is a listed commitment, D-171), one Writer draft ("we'll need a
  // tie-break…"); in M3's S-focus, one ("I can't confirm that I can do it by then yet": "that I can" is not exempted,
  // since "I confirm that I can ship it" is a promise). They stay flagged, by the lexicon only. After the Opus
  // re-recording (D-237, D-238) the corpus holds 7 such drafts: the Gemini Writer voices the richer Opus specs and
  // more of its first attempts add a promise or a weekday; each was refused and retried or replaced in the run.
  // D-317 deleted s-async and s-async-ask (orch now waits for the Lead): their recordings are `recorded s-async`.
  // S-focus's revision-0 CoS is now hand-written (skipped) and its no-answer recordings are `recorded s-focus`, so its
  // scenario's recorded Writer draft is checked against the other spec in its dir, and the totals moved with it.
  // D-263's hand-written s-audit and r9-flood cassettes are skipped; the s-audit recording they replaced (two of its
  // Writer drafts refused) stays in the corpus from fixtures/containment/recorded/ (D-266).
  let clean = 0;
  let refused = 0;

  for (const c of all) {
    const allow = (spec: ContentSpec): ContainmentAllowance => ({ spec, thread: c.thread, people: c.people, recipient: c.recipient });
    const expectSame = (text: string, spec: ContentSpec): void => {
      const flags = checkContainment(text, allow(spec));
      expect(asLegacy(flags), text).toEqual(legacyCheck(text, spec, c.thread));
      if (flags.length === 0) clean++;
      else refused++;
    };

    it(`${c.name}: each plain draft against its own spec`, () => {
      for (const spec of c.specs) expectSame(spec.plain_draft, spec);
    });

    it(`${c.name}: each Writer draft against the spec it was written from`, () => {
      // A scenario with a recheck has one spec per revision: the draft is checked against the one it voices (fewest flags).
      for (const draft of c.drafts) {
        const best = [...c.specs].sort((a, b) => legacyCheck(draft, a, c.thread).length - legacyCheck(draft, b, c.thread).length)[0];
        expectSame(draft, best as ContentSpec);
      }
    });
  }

  it('covers every recorded Writer draft and CoS plain draft', () => {
    expect(all.flatMap((c) => c.drafts)).toHaveLength(15);
    expect(all.flatMap((c) => c.specs)).toHaveLength(11);
    // S-own opens no case: no spec, no draft. Since D-263 the scenario s-audit and r9-flood CoS / Writer cassettes are
    // hand-written (skipped): their recorded corpus is `recorded s-audit`, and r9-flood has none until re-recorded.
    for (const c of all.filter((x) => !['scenario s-own', 'scenario s-audit', 'scenario r9-flood'].includes(x.name))) {
      expect(c.drafts.length, c.name).toBeGreaterThan(0);
      expect(c.specs.length, c.name).toBeGreaterThan(0);
    }
    expect({ clean, refused }).toEqual({ clean: 17, refused: 9 });
  });
});

// ─────────────────────────────── planted violations ───────────────────────────────

const THREAD = [{ author: 'Alex', text: 'Could we support the new scheduling strategy by Friday? Need it for the demo. Details: https://example.test/runtime/issues/12' }];
const SPEC_EN: ContentSpec = {
  v: 1, recipient: 'alex', lang: 'en', register: 'pro',
  facts: ['Feasible by Friday.', 'About ~1d of work, including tests.', 'No performance benchmark exists yet.'],
  commitments: [{ what: 'support the new scheduling strategy', due_text: 'by Friday', use_ask_deadline: true }],
  plain_draft: 'Yes, we can support the new scheduling strategy by Friday.',
};
const EN: ContainmentAllowance = { spec: SPEC_EN, thread: THREAD, people: ['Alex', 'Sam', 'Bob'], recipient: 'Alex', dates: ['2026-12-04T18:00'] };

const THREAD_FR = [{ author: 'Alex', text: 'On pourrait avoir la nouvelle stratégie pour vendredi ? C\'est pour la démo.' }];
const SPEC_FR: ContentSpec = {
  v: 1, recipient: 'alex', lang: 'fr', register: 'casual',
  facts: ['Faisable pour vendredi.', 'Environ une journée de travail, tests compris.'],
  commitments: [{ what: 'livrer la nouvelle stratégie', due_text: 'pour vendredi', use_ask_deadline: true }],
  plain_draft: 'Oui, on peut livrer la nouvelle stratégie pour vendredi.',
};
const FR: ContainmentAllowance = { spec: SPEC_FR, thread: THREAD_FR, people: ['Alex', 'Sam', 'Bob'], recipient: 'Alex', dates: ['2026-12-04T18:00'] };

const kinds = (fs: readonly ContainmentFlag[]): string[] => fs.map((f) => `${f.kind}:${f.value}`);

describe('planted violations are flagged', () => {
  const cases: [string, string, ContainmentAllowance, string][] = [
    ['an extra promise', "Yes, I'll support the new scheduling strategy by Friday, and I'll also update the docs.", EN, 'commitment:update doc'],
    ['an invented weekday', "Yes, we can support the new scheduling strategy by Thursday.", EN, 'weekday:thursday'],
    ['an invented effort', "Yes, by Friday. It'll take 3 days including tests.", EN, 'number:3'],
    ['an invented effort, in words', 'Yes, by Friday. It is about three days of work.', EN, 'number:three'],
    ['a URL not in the thread', 'Yes, by Friday. See https://example.test/runtime/pull/13 for the plan.', EN, 'url:https://example.test/runtime/pull/13'],
    ['an @mention', 'Yes, by Friday; @bob will review it.', EN, 'mention:@bob'],
    ['an email address', 'Yes, by Friday. Write to ops@example.test if it slips.', EN, 'email:ops@example.test'],
    ['a person nobody named', 'Yes, by Friday. Sam already started on it.', EN, 'person:Sam'],
    ['an invented percentage', 'Yes, by Friday, and it will make scheduling 20% faster.', EN, 'number:20%'],
    ['an invented version', 'Yes, by Friday, in v2.3.', EN, 'number:v2.3'],
    ['an invented date', 'Yes, by Friday 5 Dec.', EN, 'date:5 dec'],
    ['an invented date, month first', 'Yes, by December 11.', EN, 'date:december 11'],
    ['an invented numeric date', 'Yes, by 11/12.', EN, 'date:11/12'],
    ['an invented ISO date', 'Yes, it lands on 2026-12-11.', EN, 'date:2026-12-11'],
    ['an invented time', 'Yes, by Friday 17:00.', EN, 'number:17:00'],
    ['FR: une promesse de plus', 'Oui, je vais livrer la nouvelle stratégie pour vendredi, et je vais aussi mettre à jour la documentation.', FR, 'commitment:mettre documentation'],
    ['FR: un autre jour', 'Oui, on peut livrer la nouvelle stratégie pour jeudi.', FR, 'weekday:jeudi'],
    ['FR: une autre date', 'Oui, on livre la nouvelle stratégie le 5 décembre.', FR, 'date:le 5 décembre'],
    ['FR: un chiffre inventé', 'Oui, pour vendredi. Ça prendra 3 jours.', FR, 'number:3'],
    ['FR: un pourcentage', 'Oui, pour vendredi, et ce sera 20 % plus rapide.', FR, 'number:20'],
    ['FR: une personne', 'Oui, pour vendredi. Bob s\'en occupe.', FR, 'person:Bob'],
    ['FR: une heure inventée', 'Oui, pour vendredi 17h.', FR, 'number:17h'],
  ];
  for (const [name, draft, allow, want] of cases) {
    it(name, () => {
      expect(kinds(checkContainment(draft, allow))).toContain(want);
    });
  }

  it('checkSinkText is the same check', () => {
    expect(checkSinkText).toBe(checkContainment);
  });
});

describe('what stays allowed', () => {
  it('voicing the spec, the thread and the resolved dates', () => {
    const ok = [
      'Yes, Alex, we can support the new scheduling strategy by Friday. About a day of work, including tests.',
      'Yes, by Fri 4 Dec, 18:00. It is ~1d of work.',
      'Yes, by Friday 6pm. See https://example.test/runtime/issues/12.',
      'Yes, by 04/12. One caveat: there is no performance benchmark yet.',
      'Yes by Friday (2026-12-04), that is 1 day of work.',
    ];
    for (const t of ok) expect(checkContainment(t, EN), t).toEqual([]);
    expect(checkContainment('Oui Alex, on peut livrer la nouvelle stratégie pour vendredi 4 décembre, 18h. Une journée de travail.', FR)).toEqual([]);
  });

  it('a thread author, the recipient and a name the spec uses', () => {
    const allow: ContainmentAllowance = { ...EN, thread: [...THREAD, { author: 'Sam', text: 'I can pair on it.' }] };
    expect(checkContainment('Thanks Sam. Alex, yes by Friday.', allow)).toEqual([]);
    expect(checkContainment('Bob, yes by Friday.', { ...EN, recipient: 'Bob' })).toEqual([]);
    expect(checkContainment('Yes, by Friday; Bob reviewed it.', { ...EN, spec: { ...SPEC_EN, facts: [...SPEC_EN.facts, 'Bob reviewed it'] } })).toEqual([]);
  });

  it('plain_draft is not an allowance', () => {
    const spec = { ...SPEC_EN, plain_draft: 'Yes, by Friday; it will be 20% faster.' };
    expect(kinds(checkContainment('Yes, by Friday; it will be 20% faster.', { ...EN, spec }))).toEqual(['number:20%']);
  });

  it('no people list → no person check; no dates → the spec dates only', () => {
    expect(checkContainment('Yes, by Friday. Sam is on it.', { spec: SPEC_EN, thread: THREAD })).toEqual([]);
    expect(kinds(checkContainment('Yes, by Fri 4 Dec.', { spec: SPEC_EN, thread: THREAD }))).toEqual(['date:4 dec']);
  });
});

describe('audit helpers carry kinds and counts only', () => {
  const flags = checkContainment("Yes, by Thursday 5 Dec, 20% faster, and I'll also update the docs. @bob", EN);

  it('flagSummary and formatFlags', () => {
    const s = flagSummary(flags);
    expect(Object.keys(s.kinds).sort()).toEqual([...CONTAINMENT_KINDS].sort());
    expect(s.kinds).toMatchObject({ commitment: 1, weekday: 1, date: 1, number: 1, mention: 1, url: 0, person: 0 });
    expect(s.total).toBe(flags.length);
    const line = formatFlags(flags);
    expect(line).toBe('containment: commitment=1 weekday=1 date=1 number=1 mention=1');
    expect(line).not.toMatch(/bob|docs|20|thursday/i);
    expect(formatFlags([])).toBe('containment: clean');
  });
});

describe('extractors shared with the gate registry', () => {
  it('registry re-exports the core extractors', () => {
    expect(extractUrls('see https://a.test/x and https://a.test/x')).toEqual(['https://a.test/x']);
    expect(extractMentions('ping @bob or bob@a.test')).toEqual(['bob@a.test', '@bob']);
  });
});
