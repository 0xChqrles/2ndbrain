// The lane configuration (core/lanes.ts, D-288; plan L1, L3, C9) and the per-lane env of both Claude spawners: a plan
// lane sets CLAUDE_CODE_OAUTH_TOKEN, the API lane ANTHROPIC_API_KEY, never both, and inherited copies never survive.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadInstanceConfig } from '../src/core/config.js';
import {
  claudeAuthEnv, claudeCredentials, claudeSecrets, codexAccounts, credentialFingerprint, defaultClaudeLane, defaultPlanLane, laneFingerprints,
  laneSummary, loadLanes, planACredentials, resolveClaudeAuth, type ClaudeCredentials,
} from '../src/core/lanes.js';
import { leadProcess, sessionEnv, type ClaudeCliEngine } from '../src/harness/claude.js';
import { claudeEnv } from '../src/runner/claude-cli.js';
import { StepError } from '../src/runner/engine.js';

const tmp = mkdtempSync(join(tmpdir(), 'sbrain-lanes-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const A = 'sk-ant-oat01-plan-a-test-token';
const B = 'sk-ant-oat01-plan-b-test-token';
const KEY = 'sk-ant-api03-console-test-key';
const ALL: ClaudeCredentials = { 'claude-a': { kind: 'oauth', token: A }, 'claude-b': { kind: 'oauth', token: B }, 'claude-api': { kind: 'apikey', key: KEY } };

function credsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmp, 'creds-'));
  for (const [n, v] of Object.entries(files)) writeFileSync(join(dir, n), v);
  return dir;
}

