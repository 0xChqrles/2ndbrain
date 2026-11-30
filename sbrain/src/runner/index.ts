// Public surface of the step runner for orch and `sbrain serve` (docs/m0-runtime.md "Step runner").
// No DB driver anywhere below this file (test/boundaries.test.ts).

export {
  StepError, isStop, outputJsonSchema, renderPrompt,
  type StepAgent, type StepAuth, type StepEngine, type StepErrorCode, type StepResult, type StepSpec, type StepUsage,
} from './engine.js';
export { ROUTES, createRoutedEngine, routeTarget, type Provider, type RouteTarget } from './routes.js';
export { createClaudeCliEngine, type ClaudeCliOptions } from './claude-cli.js';
export { createGeminiEngine, type GeminiOptions } from './gemini.js';
export { createCassetteEngine, stepKey, type CassetteEntry, type CassetteOptions } from './cassette.js';
export { createFakeEngine, type FakeCall, type FakeEngine, type FakeHandler } from './fake.js';
export { loadCharter, DEFAULT_SYSTEM_DIR } from './charters.js';
export { qreaderStep, quoteCheck, type QReadInput } from './steps/qreader.js';
export { cosCaseStep, type CosCaseInput } from './steps/cos.js';
export { checkDraft, dateLabels, draftMessage, writerStep, type DraftRequest, type DraftResult, type StyleHints, type WriterInput } from './steps/writer.js';
