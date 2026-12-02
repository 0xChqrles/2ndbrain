// EN/FR commitment lexicon (src/core/lexicon.ts): the deterministic draft check behind §15.1 step 7.

import { describe, expect, it } from 'vitest';
import { commitmentScopes, contentWords, unmappedCommitments, unmappedWeekdays } from '../src/core/lexicon.js';

const ALLOW = {
  commitments: ['support the new scheduling strategy'],
  context: ['Could we support the new scheduling strategy by Friday? Need it for the demo.'],
};
const flagged = (text: string, allow = ALLOW): string[][] => unmappedCommitments(text, allow).map((f) => f.unmapped);

describe('commitment scopes', () => {
  it('finds EN and FR triggers and runs each scope to the end of its sentence', () => {
    expect(commitmentScopes("Sure. I’ll ship it Friday and update the docs. Thanks!")).toEqual(["i'll ship it friday and update the docs."]);
    expect(commitmentScopes('We will look at it. Je vais regarder ça demain.')).toEqual(['we will look at it.', 'je vais regarder ça demain.']);
    expect(commitmentScopes('Je vous enverrai la doc. J’ajouterai un test. On livrera lundi.')).toHaveLength(3);
    expect(commitmentScopes('Let me update the docs.')).toEqual(['let me update the docs.']);
  });

  it('counts "I can" only with a deadline word', () => {
    expect(commitmentScopes('I can confirm it is feasible.')).toEqual([]);
    expect(commitmentScopes('We can support it by Friday.')).toEqual(['we can support it by friday.']);
    expect(commitmentScopes('On peut le faire d’ici jeudi.')).toHaveLength(1);
  });

  it('extracts content words without stopwords, dates or plurals', () => {
    expect(contentWords("I'll send the updated docs to Alex by Friday 4 Dec")).toEqual(['updated', 'doc', 'alex']);
    expect(contentWords("J'enverrai les résultats demain")).toEqual(['resultat']);
    expect(contentWords('strategies')).toEqual(['strategy']);
  });
});

describe('unmapped commitments', () => {
  it('passes promises that only voice the spec (and the thread being answered)', () => {
    expect(flagged("Yes, I'll support the new scheduling strategy by Friday.")).toEqual([]);
    expect(flagged("Yes, I'll have it ready for the demo by Friday.")).toEqual([]);
    expect(flagged('We will support the scheduling strategies by Fri, 4 Dec.')).toEqual([]);
    expect(flagged("Feasible, about a day of work. I'll keep you posted.")).toEqual([]);
  });

  it('hedges qualify a mapped promise without adding to it; a deliverable behind a hedge is still flagged', () => {
    // From the M0 live run (docs/m0-demo.md): both Writer drafts and the CoS's own plain draft were flagged for these.
    const allow = { ...ALLOW, commitments: ['support the new priority scheduling strategy'] };
    expect(flagged("Yes, we can support the new scheduling strategy by Friday, assuming it's the priority strategy.", allow)).toEqual([]);
    expect(flagged('We can support the new scheduling strategy by Friday, assuming you mean the priority strategy.', allow)).toEqual([]);
    expect(flagged("On peut le faire d'ici vendredi, si c'est la stratégie priority.", { ...allow, commitments: ['faire la stratégie priority'] })).toEqual([]);
    expect(flagged('We can support it by Friday if we also rewrite the docs.', allow)).toEqual([['rewrite', 'doc']]);
  });

  it('flags any promise the spec does not contain, even behind a conjunction', () => {
    expect(flagged("Yes, I'll support the new scheduling strategy by Friday, and I'll also update the docs.")).toEqual([['update', 'doc']]);
    expect(flagged("I'll support it by Friday and update the docs.")).toEqual([['update', 'doc']]);
    expect(flagged('Happy to help. We can also add a perf benchmark by Monday.')).toEqual([['add', 'perf', 'benchmark']]);
    expect(flagged('Oui, je vais aussi mettre à jour la documentation.', ALLOW)).toEqual([['mettre', 'documentation']]);
  });

  it('with no commitments in the spec, flags every promise of a deliverable or a date', () => {
    const none = { commitments: [], context: ALLOW.context };
    expect(flagged('It looks feasible; the Lead estimates a day.', none)).toEqual([]);
    expect(flagged("I'll get back to you by Thursday.", none)).toEqual([['(deadline)']]);
    expect(flagged("I'll let you know.", none)).toEqual([]);
    // S-async's no-answer reply (the CoS charter: "say when the owner will come back"), M3
    expect(flagged("I can't yet confirm whether we can support the new scheduling strategy by Friday. I will come back to you once I have one.", none)).toEqual([]);
    expect(flagged("I'll circle back to you.", none)).toEqual([]);
    expect(flagged("I'll get back to you once I know more.", none)).toEqual([]);
    expect(flagged("I'll get back to you once I've shipped the fix.", none)).not.toEqual([]);
    expect(flagged("If we can ship it, great; I'll be in touch.", none)).toEqual([]);
    expect(flagged("We can support the new scheduling strategy by Friday.", none)).toEqual([['support', 'new', 'scheduling', 'strategy']]);
    expect(flagged("I'll support the new scheduling strategy.", none)).toEqual([['support', 'new', 'scheduling', 'strategy']]);
  });
});

describe('weekday check', () => {
  const allow = { dates: ['2026-12-04'], context: ['Could we support it by Friday? Need it for the demo.'] };

  it('accepts the weekday of a spec date or one named in the thread, EN and FR', () => {
    expect(unmappedWeekdays("I'll support it by Friday 4 Dec.", allow)).toEqual([]);
    expect(unmappedWeekdays('Je le livre vendredi.', allow)).toEqual([]);
    expect(unmappedWeekdays('Ok for Monday then.', { dates: [], context: ['Can we meet Monday?'] })).toEqual([]);
  });

  it('flags a weekday that matches neither (observed live: "Thu 4 Dec" for 2026-12-04)', () => {
    expect(unmappedWeekdays("I'll support the new scheduling strategy by Thu 4 Dec.", allow)).toEqual([{ scope: 'thu', unmapped: ['weekday:thu'] }]);
    expect(unmappedWeekdays('Je le livre jeudi.', allow)).toEqual([{ scope: 'jeudi', unmapped: ['weekday:jeudi'] }]);
    expect(unmappedWeekdays('I sat on it; the sun is out.', allow)).toEqual([]);
  });
});
