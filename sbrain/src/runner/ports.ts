// The step runner behind orch's ports (src/orch/ports.ts): `QReader`, `WriterStep` and `RecapStep` on any
// StepEngine, so `sbrain serve` plugs them in directly:
//
//   const engine = createRoutedEngine({ anthropic: createClaudeCliEngine({ proxyUrl, credentials }),
//                                       google: createGeminiEngine({ proxyUrl }) });
//   orch.start({ ..., steps: createStepPorts(engine) });
//
// The Writer adapter returns the Writer's text as written (D-318, D-333). Engine errors (Google down) throw.

import type { QReadOutput, RecapOutput, WriterOutput } from '../core/protocol.js';
import type { QReader, RecapStep, StepAuth as OrchStepAuth, WriterStep } from '../orch/ports.js';
import { loadCharter } from './charters.js';
import type { StepAuth, StepEngine } from './engine.js';
import { burstStep, qreaderStep } from './steps/qreader.js';
import { recapStep } from './steps/recap.js';
import { writeDraft } from './steps/writer.js';

export interface StepPortsOptions {
  /** Charters directory (the deploy-owned system dir); default the repo's `system/`. */
  systemDir?: string;
}

export interface StepPorts {
  qreader: QReader;
  writer: WriterStep;
  recap: RecapStep;
}

export function createStepPorts(engine: StepEngine, opts: StepPortsOptions = {}): StepPorts {
  const charter = (agent: 'qreader' | 'writer' | 'recap'): string => (opts.systemDir ? loadCharter(agent, opts.systemDir) : loadCharter(agent));
  // The pick's lane and model (orch's runStep, D-293) go to the engine; each model call's usage goes back to the run.
  const auth = (a: OrchStepAuth): StepAuth => ({ sessionToken: a.sessionToken, ...(a.lane ? { lane: a.lane } : {}),
    ...(a.account !== undefined ? { account: a.account } : {}), ...(a.target ? { target: a.target } : {}) });
  const metered = (a: OrchStepAuth): StepEngine => (a.onUsage === undefined ? engine : {
    name: engine.name,
    async run(spec, au) {
      const r = await engine.run(spec, au);
      if (r.usage) a.onUsage?.(r.usage);
      return r;
    },
  });

  return {
    qreader: {
      async classifyBurst(events, candidates, a) {
        return (await metered(a).run(burstStep(events, candidates, charter('qreader')), auth(a))).output.readings;
      },
      async classify(event, candidates, a): Promise<QReadOutput> {
        return (await metered(a).run(qreaderStep(event, candidates, charter('qreader')), auth(a))).output;
      },
    },
    recap: {
      async capture(input, a): Promise<RecapOutput> {
        return (await metered(a).run(recapStep(input, charter('recap')), auth(a))).output;
      },
    },
    writer: {
      async draft(input, a): Promise<WriterOutput> {
        const r = await writeDraft(metered(a), input, auth(a), charter('writer'));
        return { v: 1, text: r.text };
      },
    },
  };
}
