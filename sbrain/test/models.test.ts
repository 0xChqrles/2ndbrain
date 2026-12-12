// The route table (ARCHITECTURE.md §12.3, D-285): system/models.yaml loads and says what the spec says, the agent
// definitions name routes it has, a bad file is refused with a reason, the eval's measurement override, and the
// cassette-model guard (plan W2): every recorded eval cassette was answered by the Q-reader route's primary model, so
// moving the route without re-recording fails here instead of keeping CI green on another model's answers; the same
// guard for the Writer's recorded drafts (plan W1, D-311).

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseFlowYamlSections } from '../src/core/modes.js';
import { readAgentDefinitions } from '../src/core/agents.js';
import { cassetteDirOf } from '../src/cli/eval/suite.js';
import { FIXTURES_DIR } from '../src/cli/replay/scenario.js';
import { SUITES } from '../src/cli/eval/dataset.js';
import { DEFAULT_SYSTEM_DIR } from '../src/runner/charters.js';
import { agyModel } from '../src/runner/agy.js';
import { claudeRoute, defaultModels, LANE_VENDOR, loadCheckedModels, loadModels, parseModels, routeProblems } from '../src/runner/models.js';
import { overrideRoute, defaultRoutes, stepRoutes } from '../src/runner/routes.js';

const models = defaultModels();

