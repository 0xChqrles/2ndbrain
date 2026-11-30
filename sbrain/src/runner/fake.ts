// `fake` step engine: scripted answers for tests. A handler per route (or per agent) returns the raw answer for
// each attempt; the answer goes through the same validation and single retry as a live engine.

import { validated, ZERO_STEP_USAGE, type StepAuth, type StepEngine, type StepResult, type StepSpec } from './engine.js';

export type FakeHandler = (input: unknown, ctx: { attempt: number; retryNote: string | null }) => unknown;

export interface FakeCall {
  agent: string;
  route: string;
  input: unknown;
  attempt: number;
  retryNote: string | null;
}

export interface FakeEngine extends StepEngine {
  readonly calls: FakeCall[];
}

export function createFakeEngine(handlers: Readonly<Record<string, FakeHandler>>): FakeEngine {
  const calls: FakeCall[] = [];
  return {
    name: 'fake',
    calls,
    async run<O>(spec: StepSpec<O>, _auth: StepAuth): Promise<StepResult<O>> {
      const handler = handlers[spec.route] ?? handlers[spec.agent];
      if (!handler) throw new Error(`fake engine: no handler for ${spec.route}`);
      let attempt = 0;
      return validated(spec, async (retryNote) => {
        calls.push({ agent: spec.agent, route: spec.route, input: spec.input, attempt, retryNote });
        const value = await handler(spec.input, { attempt: attempt++, retryNote });
        return { ok: true, value, usage: { ...ZERO_STEP_USAGE, provider: 'fake', model: null, attempts: 1 } };
      });
    },
  };
}
