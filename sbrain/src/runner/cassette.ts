// `cassette` step engine (ARCHITECTURE.md §13.2 replay harness, D-74): recorded step traffic keyed by a stable
// hash of what the model would see. Replay never falls through to a live call: a miss fails closed. Recording
// wraps a live engine and writes one JSON file per step, named `<agent>-<key>.json`.
//
//   key = sha256(JCS({v: 1, route, system, input, schema}))
//
// With `stableIds`, UUIDs are replaced by `uuid:<n>` placeholders before keying (IdMap below), so a recording of the
// whole pipeline replays on a fresh database, whose ids are new.
//
// `input` is taken through a JSON round trip first, which is exactly what the model is shown (renderPrompt), so
// a Date or an undefined member keys the same as its JSON form. Changing a charter, an input field or a schema
// changes the key: re-record (`sbrain runner record`), never edit keys by hand.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertJsonValue, jcsSha256 } from '../core/hash.js';
import { outputJsonSchema, StepError, type StepAuth, type StepEngine, type StepResult, type StepSpec, type StepUsage } from './engine.js';

export function stepKey(spec: StepSpec<unknown>, ids?: IdMap): string {
  let input: unknown = spec.input === undefined ? null : JSON.parse(JSON.stringify(spec.input));
  let schema: unknown = JSON.parse(JSON.stringify(outputJsonSchema(spec.output)));
  let system = spec.system;
  if (ids) {
    // Input first: placeholders are numbered by first appearance in what the model is shown.
    input = ids.hide(input);
    schema = ids.hide(schema);
    system = ids.hide(system) as string;
  }
  const pre = { v: 1, route: spec.route, system, input, schema };
  assertJsonValue(pre);
  return jcsSha256(pre).toString('hex');
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const PLACEHOLDER_RE = /\buuid:(\d+)\b/g;

/**
 * Stable ids (D-TBD-int-3): database ids are random UUIDs, so a step recorded in one run never keys the same in
 * another. With `stableIds`, every UUID in the step's input, schema and system prompt is replaced by `uuid:<n>`,
 * numbered by first appearance, before keying; the recorded output is stored with the same placeholders and mapped
 * back to this run's ids on replay. Same flow, same order of ids → same key, across databases.
 */
export class IdMap {
  private readonly toPlaceholder = new Map<string, string>();
  private readonly toId = new Map<string, string>();

  hide(value: unknown): unknown {
    return walk(value, (s) => s.replace(UUID_RE, (id) => {
      const k = id.toLowerCase();
      let p = this.toPlaceholder.get(k);
      if (p === undefined) {
        p = `uuid:${this.toPlaceholder.size + 1}`;
        this.toPlaceholder.set(k, p);
        this.toId.set(p, k);
      }
      return p;
    }));
  }

  /** Placeholders this map doesn't know are left as they are (they match no id, so validation drops them). */
  reveal(value: unknown): unknown {
    return walk(value, (s) => s.replace(PLACEHOLDER_RE, (p) => this.toId.get(p) ?? p));
  }
}

function walk(value: unknown, f: (s: string) => string): unknown {
  if (typeof value === 'string') return f(value);
  if (Array.isArray(value)) return value.map((v) => walk(v, f));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [f(k), walk(v, f)]));
  }
  return value;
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
  /** Key on `uuid:<n>` placeholders instead of the run's own UUIDs (see IdMap). For whole-pipeline recordings. */
  stableIds?: boolean;
}

export function cassettePath(dir: string, spec: StepSpec<unknown>, ids?: IdMap): string {
  return join(dir, `${spec.agent}-${stepKey(spec, ids)}.json`);
}

export function createCassetteEngine(opts: CassetteOptions): StepEngine {
  if (opts.mode !== 'replay' && !opts.inner) throw new Error(`cassette ${opts.mode} mode needs an inner engine`);
  return {
    name: `cassette-${opts.mode}`,
    async run<O>(spec: StepSpec<O>, auth: StepAuth): Promise<StepResult<O>> {
      const ids = opts.stableIds === true ? new IdMap() : undefined;
      const key = stepKey(spec as StepSpec<unknown>, ids);
      const path = join(opts.dir, `${spec.agent}-${key}.json`);
      if (opts.inner && (opts.mode === 'record' || (opts.mode === 'update' && !existsSync(path)))) {
        const live = await opts.inner.run(spec, auth);
        const entry: CassetteEntry = {
          v: 1, agent: spec.agent, route: spec.route, key, output: ids ? ids.hide(live.output) : live.output,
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
        throw new StepError('cassette_miss', `${spec.agent}: no cassette for key ${key.slice(0, 16)}… in ${opts.dir}`);
      }
      const parsed = spec.output.safeParse(ids ? ids.reveal(entry.output) : entry.output);
      if (!parsed.success) throw new StepError('invalid_output', `${spec.agent}: recorded output no longer validates; re-record`);
      return entry.usage ? { output: parsed.data, usage: entry.usage } : { output: parsed.data };
    },
  };
}