describe('loadLanes', () => {
  it('reads every lane from systemd credentials, in config order, with fingerprints and config-label accounts', async () => {
    const dataDir = mkdtempSync(join(tmp, 'data-'));
    for (const d of ['work', 'perso', 'Bad Name']) mkdirSync(join(dataDir, 'codex', d), { recursive: true });
    writeFileSync(join(dataDir, 'codex', 'not-a-dir'), '');
    const env = { SBRAIN_ENV: 'prod', SBRAIN_DATA_DIR: dataDir,
      CREDENTIALS_DIRECTORY: credsDir({ 'claude-oauth-token': `${A}\n`, 'claude-oauth-token-b': B, 'anthropic-api-key': KEY, 'gemini-api-key': 'AIza-test' }) };
    const lanes = await loadLanes(loadInstanceConfig(env), env);
    expect(lanes.claude.map((l) => [l.lane, l.account, l.auth.kind])).toEqual([
      ['claude-a', 'a', 'oauth'], ['claude-b', 'b', 'oauth'], ['claude-api', 'default', 'apikey']]);
    expect(lanes.claude[0]?.auth).toEqual({ kind: 'oauth', token: A }); // trimmed
    expect(lanes.claude[2]?.fingerprint).toBe(credentialFingerprint(KEY));
    expect(credentialFingerprint(KEY)).toMatch(/^[0-9a-f]{64}$/);
    expect(lanes.gemini).toEqual({ lane: 'gemini-api', account: 'default', credential: 'gemini-api-key', key: 'AIza-test' });
    expect(lanes.codex).toEqual([
      { lane: 'codex', account: 'perso', home: join(dataDir, 'codex', 'perso') },
      { lane: 'codex', account: 'work', home: join(dataDir, 'codex', 'work') }]);
    expect(laneFingerprints(lanes).get(credentialFingerprint(B))).toEqual({ lane: 'claude-b', account: 'b' });
    expect(laneFingerprints(lanes).size).toBe(3);
    expect(laneSummary(lanes)).toEqual({ claude: 'claude-a,claude-b,claude-api', gemini: true, codex: 'perso,work', gemini_plan: false });
    expect(JSON.stringify(laneSummary(lanes))).not.toContain(A);
    expect(claudeCredentials(lanes)).toEqual(ALL);
    expect(claudeCredentials(lanes, { plansOnly: true })).toEqual({ 'claude-a': ALL['claude-a'], 'claude-b': ALL['claude-b'] });
    expect(defaultPlanLane(lanes)).toEqual({ lane: 'claude-a', account: 'a' });
  });

  it('plan B and a Console key: plan B is the default lane; a Console key alone is the default (D-316)', async () => {
    const base = { SBRAIN_ENV: 'prod', SBRAIN_DATA_DIR: join(tmp, 'nowhere') };
    const bApi = { ...base, CREDENTIALS_DIRECTORY: credsDir({ 'claude-oauth-token-b': B, 'anthropic-api-key': KEY }) };
    expect(defaultPlanLane(await loadLanes(loadInstanceConfig(bApi), bApi))).toEqual({ lane: 'claude-b', account: 'b' });
    const api = { ...base, CREDENTIALS_DIRECTORY: credsDir({ 'anthropic-api-key': KEY }) };
    const lanes = await loadLanes(loadInstanceConfig(api), api);
    expect(lanes.claude.map((l) => l.lane)).toEqual(['claude-api']);
    expect(defaultPlanLane(lanes)).toEqual({ lane: 'claude-api', account: 'default' });
    expect(claudeCredentials(lanes, { plansOnly: true })).toEqual({}); // the eval and replay recordings stay on the plans
  });

  it('only plan A configured: one lane, as before; no codex directory: no codex account', async () => {
    const env = { SBRAIN_ENV: 'prod', SBRAIN_DATA_DIR: join(tmp, 'nowhere'), CREDENTIALS_DIRECTORY: credsDir({ 'claude-oauth-token': A, 'claude-oauth-token-b': '\n' }) };
    const lanes = await loadLanes(loadInstanceConfig(env), env);
    expect(claudeCredentials(lanes)).toEqual(planACredentials(A));
    expect(lanes.gemini).toBeNull();
    expect(lanes.codex).toEqual([]);
    expect(codexAccounts(join(tmp, 'nowhere'))).toEqual([]);
  });

  it('a credential that exists but cannot be read stops the load; a missing one is just not configured', async () => {
    const dir = credsDir({ 'claude-oauth-token': A });
    mkdirSync(join(dir, 'claude-oauth-token-b')); // EISDIR: readable by nobody as a file, whoever runs the test
    const env = { SBRAIN_ENV: 'prod', SBRAIN_DATA_DIR: join(tmp, 'nowhere'), CREDENTIALS_DIRECTORY: dir };
    await expect(loadLanes(loadInstanceConfig(env), env)).rejects.toThrow(/credential claude-oauth-token-b cannot be read/);
    if (process.getuid?.() !== 0) { // root reads a 0000 file anyway
      const locked = credsDir({ 'claude-oauth-token': A });
      chmodSync(locked, 0o700);
      writeFileSync(join(locked, 'anthropic-api-key'), KEY);
      chmodSync(join(locked, 'claude-oauth-token'), 0o000);
      const e2 = { ...env, CREDENTIALS_DIRECTORY: locked };
      await expect(loadLanes(loadInstanceConfig(e2), e2)).rejects.toThrow(/claude-oauth-token cannot be read: EACCES/);
    }
  });

  it('dev: SBRAIN_CRED_<NAME>, plus the older CLAUDE_CODE_OAUTH_TOKEN and GEMINI_API_KEY; prod ignores both conventions', async () => {
    const dataDir = join(tmp, 'nowhere');
    const dev = { SBRAIN_ENV: 'dev', SBRAIN_DATA_DIR: dataDir, CLAUDE_CODE_OAUTH_TOKEN: A, SBRAIN_CRED_CLAUDE_OAUTH_TOKEN_B: B,
      SBRAIN_CRED_ANTHROPIC_API_KEY: KEY, GEMINI_API_KEY: 'AIza-dev', ANTHROPIC_API_KEY: 'sk-ant-api-shell-must-not-count' };
    const lanes = await loadLanes(loadInstanceConfig(dev), dev);
    expect(claudeCredentials(lanes)).toEqual(ALL);
    expect(lanes.gemini?.key).toBe('AIza-dev');
    // SBRAIN_CRED_CLAUDE_OAUTH_TOKEN wins over the older name.
    const both = { ...dev, SBRAIN_CRED_CLAUDE_OAUTH_TOKEN: 'sk-ant-oat01-newer' };
    expect((await loadLanes(loadInstanceConfig(both), both)).claude[0]?.auth).toEqual({ kind: 'oauth', token: 'sk-ant-oat01-newer' });
    // A bare ANTHROPIC_API_KEY is never a lane.
    const shell = { SBRAIN_ENV: 'dev', SBRAIN_DATA_DIR: dataDir, ANTHROPIC_API_KEY: KEY };
    expect((await loadLanes(loadInstanceConfig(shell), shell)).claude).toEqual([]);
    const prod = { ...dev, SBRAIN_ENV: 'prod' };
    const none = await loadLanes(loadInstanceConfig(prod), prod);
    expect(none.claude).toEqual([]);
    expect(none.gemini).toBeNull();
  });
});

