// `cassette` step engine (ARCHITECTURE.md §13.2 replay harness, D-74): recorded step traffic keyed by a stable
// hash of what the model would see. Replay never falls through to a live call: a miss fails closed. Recording
// wraps a live engine and writes one JSON file per step, named `<agent>-<key>.json`.
//
//   key = sha256(JCS({v: 1, route, system, input, schema}))
//
// `input` is taken through a JSON round trip first, which is exactly what the model is shown (renderPrompt), so
// a Date or an undefined member keys the same as its JSON form. Changing a charter, an input field or a schema
// changes the key: re-record (`sbrain runner record`), never edit keys by hand.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertJsonValue, jcsSha256 } from '../core/hash.js';
import { outputJsonSchema, StepError, type StepAuth, type StepEngine, type StepResult, type StepSpec, type StepUsage } from './engine.js';

export function stepKey(spec: StepSpec<unknown>): string {
  const input: unknown = spec.input === undefined ? null : JSON.parse(JSON.stringify(spec.input));
  const schema: unknown = JSON.parse(JSON.stringify(outputJsonSchema(spec.output)));
  const pre = { v: 1, route: spec.route, system: spec.system, input, schema };
  assertJsonValue(pre);
  return jcsSha256(pre).toString('hex');
}

export interface CassetteEntry {
  v: 1;
  agent: string;
  route: string;
  key: string;
  output: unknown;
  usage: StepUsage | null;
  recorded_at: string;
}

export interface CassetteOptions {
  dir: string;
  /**
   * `replay` (CI): a miss fails closed. `record`: run `inner` for every step and (over)write the entry.
   * `update`: replay hits, record misses only (after a charter or input change, re-records just what changed).
   */
  mode: 'replay' | 'record' | 'update';
  inner?: StepEngine;
  now?: () => Date;
}

export function cassettePath(dir: string, spec: StepSpec<unknown>): string {
  return join(dir, `${spec.agent}-${stepKey(spec)}.json`);
}

export function createCassetteEngine(opts: CassetteOptions): StepEngine {
  if (opts.mode !== 'replay' && !opts.inner) throw new Error(`cassette ${opts.mode} mode needs an inner engine`);
  return {
    name: `cassette-${opts.mode}`,
    async run<O>(spec: StepSpec<O>, auth: StepAuth): Promise<StepResult<O>> {
      const path = cassettePath(opts.dir, spec as StepSpec<unknown>);
      if (opts.inner && (opts.mode === 'record' || (opts.mode === 'update' && !existsSync(path)))) {
        const live = await opts.inner.run(spec, auth);
        const entry: CassetteEntry = {
          v: 1, agent: spec.agent, route: spec.route, key: stepKey(spec as StepSpec<unknown>), output: live.output,
          usage: live.usage ?? null, recorded_at: (opts.now?.() ?? new Date()).toISOString(),
        };
        mkdirSync(opts.dir, { recursive: true });
        writeFileSync(path, `${JSON.stringify(entry, null, 2)}\n`);
        return live;
      }
      let entry: CassetteEntry;
      try {
        entry = JSON.parse(readFileSync(path, 'utf8')) as CassetteEntry;
      } catch {
        throw new StepError('cassette_miss', `${spec.agent}: no cassette for key ${stepKey(spec as StepSpec<unknown>).slice(0, 16)}… in ${opts.dir}`);
      }
      const parsed = spec.output.safeParse(entry.output);
      if (!parsed.success) throw new StepError('invalid_output', `${spec.agent}: recorded output no longer validates; re-record`);
      return entry.usage ? { output: parsed.data, usage: entry.usage } : { output: parsed.data };
    },
  };
}
