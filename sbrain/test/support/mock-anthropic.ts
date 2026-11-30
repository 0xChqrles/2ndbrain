// A stand-in for the Anthropic Messages API, enough for the Claude Code CLI (2.1.332) to hold an interactive session:
// `POST /v1/messages` answered as SSE (the event shapes of spikes/s01-harness-container/host/host.mjs) or JSON, and
// `POST /v1/messages/count_tokens`. Scripted by the last user message, so a driven TUI exercises a built-in tool and a
// gate MCP tool:
//   text containing "README"  → text + a Read of /repo/README.md, then "DONE-README …" after the tool result
//   text containing "MEMORY"  → an mcp__sbrain__memory_search call, then "DONE-MEMORY …"
//   anything else             → "DONE-PLAIN-<n> …"
// Requests are recorded (model, tool names, whether the system prompt carries a marker) without bodies or headers.
// No real model is ever called.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockRequest {
  path: string;
  model: string | null;
  stream: boolean;
  tools: string[];
  /** The `kind` of reply the mock chose. */
  reply: 'readme-tool' | 'memory-tool' | 'after-tool' | 'plain' | 'aux';
  systemHas: Record<string, boolean>;
}

export interface MockAnthropic {
  url: string;
  requests: MockRequest[];
  close(): Promise<void>;
}

type Block = { type: string; text?: string; content?: unknown; tool_use_id?: string; name?: string; id?: string; input?: unknown };
type Msg = { role: string; content: string | Block[] };

const textOf = (c: Msg['content']): string => (typeof c === 'string' ? c : c.map((b) => (b.type === 'text' ? b.text ?? '' : '')).join('\n'));

export async function startMockAnthropic(opts: { host?: string; port?: number; systemMarkers?: readonly string[] } = {}): Promise<MockAnthropic> {
  const requests: MockRequest[] = [];
  let seq = 0;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body: { model?: string; stream?: boolean; tools?: { name?: string }[]; messages?: Msg[]; system?: unknown } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof body;
      } catch {
        // an empty or broken body: answered as a plain turn
      }
      const path = (req.url ?? '').split('?')[0] ?? '';
      if (req.method === 'POST' && path === '/v1/messages/count_tokens') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1234}');
        return;
      }
      if (req.method !== 'POST' || path !== '/v1/messages') {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"mock"}}');
        return;
      }
      const tools = (body.tools ?? []).map((t) => String(t.name ?? ''));
      const systemText = JSON.stringify(body.system ?? '');
      const systemHas = Object.fromEntries((opts.systemMarkers ?? []).map((m) => [m, systemText.includes(m)]));
      const msgs = body.messages ?? [];
      const last = msgs.at(-1);
      const lastBlocks = last && Array.isArray(last.content) ? last.content : [];
      const toolResult = lastBlocks.find((b) => b.type === 'tool_result');
      const lastUserText = [...msgs].reverse().find((m) => m.role === 'user' && !(Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result')));
      const asked = lastUserText ? textOf(lastUserText.content) : '';
      const n = ++seq;
      let reply: MockRequest['reply'];
      let blocks: Block[];
      if (!tools.includes('Read')) {
        reply = 'aux';
        blocks = [{ type: 'text', text: 'ok' }];
      } else if (toolResult) {
        reply = 'after-tool';
        const raw = typeof toolResult.content === 'string' ? toolResult.content : JSON.stringify(toolResult.content ?? '');
        const which = asked.includes('MEMORY') ? 'DONE-MEMORY' : 'DONE-README';
        blocks = [{ type: 'text', text: `${which} I looked (${raw.length} characters came back).` }];
      } else if (asked.includes('README')) {
        reply = 'readme-tool';
        blocks = [{ type: 'text', text: 'Let me read the README first.' },
          { type: 'tool_use', id: `toolu_mock_${n}`, name: 'Read', input: { file_path: '/repo/README.md' } }];
      } else if (asked.includes('MEMORY')) {
        reply = 'memory-tool';
        blocks = [{ type: 'tool_use', id: `toolu_mock_${n}`, name: 'mcp__sbrain__memory_search', input: { query: 'strategy' } }];
      } else {
        reply = 'plain';
        blocks = [{ type: 'text', text: `DONE-PLAIN-${n} A short answer from the mock API.` }];
      }
      requests.push({ path, model: body.model ?? null, stream: body.stream === true, tools, reply, systemHas });
      const stopReason = blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
      const id = `msg_mock_${n}`;
      const usage = { input_tokens: 100, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json', 'request-id': `req_mock_${n}` }).end(JSON.stringify({ id, type: 'message',
          role: 'assistant', model: body.model, content: blocks, stop_reason: stopReason, stop_sequence: null, usage: { ...usage, output_tokens: 20 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_mock_${n}` });
      const sse = (event: string, data: unknown): boolean => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      sse('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: body.model, content: [],
        stop_reason: null, stop_sequence: null, usage } });
      blocks.forEach((b, index) => {
        if (b.type === 'text') {
          sse('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
          sse('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
        } else {
          sse('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
          sse('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
        }
        sse('content_block_stop', { type: 'content_block_stop', index });
      });
      sse('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 20 } });
      sse('message_stop', { type: 'message_stop' });
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${opts.host ?? '127.0.0.1'}:${port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