describe('system/models.yaml', () => {
  it('loads, and defaultRoutes() is its step view', () => {
    expect(loadModels()).toEqual(models);
    expect(defaultRoutes()).toEqual(stepRoutes(models));
    expect(Object.keys(models.routes).sort()).toEqual(
      ['absorb', 'bulk', 'curator', 'initial_review', 'judge', 'lead', 'lead_thorough', 'mission', 'qreader', 'recap', 'retrospective', 'review', 'writer']);
  });

  it('the §12.3 routes: Opus 5.5 at medium on the steps, Lead quick medium, Lead thorough Fable high, the Writer on Gemini', () => {
    for (const r of ['qreader', 'recap', 'bulk', 'lead', 'mission']) {
      expect(claudeRoute(models, r), r).toEqual({ model: 'claude-opus-5-5', effort: 'medium' });
    }
    expect(claudeRoute(models, 'lead_thorough')).toEqual({ model: 'claude-fable-5-2', effort: 'high' });
    expect(claudeRoute(models, 'curator')).toEqual({ model: 'claude-opus-5-5', effort: 'high' }); // D-346
    expect(defaultRoutes()['writer']).toEqual({ provider: 'google', model: 'gemini-4-hydrogen', thinking: 'low' }); // D-311
    expect(models.routes['review']).toMatchObject({ primary: null, rule: 'other_vendor' });
  });

  it('ladders (plan L6, D-316): steps and missions → codex → claude-api, lead → claude-api, writer on Gemini only (D-333)', () => {
    const lanes = (r: string) => models.routes[r]?.ladder.map((s) => `${s.lane}${s.enabled ? '' : ' (off)'}`);
    for (const r of ['qreader', 'recap', 'bulk', 'mission']) expect(lanes(r), r).toEqual(['claude-plans', 'codex', 'claude-api']);
    expect(lanes('lead')).toEqual(['claude-plans', 'claude-api']);
    expect(lanes('absorb')).toEqual(['gemini-plan']);
    expect(lanes('retrospective')).toEqual(['codex']);
    expect(lanes('writer')).toEqual(['gemini-plan', 'gemini-api']); // the owner's Google plan through agy, then the key (D-354)
    // No Anthropic rung: a message to a person is never written by Claude (D-333).
    expect(models.routes['writer']?.ladder.some((st) => st.provider === 'anthropic')).toBe(false);
    expect(models.routes['review']?.ladder.map((s) => s.provider)).toEqual(['openai', 'anthropic', 'anthropic']);
  });

  it('every lane runs only its vendor\'s models, and every Claude step has an explicit effort of at least medium (D-243, D-247)', () => {
    for (const r of Object.values(models.routes)) {
      for (const s of r.ladder) {
        expect(LANE_VENDOR[s.lane], `${r.name} ${s.lane}`).toBe(s.provider);
        if (s.provider !== 'google') expect(['medium', 'high', 'xhigh', 'max'], `${r.name} ${s.lane}`).toContain(s.effort);
      }
    }
  });

  it('every agent definition names a route the table has', () => {
    const defs = readAgentDefinitions(DEFAULT_SYSTEM_DIR);
    expect(defs.errors).toEqual([]);
    const all = [...defs.agents, ...(defs.template ? [defs.template] : [])];
    expect(all.length).toBeGreaterThan(5);
    for (const { def } of all) expect(models.routes[def.model_route], `${def.id}: ${def.model_route}`).toBeDefined();
  });

  it('refuses a file that does not say what it means', () => {
    const ok = 'routes:\n  a: {primary: anthropic/claude-opus-5-5, effort: medium, ladder: [claude-plans]}\n';
    expect(parseModels(ok).routes['a']?.ladder).toEqual([{ lane: 'claude-plans', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium', enabled: true }]);
    const bad: [string, RegExp][] = [
      ['routes:\n  a: {primary: anthropic/claude-opus-5-5, ladder: [claude-plans]}\n', /explicit effort/],
      ['routes:\n  a: {primary: google/gemini-x, effort: low, ladder: [gemini-api]}\n', /thinking, not effort/],
      ['routes:\n  a: {primary: anthropic/claude-opus-5-5, effort: medium, ladder: [codex]}\n', /cannot run/],
      ['routes:\n  a: {primary: anthropic/claude-opus-5-5, effort: medium, ladder: [{lane: codex, model: anthropic/claude-opus-5-5, effort: high}]}\n', /cannot run/],
      ['routes:\n  a: {primary: anthropic/claude-opus-5-5, effort: medium, ladder: [claude-api, {lane: codex, model: openai/gpt-6.2-sol}]}\n', /explicit effort/],
      ['routes:\n  a: {primary: anthropic/claude-opus-5-5, effort: huge, ladder: [claude-plans]}\n', /effort/],
      ['routes:\n  a: {primary: claude-opus-5-5, effort: medium, ladder: [claude-plans]}\n', /provider/],
      ['routes:\n  a: {primary: anthropic/claude-opus-5-5, effort: medium, ladder: []}\n', /ladder/],
      ['routes:\n  a: {primary: anthropic/claude-opus-5-5, effort: medium, ladder: [claude-plans], max_tokens: 9}\n', /max_tokens|Unrecognized/],
      ['routes:\n  a: {rule: other_vendor, ladder: [codex]}\n', /names the model/],
      ['routes:\n  a: {primary: anthropic/claude-opus-5-5, effort: medium, retry: anthropic/claude-fable-5-2, ladder: [claude-plans]}\n', /retry/],
      ['routes:\n  a: {primary: anthropic/claude-opus-5-5, effort: medium, ladder: [claude-plans]}\ndomain_providers:\n  x: [anthropic]\n', /domain_providers|Unrecognized/],
      [`${ok}  a: {primary: anthropic/claude-opus-5-5, effort: medium, ladder: [claude-plans]}\n`, /duplicate/],
    ];
    for (const [text, why] of bad) expect(() => parseModels(text), text).toThrow(why);
  });

  it('a well-formed file still needs the routes the code runs (D-286)', () => {
    const full = { sessions: true, stepEngines: ['anthropic', 'google'] as const };
    expect(routeProblems(models, full)).toEqual([]);
    const line = (name: string, body: string): string => `  ${name}: {${body}}\n`;
    const opus = 'primary: anthropic/claude-opus-5-5, effort: medium, ladder: [claude-plans]';
    const rows: Record<string, string> = { lead: opus, lead_thorough: opus, qreader: opus, recap: opus,
      writer: 'primary: google/gemini-x, thinking: low, ladder: [gemini-api]' };
    const file = (r: Record<string, string>): string => `routes:\n${Object.entries(r).map(([n, b]) => line(n, b)).join('')}`;
    expect(routeProblems(parseModels(file(rows)), full)).toEqual([]);
    const { recap: _r, ...noRecap } = rows;
    expect(routeProblems(parseModels(file(noRecap)), full)).toEqual(['no route recap']);
    expect(routeProblems(parseModels(file({ ...rows, lead: 'primary: openai/gpt-6.2-sol, effort: medium, ladder: [codex]' })), full))
      .toEqual(['route lead is not an Anthropic route with an effort']);
    expect(routeProblems(parseModels(file({ ...rows, qreader: 'primary: openai/gpt-6.2-sol, effort: medium, ladder: [codex]' })), full))
      .toEqual(['route qreader: no step engine runs openai models']);
    expect(routeProblems(parseModels(file({ ...rows, recap: 'rule: other_vendor, ladder: [{lane: codex, model: openai/gpt-6.2-sol, effort: high}]' })), full))
      .toEqual(['route recap runs a step: it needs a primary, not a rule']);
    // serve runs the knowledge curator (D-346): route `curator`, Anthropic with an effort.
    expect(routeProblems(parseModels(file(rows)), { curator: true })).toEqual(['no route curator']);
    expect(routeProblems(parseModels(file({ ...rows, curator: opus })), { curator: true })).toEqual([]);
    expect(routeProblems(models, { curator: true })).toEqual([]);
    expect(routeProblems(models, { retrospective: { codexModels: ['gpt-6.2-sol'] } })).toEqual([]);
    expect(routeProblems(parseModels(file(rows)), { retrospective: { codexModels: [] } }))
      .toEqual(['route retrospective: no enabled codex rung']);
    // chat and attach run sessions only.
    expect(routeProblems(parseModels(file({ lead: opus, lead_thorough: opus })), { sessions: true })).toEqual([]);
    // serve runs missions by name on route `mission` (D-305): it must be there, Anthropic with an effort, and its codex
    // rung on a model the codex driver runs (D-307)
    const missions = { ...full, missions: { codexModels: ['gpt-6.2-sol', 'gpt-6.2-astra'] } };
    expect(routeProblems(models, missions)).toEqual([]);
    expect(routeProblems(parseModels(file(rows)), missions)).toEqual(['no route mission', 'no route review']);
    // and the cross-vendor review's route (D-309): a codex rung on a model the driver runs, and a claude-plans rung
    const review = 'rule: other_vendor, ladder: [{lane: codex, model: openai/gpt-6.2-sol, effort: high}, {lane: claude-plans, model: anthropic/claude-opus-5-5, effort: high}]';
    rows['review'] = review;
    expect(routeProblems(parseModels(file({ ...rows, review: 'rule: other_vendor, ladder: [{lane: codex, model: openai/gpt-7, effort: high}]' })), missions))
      .toEqual(['no route mission', 'route review: the codex driver does not run gpt-7 (gpt-6.2-sol, gpt-6.2-astra)',
        'route review: no enabled claude-plans rung (it reviews Codex\'s missions)']);
    expect(routeProblems(parseModels(file({ ...rows, review: 'rule: other_vendor, ladder: [{lane: codex, model: openai/gpt-6.2-sol, effort: high, enabled: false}, {lane: claude-plans, model: anthropic/claude-opus-5-5, effort: high}]' })), missions))
      .toEqual(['no route mission', 'route review: no enabled codex rung (it reviews Claude\'s missions)']);
    const mission = (ladder: string): Record<string, string> => ({ ...rows, mission: `primary: anthropic/claude-opus-5-5, effort: medium, ladder: ${ladder}` });
    expect(routeProblems(parseModels(file(mission('[claude-plans, {lane: codex, model: openai/gpt-6.2-sol, effort: medium}]'))), missions)).toEqual([]);
    expect(routeProblems(parseModels(file(mission('[claude-plans, {lane: codex, model: openai/gpt-7, effort: medium}]'))), missions))
      .toEqual(['route mission: the codex driver does not run gpt-7 (gpt-6.2-sol, gpt-6.2-astra)']);
    expect(routeProblems(parseModels(file(mission('[claude-plans, {lane: codex, model: openai/gpt-7, effort: medium, enabled: false}]'))), missions)).toEqual([]);
    expect(routeProblems(parseModels(file({ ...rows, mission: 'primary: openai/gpt-6.2-sol, effort: medium, ladder: [codex]' })), missions))
      .toEqual(['route mission is not an Anthropic route with an effort']);
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-models-'));
    try {
      expect(() => loadCheckedModels(dir, full)).toThrow(/^models\.yaml: .*ENOENT/);
      writeFileSync(join(dir, 'models.yaml'), file(noRecap));
      expect(() => loadCheckedModels(dir, full)).toThrow('models.yaml: no route recap');
      writeFileSync(join(dir, 'models.yaml'), 'routes:\n  a: {primary: anthropic/claude-opus-5-5, ladder: [claude-plans]}\n');
      expect(() => loadCheckedModels(dir, full)).toThrow(/^models\.yaml: route a: .*explicit effort/);
      writeFileSync(join(dir, 'models.yaml'), file(rows));
      expect(loadCheckedModels(dir, full).routes['writer']?.primary).toEqual({ provider: 'google', model: 'gemini-x' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the sectioned flow parser: comments, continuation lines, and errors', () => {
    expect(parseFlowYamlSections('# c\ntop: 1\nsec:\n  a: {x: [1,\n     2]}  # c\n  b: "q # not a comment"\n', 't'))
      .toEqual({ top: 1, sec: { a: { x: [1, 2] }, b: 'q # not a comment' } });
    expect(() => parseFlowYamlSections('  a: 1\n', 't')).toThrow(/outside a section/);
    expect(() => parseFlowYamlSections('sec:\nnext: 1\n', 't')).toThrow(/empty section/);
    expect(() => parseFlowYamlSections('sec:\n', 't')).toThrow(/empty section/);
    expect(() => parseFlowYamlSections('sec:\n  a:\n', 't')).toThrow(/no value/);
  });
});

describe('eval route override (sbrain eval --model)', () => {
  it('swaps the model on the route\'s provider, keeps its effort unless given, drops nothing else', () => {
    const o = overrideRoute(defaultRoutes(), 'qreader=claude-sonnet-5-5');
    expect(o['qreader']).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium' });
    expect(o['recap']).toEqual(defaultRoutes()['recap']);
    expect(overrideRoute(defaultRoutes(), 'qreader=anthropic/claude-sonnet-5-5@high')['qreader']).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high' });
    expect(overrideRoute(defaultRoutes(), 'writer=gemini-3.6-flash')['writer']).toEqual({ provider: 'google', model: 'gemini-3.6-flash', thinking: 'low' });
    expect(defaultRoutes()['qreader']?.model).toBe('claude-opus-5-5'); // not mutated
    // a step route's codex rung, measured by the lane-quality eval (plan W3, D-312); no other provider change
    expect(overrideRoute(defaultRoutes(), 'qreader=openai/gpt-6.2-sol')['qreader']).toEqual({ provider: 'openai', model: 'gpt-6.2-sol', effort: 'medium' });
    expect(() => overrideRoute(defaultRoutes(), 'qreader=google/gemini-4-hydrogen')).toThrow(/runs anthropic/);
    expect(() => overrideRoute(defaultRoutes(), 'writer=openai/gpt-6.2-sol@medium')).toThrow(/runs google/);
    expect(() => overrideRoute(defaultRoutes(), 'nope=claude-sonnet-5-5')).toThrow(/unknown route/);
    expect(() => overrideRoute(defaultRoutes(), 'qreader=claude-sonnet-5-5@huge')).toThrow(/bad effort/);
    expect(() => overrideRoute(defaultRoutes(), 'writer=gemini-x@high')).toThrow(/bad effort/);
    expect(() => overrideRoute(defaultRoutes(), 'qreader')).toThrow(/<route>=<model>/);
  });
});

describe('cassette-model guard (plan W2)', () => {
  // The cassette key has no model (D-161), so only this test ties the recorded eval traffic to the route's model.
  const primary = defaultRoutes()['qreader']?.model;
  for (const suite of SUITES.filter((x) => x !== 'voice')) {
    it(`${suite}: every cassette was answered by the qreader primary (${primary})`, () => {
      const dir = cassetteDirOf(suite);
      const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
      expect(files.length).toBeGreaterThan(0);
      const off = files.map((f) => [f, (JSON.parse(readFileSync(join(dir, f), 'utf8')) as { usage?: { model?: string } }).usage?.model] as const)
        .filter(([, m]) => m !== primary);
      expect(off, `re-record with: sbrain eval ${suite} --llm record`).toEqual([]);
    });
  }
});

describe('judge cassette-model guard (D-351)', () => {
  // The voice eval's judge: every recorded verdict was answered by the `judge` route's primary.
  it(`voice: every judge cassette was answered by the judge primary (${defaultRoutes()['judge']?.model})`, () => {
    const dir = cassetteDirOf('voice');
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith('judge-')) : [];
    const off = files.map((f) => [f, (JSON.parse(readFileSync(join(dir, f), 'utf8')) as { usage?: { model?: string } }).usage?.model] as const)
      .filter(([, m]) => m !== defaultRoutes()['judge']?.model);
    expect(off, 're-record with: sbrain eval voice --llm record').toEqual([]);
  });
});

describe('Writer cassette-model guard (plan W1)', () => {
  // As for the Q-reader: the cassette key has no model (D-161), so only this ties the recorded Writer drafts (replay
  // scenarios, synthetic steps, any eval) to the `writer` route's model. A recording carries
  // the model Google reported (`modelVersion`), which is what is compared.
  const route = defaultRoutes()['writer'];
  // agy (the gemini-plan lane, D-354) reports the model it ran with the thinking level as suffix (gemini-4-hydrogen-low)
  const allowed = [route?.model, route?.retry].filter((m): m is string => m !== undefined)
    .flatMap((m) => [m, agyModel(m, route?.thinking)]);
  // The route moved to Gemini 4 Hydrogen on 2026-12-07 (D-311) with no live re-recording: drafts recorded before that,
  // on the old route's models (3.5 Flash-Lite, and 3.5 Flash, which reported itself as gemini-3.6-flash, D-147), stay
  // until the scenarios are re-recorded (STATUS, owner live checks). Anything recorded since must be on the route.
  const MOVED = Date.parse('2026-12-07T00:00:00Z');
  const OLD_ROUTE = ['gemini-3.5-flash-lite', 'gemini-3.6-flash'];
  const ROOTS = [join(FIXTURES_DIR, 'scenarios/cassettes'), join(FIXTURES_DIR, 'synthetic/cassettes'),
    fileURLToPath(new URL('../../evals/cassettes/', import.meta.url))];
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : f.endsWith('.json') ? [p] : [];
  });
  interface Recorded { route?: string; note?: string; recorded_at?: string; usage?: { model?: string } }
  const recordings = ROOTS.flatMap(files).map((p) => [relative(FIXTURES_DIR, p), JSON.parse(readFileSync(p, 'utf8')) as Recorded] as const)
    // A cassette with a `note` is a hand-written stand-in (D-263): no model answered it.
    .filter(([, c]) => c.route === 'writer' && c.note === undefined);

  const onRoute = (c: Recorded): boolean => {
    const model = c.usage?.model;
    if (model === undefined) return false;
    return allowed.includes(model) || (OLD_ROUTE.includes(model) && Date.parse(c.recorded_at ?? '') < MOVED);
  };

  it(`every recorded Writer draft was answered by the writer route's model (${allowed.join(', ')}), or predates its move`, () => {
    // Recorded live on 2026-12-08 through the gemini-plan lane (agy, gemini-4-hydrogen-low): the scenarios' drafts and the
    // voice suite's.
    const off = recordings.filter(([, c]) => !onRoute(c)).map(([f, c]) => [f, c.usage?.model, c.recorded_at]);
    expect(off, 're-record with: sbrain replay <scenario> --llm record').toEqual([]);
  });

  it('the guard rejects a recording on another model, or one on the old route made after the move', () => {
    const now = new Date().toISOString();
    const judge = onRoute;
    expect(judge({ usage: { model: route?.model ?? '' }, recorded_at: now })).toBe(true);
    expect(judge({ usage: { model: `${route?.model ?? ''}-low` }, recorded_at: now })).toBe(true); // through agy
    expect(judge({ usage: { model: `${route?.model ?? ''}-high` }, recorded_at: now })).toBe(false); // not the route's level
    expect(judge({ usage: { model: 'gemini-4-neon' }, recorded_at: now })).toBe(false);
    expect(judge({ usage: { model: 'gemini-3.5-flash-lite' }, recorded_at: now })).toBe(false);
    expect(judge({ usage: { model: 'gemini-3.5-flash-lite' }, recorded_at: '2026-12-04T15:28:15.793Z' })).toBe(true);
    expect(judge({ usage: { model: 'gemini-3.5-flash-lite' } })).toBe(false);
    expect(judge({ recorded_at: '2026-12-04T15:28:15.793Z' })).toBe(false);
  });
});
