// The stream-json reader's live events (D-428, D-434): an assistant text block is a `text` event, a tool call carries a
// label (the Bash description, a file path, an MCP tool's name), a `stream_event` text delta is a `delta`; a
// subagent's words are not the session's. Then an owner turn's live view end to end through the Claude driver: a
// stand-in `claude` prints a text block and a labelled tool call, the view gets them, and the owner's Stop (the signal)
// kills the turn with no fresh fallback run.

import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { claudeDriver } from '../src/harness/claude-driver.js';
import { StreamState, TOOL_LABEL_MAX, toolLabel, type ClaudeCliEngine } from '../src/harness/claude.js';
import type { DriverEvent } from '../src/harness/driver.js';
import { runAgentTurn } from '../src/harness/session.js';
import { liveEventOf } from '../src/serve/ownerturn.js';

const assistant = (content: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: 'assistant', message: { id: 'msg_1', model: 'claude-opus-5-5', content }, parent_tool_use_id: null, ...extra });
const delta = (text: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, parent_tool_use_id: null, ...extra });

describe('stream-json live events', () => {
  it('an assistant text block gives a text event; a tool_use gives its label; a stream_event delta gives a delta', () => {
    const events: DriverEvent[] = [];
    const s = new StreamState(undefined, (e) => events.push(e));
    s.line(JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1' } } }));
    s.line(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } } }));
    s.line(delta('Look'));
    s.line(delta('ing now.'));
    s.line(assistant([{ type: 'text', text: 'Looking now.' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git log -1', description: 'Show the last commit' } },
      { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/work/notes/a.md' } },
      { type: 'tool_use', id: 't3', name: 'mcp__sbrain__memory_search', input: { query: 'x' } },
      { type: 'tool_use', id: 't4', name: 'Bash', input: { command: 'ls' } },
      { type: 'text', text: '   ' }]));
    expect(events).toEqual([
      { kind: 'delta', text: 'Look' }, { kind: 'delta', text: 'ing now.' },
      { kind: 'text', text: 'Looking now.' },
      { kind: 'tool_call', name: 'Bash', item: 'tool_use', label: 'Show the last commit' },
      { kind: 'tool_call', name: 'Read', item: 'tool_use', label: 'Read /work/notes/a.md' },
      { kind: 'tool_call', name: 'mcp__sbrain__memory_search', item: 'tool_use', label: 'Searching the memory: x' },
      { kind: 'tool_call', name: 'Bash', item: 'tool_use' }, // no description: nothing better than the name
    ]);
    expect(s.toolCalls).toEqual(['Bash', 'Read', 'mcp__sbrain__memory_search', 'Bash']);
  });

  it('a subagent\'s words are not the session\'s; its tool calls still count', () => {
    const events: DriverEvent[] = [];
    const s = new StreamState(undefined, (e) => events.push(e));
    s.line(delta('inner', { parent_tool_use_id: 'toolu_1' }));
    s.line(assistant([{ type: 'text', text: 'inner words' }, { type: 'tool_use', id: 't9', name: 'Grep', input: { pattern: 'TODO' } }],
      { parent_tool_use_id: 'toolu_1' }));
    expect(events).toEqual([{ kind: 'tool_call', name: 'Grep', item: 'tool_use', label: 'Grep TODO' }]);
  });

  it('a failed result keeps its HTTP status (the warm process classifies it)', () => {
    const s = new StreamState();
    s.line(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 402, result: 'sbrain_plan_shed' }));
    expect(s.result).toMatchObject({ isError: true, apiErrorStatus: 402 });
    s.line(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }));
    expect(s.result?.apiErrorStatus).toBeNull();
  });

  it('labels are one bounded line; MCP names lose their server; unknown tools have none', () => {
    expect(toolLabel('Bash', { description: 'Run\n  the   tests' })).toBe('Run the tests');
    const long = toolLabel('Task', { description: 'x'.repeat(500) }) ?? '';
    expect(long.length).toBe(TOOL_LABEL_MAX);
    expect(long.endsWith('…')).toBe(true);
    expect(toolLabel('mcp__claude_ai_Gmail__search', {})).toBe('search');
    expect(toolLabel('mcp__sbrain__message_find', { from: 'Alex', source: 'slack' })).toBe('Looking up messages: Alex');
    expect(toolLabel('mcp__sbrain__memory_get', { id: 'x' })).toBe('Reading a message and its thread');
    expect(toolLabel('mcp__broken', {})).toBeUndefined();
    expect(toolLabel('WebFetch', { url: 'https://example.org/a' })).toBe('WebFetch https://example.org/a');
    expect(toolLabel('TodoWrite', { todos: [] })).toBeUndefined();
    expect(toolLabel('Edit', null)).toBeUndefined();
  });

  it('the live view shows text and tool labels only (serve/ownerturn.ts liveEventOf)', () => {
    expect(liveEventOf({ kind: 'text', text: 'hi' })).toEqual({ kind: 'text', text: 'hi' });
    expect(liveEventOf({ kind: 'tool_call', name: 'Bash', label: 'List files' })).toEqual({ kind: 'tool', label: 'List files' });
    expect(liveEventOf({ kind: 'tool_call', name: 'Write', paths: ['/k/notes/x.md'] })).toEqual({ kind: 'tool', label: 'Write /k/notes/x.md' });
    expect(liveEventOf({ kind: 'tool_call', name: 'mcp__sbrain__message_find' })).toEqual({ kind: 'tool', label: 'Looking up messages' });
    expect(liveEventOf({ kind: 'tool_call', name: 'Bash' })).toEqual({ kind: 'tool', label: 'Bash' });
    expect(liveEventOf({ kind: 'delta', text: 'h' })).toBeNull();
    expect(liveEventOf({ kind: 'started', model: 'm' })).toBeNull();
    expect(liveEventOf({ kind: 'finished', isError: false })).toBeNull();
  });
});

