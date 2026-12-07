// The step runner behind orch's ports (src/orch/ports.ts): `QReader`, `CosStep` and `WriterStep` on any
// StepEngine, so `sbrain serve` plugs them in directly:
//
//   const engine = createRoutedEngine({ anthropic: createClaudeCliEngine({ proxyUrl, credentials }),
//                                       google: createGeminiEngine({ proxyUrl }) });
//   orch.start({ ..., steps: createStepPorts(engine) });
//
// The Writer adapter runs the draft check with its one retry (steps/writer.ts). When the second draft is still
// flagged it throws `draft_rejected` and remembers the case revision, so orch's own second try (WRITER_TRIES in
// src/orch/cases.ts) fails at once and the card falls back to the CoS's plain draft without two more model calls.
// Engine errors (Google down, timeout) are not remembered: orch's retry is a real retry for them.

import type { CaptureOutput, ContentSpec, CosCaseOutput, QReadOutput, WriterOutput } from '../core/protocol.js';
import type { CosStep, QReader, RecapStep, StepAuth as OrchStepAuth, WriterStep } from '../orch/ports.js';
import { loadCharter } from './charters.js';
import { StepError, type StepAuth, type StepEngine } from './engine.js';
import { cosCaseStep } from './steps/cos.js';
import { qreaderStep } from './steps/qreader.js';
import { recapStep } from './steps/recap.js';
import { writeChecked, type StyleHints } from './steps/writer.js';

export interface StepPortsOptions {
  /** Charters directory (the deploy-owned system dir); default the repo's `system/`. */
  systemDir?: string;
  /** The owner's style card for a spec's (lang, register). Default: no hints, no exemplars. */
  style?: (spec: ContentSpec) => StyleHints;
}

export interface StepPorts {
  qreader: QReader;
  cos: CosStep;
  writer: WriterStep;
  recap: RecapStep;
}

const REJECTED_MAX = 1000;

export function createStepPorts(engine: StepEngine, opts: StepPortsOptions = {}): StepPorts {
  const charter = (agent: 'qreader' | 'cos' | 'writer' | 'recap'): string => (opts.systemDir ? loadCharter(agent, opts.systemDir) : loadCharter(agent));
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
  const rejected = new Set<string>();

  return {
    qreader: {
      async classify(event, candidates, a): Promise<QReadOutput> {
        return (await metered(a).run(qreaderStep(event, candidates, charter('qreader')), auth(a))).output;
      },
    },
    cos: {
      async caseStep(input, a): Promise<CosCaseOutput> {
        return (await metered(a).run(cosCaseStep(input, charter('cos')), auth(a))).output;
      },
    },
    recap: {
      async capture(input, a): Promise<CaptureOutput> {
        return (await metered(a).run(recapStep(input, charter('recap')), auth(a))).output;
      },
    },
    writer: {
      async draft(input, a): Promise<WriterOutput> {
        const key = `${input.caseId}:${input.revision}`;
        if (rejected.has(key)) throw new StepError('draft_rejected', 'writer: this revision already failed the draft check');
        const r = await writeChecked(metered(a), { spec: input.spec, thread: input.thread, system: charter('writer'),
          recipient: input.recipient ?? null,
          ...(input.people !== undefined ? { people: input.people } : {}),
          ...(input.dates !== undefined ? { dates: input.dates } : {}),
          ...(opts.style ? { style: opts.style(input.spec) } : {}) }, auth(a));
        if (r.ok) return { v: 1, text: r.text };
        if (rejected.size >= REJECTED_MAX) rejected.clear();
        rejected.add(key);
        const scopes = r.writerFlags.flat().map((f) => f.scope ?? `${f.kind}: ${f.value}`).slice(0, 3);
        throw new StepError('draft_rejected', `writer: draft check failed twice (${scopes.join('; ')})`);
      },
    },
  };
}
