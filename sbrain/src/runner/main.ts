// `sbrain runner`: the step runtime (ARCHITECTURE.md §5.1, D-103). No DB driver: it reaches models only through the
// metering proxy, the Claude lanes' credentials passed to the `claude` child only. Orch uses the library (src/runner/index.ts); this entrypoint is
// the dev command that runs one step by hand and records cassettes:
//
//   sbrain runner step <qreader|cos|draft> --input <file.json> [--record <dir> | --replay <dir>]
// Inputs: qreader {event, candidates} (orch QReadEvent, QReadCandidates); cos: orch CosCaseInput; draft: DraftRequest.
//
// Env: SBRAIN_LLMPROXY_URL (default http://127.0.0.1:8790), SBRAIN_SESSION_TOKEN (a gate session token),
// the Claude lanes (core/lanes.ts: credentials claude-oauth-token, claude-oauth-token-b, anthropic-api-key; in dev
// SBRAIN_CRED_<NAME> or CLAUDE_CODE_OAUTH_TOKEN), SBRAIN_CLAUDE_BIN (default `claude`).
// Prints `{output, usage}` (or the DraftResult for `draft`) as JSON on stdout.

import { readFileSync } from 'node:fs';
import { loadInstanceConfig } from '../core/config.js';
import { claudeCredentials, loadLanes } from '../core/lanes.js';
import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';
import { createCassetteEngine } from './cassette.js';
import { createClaudeCliEngine } from './claude-cli.js';
import { StepError, type StepEngine } from './engine.js';
import { createGeminiEngine } from './gemini.js';
import { createRoutedEngine } from './routes.js';
import type { CosCaseInput, QReadCandidates, QReadEvent } from '../orch/ports.js';
import { cosCaseStep } from './steps/cos.js';
import { qreaderStep } from './steps/qreader.js';
import { draftMessage, type DraftRequest } from './steps/writer.js';

const log = createLogger('runner');

function flag(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export async function liveEngine(env: NodeJS.ProcessEnv = process.env): Promise<StepEngine> {
  const proxyUrl = env['SBRAIN_LLMPROXY_URL'] ?? 'http://127.0.0.1:8790';
  const credentials = claudeCredentials(await loadLanes(loadInstanceConfig(env), env), { plansOnly: true }); // steps: plans only (L6)
  return createRoutedEngine({
    anthropic: createClaudeCliEngine({ proxyUrl, command: env['SBRAIN_CLAUDE_BIN'] ?? 'claude', credentials }),
    google: createGeminiEngine({ proxyUrl }),
  });
}

export const main: EntryMain = async (argv) => {
  const [cmd, agent] = argv;
  const inputPath = flag(argv, '--input');
  if (cmd !== 'step' || !agent || !inputPath) {
    log.error('usage: sbrain runner step <qreader|cos|draft> --input <file.json> [--record <dir> | --replay <dir>]');
    return 2;
  }
  const record = flag(argv, '--record');
  const replay = flag(argv, '--replay');
  const engine = replay !== undefined ? createCassetteEngine({ dir: replay, mode: 'replay' })
    : record !== undefined ? createCassetteEngine({ dir: record, mode: 'record', inner: await liveEngine() })
      : await liveEngine();
  const auth = { sessionToken: process.env['SBRAIN_SESSION_TOKEN'] ?? '' };
  if (replay === undefined && auth.sessionToken === '') {
    log.error('SBRAIN_SESSION_TOKEN is not set');
    return 2;
  }
  const input: unknown = JSON.parse(readFileSync(inputPath, 'utf8'));
  try {
    let out: unknown;
    if (agent === 'qreader') {
      const q = input as { event: QReadEvent; candidates: QReadCandidates };
      out = await engine.run(qreaderStep(q.event, q.candidates), auth);
    } else if (agent === 'cos') out = await engine.run(cosCaseStep(input as CosCaseInput), auth);
    else if (agent === 'draft') out = await draftMessage(engine, input as DraftRequest, auth);
    else {
      log.error('unknown step', { agent });
      return 2;
    }
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  } catch (e) {
    if (e instanceof StepError) {
      log.error('step_failed', { agent, code: e.code, detail: e.message, status: e.status });
      return 1;
    }
    throw e;
  }
};
