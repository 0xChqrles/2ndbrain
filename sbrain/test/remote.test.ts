// Direct (Remote Control) Lead sessions (D-179, Q16; issue #43; D-273). Claude Code 2.1.332 enables Remote Control only
// on a full-scope login talking to api.anthropic.com, so a direct session drops the metering proxy and the subscription
// token, runs on the login's config directory (`sbrain lead login`), and keeps the gate session token for MCP. With
// sessions on the host (D-242) there is no mount and no Read deny any more: the Lead may read the login like anything
// else on the machine (D-239).

import { describe, expect, it } from 'vitest';
import { planACredentials } from '../src/core/lanes.js';
import { claudeArgs, leadProcess, type ClaudeCliEngine } from '../src/harness/claude.js';

const engine: ClaudeCliEngine = { kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:8790', credentials: planACredentials('sk-ant-oat01-x'.padEnd(40, 'x')) };
const SESSION_TOKEN = 'T'.repeat(43);
const SID = '00000000-0000-4000-8000-000000000000';

describe('direct (Remote Control) launch', () => {
  it('no proxy and no setup token; the login\'s config dir; the gate token kept; nothing else of the proxy path changes', () => {
    const lp = leadProcess(engine, { mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'thorough', systemAppend: 's',
      interactive: { sessionId: SID, remoteControl: 'Lead: runtime', direct: true },
      sessionToken: SESSION_TOKEN, cwd: '/r', directConfigDir: '/data/lead-login',
      parentEnv: { PATH: '/bin', HOME: '/h', CLAUDE_CODE_OAUTH_TOKEN: 'inherited' } });
    expect(lp.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(lp.env).not.toHaveProperty('ANTHROPIC_BASE_URL');
    expect(lp.env).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS');
    expect(lp.env).not.toHaveProperty('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'); // Remote Control needs its flags
    expect(lp.env['SBRAIN_SESSION_TOKEN']).toBe(SESSION_TOKEN);
    expect(lp.env['CLAUDE_CONFIG_DIR']).toBe('/data/lead-login');
    expect(lp.configDir).toBe('/data/lead-login');
    expect(lp.argv).toContain('--remote-control');
    expect(lp.argv).not.toContain('--settings');
    // Without direct: the proxy path, with the same argv.
    const proxied = leadProcess(engine, { mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'thorough', systemAppend: 's',
      interactive: { sessionId: SID, remoteControl: 'Lead: runtime' }, sessionToken: SESSION_TOKEN, cwd: '/r', parentEnv: { HOME: '/h' } });
    expect(proxied.env['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:8790');
    expect(proxied.argv).toEqual(lp.argv);
    expect(proxied.argv).toEqual(claudeArgs({ mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'thorough', systemAppend: 's',
      interactive: { sessionId: SID, remoteControl: 'Lead: runtime' } }));
    expect(() => leadProcess(engine, { mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'quick', systemAppend: 's', sessionToken: SESSION_TOKEN,
      cwd: '/r', interactive: { sessionId: SID, direct: true } })).toThrow(/login config directory/);
  });
});