describe('an owner turn\'s live view through the Claude driver', () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-stream-test-')));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const ENGINE: ClaudeCliEngine = { kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:8790',
    credentials: { 'claude-a': { kind: 'oauth', token: 'sk-ant-oat01-fake-plan-a' } } };

  /** A stand-in `claude -p`: logs each start, prints a text block and a labelled Bash call, then waits to be killed. */
  function standIn(): { bin: string; starts: () => number } {
    const log = join(scratch, 'starts.log');
    writeFileSync(log, '');
    const js = join(scratch, 'stand-in.cjs');
    writeFileSync(js, `
      const fs = require('node:fs');
      process.stdin.resume();
      process.stdin.on('end', () => {
        fs.appendFileSync(${JSON.stringify(log)}, 'x');
        const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
        out({ type: 'system', subtype: 'init', tools: ['Bash'], mcp_servers: [], model: 'claude-opus-5-5' });
        out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Pushing the branch.' },
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 600', description: 'Push the branch' } }] } });
        setInterval(() => {}, 1000);
      });`);
    const bin = join(scratch, 'claude');
    writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`);
    chmodSync(bin, 0o755);
    return { bin, starts: () => readFileSync(log, 'utf8').length };
  }

  it('the view gets the text and the label; Stop kills the resumed turn and no fresh session is seeded', async () => {
    const r = standIn();
    const ctl = new AbortController();
    const seen: unknown[] = [];
    const started = Date.now();
    const t = await runAgentTurn(claudeDriver({ ...ENGINE, claudeBin: r.bin }), { sessionToken: 'S'.repeat(43),
      mcpUrl: 'http://127.0.0.1:8791/mcp', cwd: scratch, mode: 'quick', systemAppend: 'sys', idleMs: 60_000,
      engineSessionId: '0190e7a0-0000-7000-8000-00000000000a', prompts: { resume: 'next', fresh: 'first' }, signal: ctl.signal,
      onEvent: (e) => {
        const l = liveEventOf(e);
        if (l === null) return;
        seen.push(l);
        if (l.kind === 'tool') ctl.abort(); // the owner taps Stop while the push runs
      } });
    expect(seen).toEqual([{ kind: 'text', text: 'Pushing the branch.' }, { kind: 'tool', label: 'Push the branch' }]);
    expect(t).toMatchObject({ ok: false, resumed: true, toolCalls: ['Bash'] });
    expect(r.starts()).toBe(1); // a stopped resume is never re-run fresh
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
