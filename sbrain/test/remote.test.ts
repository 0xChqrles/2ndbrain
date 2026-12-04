// Direct (Remote Control) Lead sessions (D-179, Q16; issue #43). Claude Code 2.1.332 enables Remote Control only on a
// full-scope login talking to api.anthropic.com, so a direct session drops the metering proxy and the subscription
// token, mounts only the login's credentials file, keeps the gate session token for MCP, and denies the Lead Read on
// its config directory. The live check of that deny against the real CLI went with the harness contract test (D-249).

import { describe, expect, it } from 'vitest';
import { claudeArgs, leadProcess, leadSettings, type ClaudeCliEngine } from '../src/harness/claude.js';

const engine: ClaudeCliEngine = { kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:8790', oauthToken: 'sk-ant-oat01-x'.padEnd(40, 'x'),
  isolation: { kind: 'docker', image: 'sbrain-agent:dev' } };
const SESSION_TOKEN = 'T'.repeat(43);

describe('direct (Remote Control) launch', () => {
  it('no proxy and no setup token; the credentials file is the only extra mount; Read on the config is denied', () => {
    const lp = leadProcess(engine, { kind: 'owner', mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'thorough', systemAppend: 's',
      interactive: { sessionId: '00000000-0000-4000-8000-000000000000', remoteControl: 'Lead: runtime', direct: true },
      sessionToken: SESSION_TOKEN, repoDir: '/r', sessionDir: '/s', loginCredentials: '/data/lead-login/.credentials.json',
      parentEnv: { PATH: '/bin', HOME: '/h', DATABASE_URL: 'postgres://secret', TELEGRAM_BOT_TOKEN: 'bot' } });
    expect(lp.childEnv).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(lp.childEnv).not.toHaveProperty('ANTHROPIC_BASE_URL');
    expect(lp.childEnv).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS');
    expect(lp.childEnv['SBRAIN_SESSION_TOKEN']).toBe(SESSION_TOKEN);
    expect(lp.childEnv).not.toHaveProperty('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'); // Remote Control needs its flags
    expect(lp.childEnv['DISABLE_TELEMETRY']).toBe('1');
    expect(lp.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    const mounts = lp.argv.flatMap((a, i) => (lp.argv[i - 1] === '--mount' ? [a] : []));
    expect(mounts).toEqual(['type=bind,source=/s,target=/session', 'type=bind,source=/r,target=/repo,readonly',
      'type=bind,source=/data/lead-login/.credentials.json,target=/session/.claude/.credentials.json']);
    expect(lp.argv.join(' ')).not.toMatch(/postgres|bot|oat01/);
    expect(lp.claudeArgv).toContain('--remote-control');
    expect(JSON.parse(lp.claudeArgv[lp.claudeArgv.indexOf('--settings') + 1] ?? '{}')).toMatchObject({
      permissions: { deny: ['Read(//session/.claude/**)'] }, disableWorkflows: true });
    // Without direct: the proxy path, unchanged.
    const proxied = claudeArgs({ kind: 'owner', mcpUrl: 'x', mode: 'quick', systemAppend: 's',
      interactive: { sessionId: '00000000-0000-4000-8000-000000000000', remoteControl: 'Lead: runtime' } });
    expect(proxied[proxied.indexOf('--settings') + 1]).toBe(leadSettings({}));
    expect(() => leadProcess(engine, { kind: 'owner', mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'quick', systemAppend: 's', sessionToken: SESSION_TOKEN,
      repoDir: '/r', interactive: { sessionId: '00000000-0000-4000-8000-000000000000', direct: true } })).toThrow(/credentials/);
  });
});
