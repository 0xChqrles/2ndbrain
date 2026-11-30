// Mode cards and the reply validator (ARCHITECTURE.md §5.7, D-13; issue #30).

import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadModeCard, MODES, objectionCount, parseFlowYaml, parseModeCard, questionCount, redoInstruction, validateReply,
  wordCount } from '../src/core/modes.js';

const SYSTEM = fileURLToPath(new URL('../../system/', import.meta.url));

describe('mode cards', () => {
  it('every mode has a card that parses, with prompt text', () => {
    for (const m of MODES) {
      const c = loadModeCard(m, SYSTEM);
      expect(c.id).toBe(m);
      expect(c.prompt.length).toBeGreaterThan(40);
    }
    expect(loadModeCard('socratic', SYSTEM).response).toEqual({ max_words: 120, one_question_per_turn: true });
    expect(loadModeCard('review', SYSTEM).challenge_policy).toEqual({ adversarial: { min_objections: 3 } });
    expect(() => loadModeCard('chaos', SYSTEM)).toThrow(/unknown mode/);
  });

  it('parses the flow subset and refuses anything else', () => {
    expect(parseFlowYaml('a: {x: 1, y: [ "p q", r ], z: null}  # c\nb: "has # hash"\nc: true')).toEqual({
      a: { x: 1, y: ['p q', 'r'], z: null }, b: 'has # hash', c: true });
    expect(() => parseFlowYaml('a: {x: 1')).toThrow();
    expect(() => parseFlowYaml('- item')).toThrow();
    expect(() => parseModeCard('---\nid: quick\n---\n')).toThrow();
    expect(() => parseModeCard('---\nid: quick\nresponse: {max_words: 5, one_question_per_turn: false}\nchallenge_policy: none\nteaching_policy: null\nexit: []\n---\nTODO: prompt text.')).toThrow(/no prompt/);
  });
});

describe('reply validator', () => {
  const review = { response: { max_words: null, one_question_per_turn: false }, challenge_policy: { adversarial: { min_objections: 3 } } };
  const socratic = { response: { max_words: 120, one_question_per_turn: true }, challenge_policy: 'probe_reasoning' };

  it('review: at least three objections under "Objections:"', () => {
    const good = 'The plan mostly works.\n\n**Objections:**\n1. EDF starves long jobs (scheduler/edf.ts:40).\n2. No benchmark.\n   It matters at 10k jobs.\n3. The API leaks the queue type.\n\nFix 1 first.';
    expect(objectionCount(good)).toBe(3);
    expect(validateReply(review, good)).toEqual([]);
    const two = 'Objections:\n- one\n- two\n\nOtherwise fine. 1. not an item after the list';
    expect(validateReply(review, two)).toEqual([{ rule: 'min_objections', detail: expect.stringContaining('2 objections') }]);
    expect(objectionCount('1. a\n2. b\n3. c')).toBe(0); // the list must be the objections list
    expect(objectionCount('## Objections\n1. a\n2. b\n3. c\n4. d')).toBe(4);
  });

  it('socratic: at most 120 words and exactly one question', () => {
    expect(validateReply(socratic, 'What does the scheduler do when two jobs share a deadline?')).toEqual([]);
    expect(validateReply(socratic, 'Good. Why EDF? And why not round-robin?').map((p) => p.rule)).toEqual(['one_question_per_turn']);
    expect(validateReply(socratic, `${'word '.repeat(130)}?`).map((p) => p.rule)).toEqual(['max_words']);
    expect(questionCount('See `a?b` and ```x?\ny?``` then: why?')).toBe(1);
    expect(wordCount('one two ```long code block here``` three — four')).toBe(5);
  });

  it('says what to fix, once', () => {
    const p = validateReply(review, 'Looks fine.');
    expect(redoInstruction({ id: 'review' }, p)).toMatch(/review mode: 0 objections .* at least 3/);
  });
});