describe('lane selection and env', () => {
  it('defaults to the first configured plan, else the Console key; a named lane wins; an unconfigured one resolves to null', () => {
    expect(defaultClaudeLane(ALL)).toBe('claude-a');
    expect(defaultClaudeLane({ 'claude-api': { kind: 'apikey', key: KEY }, 'claude-b': { kind: 'oauth', token: B } })).toBe('claude-b');
    expect(defaultClaudeLane({})).toBeNull();
    // A Console key alone is the default lane (D-316, superseding D-289's "waiting beats paying").
    const apiOnly: ClaudeCredentials = { 'claude-api': { kind: 'apikey', key: KEY } };
    expect(defaultClaudeLane(apiOnly)).toBe('claude-api');
    expect(resolveClaudeAuth(apiOnly)).toEqual({ lane: 'claude-api', auth: { kind: 'apikey', key: KEY } });
    expect(resolveClaudeAuth(apiOnly, 'claude-api')?.lane).toBe('claude-api');
    expect(resolveClaudeAuth(ALL, 'claude-api')).toEqual({ lane: 'claude-api', auth: { kind: 'apikey', key: KEY } });
    expect(resolveClaudeAuth(planACredentials(A), 'claude-b')).toBeNull();
    expect(claudeAuthEnv({ kind: 'oauth', token: A })).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: A });
    expect(claudeAuthEnv({ kind: 'apikey', key: KEY })).toEqual({ ANTHROPIC_API_KEY: KEY });
    expect(() => claudeAuthEnv({ kind: 'oauth', token: 'a\nb' })).toThrow(/invalid/);
    expect(claudeSecrets(ALL)).toEqual([A, B, KEY]);
  });

  it('step engine (claude -p): the lane\'s one credential, never both; inherited and extra copies dropped', () => {
    const opts = { proxyUrl: 'http://127.0.0.1:8790', credentials: ALL, path: '/bin',
      extraEnv: { ANTHROPIC_API_KEY: 'leak', CLAUDE_CODE_OAUTH_TOKEN: 'leak', ANTHROPIC_AUTH_TOKEN: 'leak' } };
    const plan = claudeEnv(opts, { sessionToken: 't' }, '/tmp/h');
    expect(plan['CLAUDE_CODE_OAUTH_TOKEN']).toBe(A);
    expect(plan).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(plan).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    expect(claudeEnv(opts, { sessionToken: 't', lane: 'claude-b' }, '/tmp/h')['CLAUDE_CODE_OAUTH_TOKEN']).toBe(B);
    const api = claudeEnv(opts, { sessionToken: 't', lane: 'claude-api' }, '/tmp/h');
    expect(api['ANTHROPIC_API_KEY']).toBe(KEY);
    expect(api).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(api['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:8790'); // every lane goes through the metering proxy (D-243)
    expect(() => claudeEnv({ ...opts, credentials: planACredentials(A) }, { sessionToken: 't', lane: 'claude-api' }, '/tmp/h')).toThrow(StepError);
    // A Console key alone and no named lane: the Console key (D-316).
    const apiOnly = claudeEnv({ ...opts, credentials: { 'claude-api': ALL['claude-api']! } }, { sessionToken: 't' }, '/tmp/h');
    expect(apiOnly['ANTHROPIC_API_KEY']).toBe(KEY);
    expect(apiOnly).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    // No lane at all (a test engine): no credential, as before.
    const bare = claudeEnv({ proxyUrl: 'http://x', path: '/bin' }, { sessionToken: 't' }, '/tmp/h');
    expect(Object.keys(bare).filter((k) => /TOKEN|KEY/.test(k))).toEqual([]);
  });

  it('agent sessions: the lane\'s one credential over the parent\'s and laneEnv\'s, never both; direct mode keeps neither', () => {
    const parentEnv = { PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'parent', CLAUDE_CODE_OAUTH_TOKEN: 'parent', ANTHROPIC_AUTH_TOKEN: 'parent' };
    const laneEnv = { CLAUDE_CONFIG_DIR: '/c', ANTHROPIC_API_KEY: 'lane-leak', ANTHROPIC_AUTH_TOKEN: 'lane-leak' };
    const api = sessionEnv({ parentEnv, laneEnv, proxyUrl: 'http://p', auth: { kind: 'apikey', key: KEY }, sessionToken: 's' });
    expect(api['ANTHROPIC_API_KEY']).toBe(KEY);
    expect(api).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(api).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    expect(api['CLAUDE_CONFIG_DIR']).toBe('/c');
    const plan = sessionEnv({ parentEnv, laneEnv, proxyUrl: 'http://p', auth: { kind: 'oauth', token: B }, sessionToken: 's' });
    expect(plan['CLAUDE_CODE_OAUTH_TOKEN']).toBe(B);
    expect(plan).not.toHaveProperty('ANTHROPIC_API_KEY');

    const engine: ClaudeCliEngine = { kind: 'claude-cli', proxyUrl: 'http://p', credentials: ALL };
    const launch = { mcpUrl: 'http://m', mode: 'quick' as const, systemAppend: '', sessionToken: 's', cwd: '/w', parentEnv };
    expect(leadProcess(engine, launch).env['CLAUDE_CODE_OAUTH_TOKEN']).toBe(A);
    const onApi = leadProcess({ ...engine, lane: 'claude-api' }, launch).env;
    expect(onApi['ANTHROPIC_API_KEY']).toBe(KEY);
    expect(onApi).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(() => leadProcess({ ...engine, credentials: planACredentials(A), lane: 'claude-b' }, launch)).toThrow(/not configured/);
    expect(() => leadProcess({ ...engine, credentials: {} }, launch)).toThrow(/no Claude lane/);
    const direct = leadProcess({ ...engine, lane: 'claude-api' }, { ...launch, interactive: { sessionId: '00000000-0000-4000-8000-000000000000', direct: true },
      directConfigDir: '/login' }).env;
    for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']) expect(direct, k).not.toHaveProperty(k);
  });
});
