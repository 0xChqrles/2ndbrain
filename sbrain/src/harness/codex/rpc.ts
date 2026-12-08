// The Codex app-server JSON-RPC client (plan step 4 C2, D-299; ARCHITECTURE §10.3, §12.1). Dependency-free: JSON-RPC
// 2.0 without the `jsonrpc` member, one JSON object per line on the child's stdio (`codex app-server`, default
// `--listen stdio://`), in both directions. The protocol types are vendored from the pinned CLI (./protocol/, README).
//   • Framing: stdout is decoded as UTF-8 across chunk boundaries and split on `\n`; a chunk may carry part of a frame
//     or several. A line that is not a JSON object is dropped and counted (`stats.dropped`), the stream goes on; a line
//     longer than MAX_LINE_CHARS ends the connection (a broken peer, not a big reply).
//   • Frames: `{id, method, params}` is a server request, `{method, params, emittedAtMs}` a notification (the server
//     stamps `emittedAtMs`, optional for older servers), `{id, result}` / `{id, error}` a response to ours. Fields
//     sbrain does not know are ignored; params are not validated at run time (the binary is pinned, the types checked
//     at each bump).
//   • Requests: integer ids from 1, correlated by id; a request can time out or be aborted locally, which says nothing
//     about whether the server acted on it: its late response is dropped, and the caller reads state (`thread/read`,
//     `thread/turns/list`) rather than re-send a request that has effects, such as `turn/start` (plan C5). A server
//     error is an RpcError with the server's code (-32001: overloaded, the request was not taken; -32600: invalid).
//   • Notifications: the methods in ServerNotificationMap reach `onNotification` in order, synchronously; any other
//     method is tolerated and counted (`stats.ignored`); `initialize` opts out of the noisy streaming ones.
//   • Server requests: answered by `serverRequests[method]` (./answers.ts has plan C3's auto-answers); a method with
//     no handler, or one outside ServerRequestMap, gets error -32600 at once, so no turn waits on a question nobody
//     answers. A handler that throws answers with its RpcError, else -32603.
//   • End: the child's exit (after STDIO_DRAIN_MS for stdout to drain, or at once once its pipes close), the end of
//     stdout, a write error or close() ends the connection: every pending request is rejected with RpcClosedError,
//     stdin is ended, and `done` resolves with the reason. The client never kills the child: the driver owns it, and a
//     halt kills its tree (core/children.ts, plan C5).

import type { ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { Logger } from '../../core/log.js';
import {
  SERVER_NOTIFICATION_METHODS, SERVER_REQUEST_METHODS,
  type ClientInfo, type ClientRequestMap, type InitializeResponse, type RequestId, type ServerNotificationMap, type ServerRequestMap,
} from './protocol/index.js';

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_INTERNAL_ERROR = -32603;
/** The app-server's "overloaded, retry with backoff" (the request was not taken) [R:coding-agents §3.2]. */
export const RPC_SERVER_OVERLOADED = -32001;

/** A line longer than this ends the connection: 64 Mi characters, far above a full `thread/read` [ASSUMPTION]. */
export const MAX_LINE_CHARS = 64 * 1024 * 1024;
/** After the child's exit, how long stdout may still drain before the connection ends (as harness/claude.ts). */
export const STDIO_DRAIN_MS = 2_000;

/**
 * Streaming notifications sbrain never reads, opted out at `initialize` (exact method names of the 0.173.0 union) so
 * the pipe carries the lifecycle events only. The final message comes from `item/completed` (an agentMessage item).
 */
export const NOISY_NOTIFICATIONS: readonly string[] = [
  'item/agentMessage/delta', 'item/plan/delta', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded',
  'item/reasoning/textDelta', 'item/commandExecution/outputDelta', 'item/fileChange/outputDelta', 'item/mcpToolCall/progress',
  'command/exec/outputDelta', 'process/outputDelta', 'turn/diff/updated', 'rawResponseItem/completed', 'rawResponse/completed',
];

/** The server answered a request with an error, or a handler of ours refused a server request. */
export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

/** The connection ended before the request was answered; whether the server acted on it is unknown. */
export class RpcClosedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'RpcClosedError';
  }
}

/** The request timed out or was aborted on our side; the server may still act on it (never re-send blindly, C5). */
export class RpcCancelledError extends Error {
  readonly why: 'timeout' | 'aborted';
  constructor(method: string, why: 'timeout' | 'aborted') {
    super(`${method}: ${why === 'timeout' ? 'timed out' : 'aborted'}`);
    this.name = 'RpcCancelledError';
    this.why = why;
  }
}

/** A notification sbrain reads, with the server's emission time (null from a server that does not stamp it). */
export type CodexNotification = {
  [K in keyof ServerNotificationMap]: { method: K; params: ServerNotificationMap[K]; emittedAtMs: number | null }
}[keyof ServerNotificationMap];

/** Answers to server requests, by method; the request id is passed for logging. */
export type ServerRequestHandlers = {
  [K in keyof ServerRequestMap]?: (params: ServerRequestMap[K]['params'], id: RequestId)
    => ServerRequestMap[K]['result'] | Promise<ServerRequestMap[K]['result']>;
};

export interface RpcOptions {
  onNotification?: (n: CodexNotification) => void;
  serverRequests?: ServerRequestHandlers;
  log?: Logger;
}

export interface CallOptions {
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
}

interface Pending {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  cleanup: () => void;
}

const NOTIFICATIONS: ReadonlySet<string> = new Set(SERVER_NOTIFICATION_METHODS);
const SERVER_REQUESTS: ReadonlySet<string> = new Set(SERVER_REQUEST_METHODS);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is RequestId => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

export class CodexRpc {
  readonly #input: Readable;
  readonly #output: Writable;
  readonly #o: RpcOptions;
  readonly #pending = new Map<string, Pending>();
  readonly #decoder = new StringDecoder('utf8');
  /** The pieces of the line not yet ended by `\n`, joined only once its newline comes (a frame in N chunks is O(N)). */
  #partial: string[] = [];
  #partialChars = 0;
  #nextId = 1;
  #closed: string | null = null;
  /** The pending close after a stdin write error, held for the grace so the child's exit (a better reason) wins. */
  #stdinTimer: NodeJS.Timeout | undefined;
  #resolveDone!: (reason: string) => void;
  /** Resolves with the reason once the connection has ended. */
  readonly done: Promise<string>;
  /** Frames dropped (not a JSON object, an unknown response id) and notifications ignored (a method sbrain does not read). */
  readonly stats = { dropped: 0, ignored: 0 };

  /**
   * Speaks over `input` (the server's stdout) and `output` (its stdin); see overChild for a spawned app-server.
   * `endGraceMs`: how long the end of `input` waits before it ends the connection, so that a better reason (overChild:
   * the child's exit code) can come first.
   */
  constructor(input: Readable, output: Writable, o: RpcOptions = {}, endGraceMs = 0) {
    this.#input = input;
    this.#output = output;
    this.#o = o;
    this.done = new Promise((resolve) => { this.#resolveDone = resolve; });
    input.on('data', this.#onData);
    input.once('end', () => {
      const rest = this.#closed === null ? this.#partial.join('') + this.#decoder.end() : '';
      this.#clearPartial();
      if (rest.trim() !== '') this.#onLine(rest); // a last frame with no newline
      if (endGraceMs <= 0) return this.close('app-server closed its stdout');
      const t = setTimeout(() => this.close('app-server closed its stdout'), endGraceMs);
      t.unref();
      void this.done.then(() => clearTimeout(t));
    });
    input.once('error', (e: Error) => this.close(`app-server stdout: ${e.message}`));
    // A write error (EPIPE) also waits endGraceMs: a child that has just exited closes its stdin before its exit is
    // seen, and the exit code is the better reason (overChild cancels this timer on exit).
    output.on('error', (e: Error) => {
      const reason = `app-server stdin: ${e.message}`;
      if (endGraceMs <= 0) return this.close(reason);
      if (this.#closed !== null || this.#stdinTimer !== undefined) return;
      this.#stdinTimer = setTimeout(() => this.close(reason), endGraceMs);
      this.#stdinTimer.unref();
      void this.done.then(() => clearTimeout(this.#stdinTimer));
    });
  }

  /**
   * A client over a spawned app-server's stdio (spawned with `stdio: ['pipe', 'pipe', …]`). The connection ends when
   * the child's pipes close, or STDIO_DRAIN_MS after it exits if a process it started still holds them; the reason
   * carries the exit code or signal. A spawn error ends it too.
   */
  static overChild(child: ChildProcess, o: RpcOptions = {}): CodexRpc {
    if (child.stdout === null || child.stdin === null) throw new Error('the app-server needs piped stdin and stdout');
    const rpc = new CodexRpc(child.stdout, child.stdin, o, STDIO_DRAIN_MS);
    let exited: string | null = null;
    child.once('exit', (code, signal) => {
      exited = `app-server exited (${signal === null ? `code ${code}` : `signal ${signal}`})`;
      clearTimeout(rpc.#stdinTimer); // the exit is the better reason than a write error that came first
      const t = setTimeout(() => rpc.close(exited!), STDIO_DRAIN_MS);
      t.unref();
      void rpc.done.then(() => clearTimeout(t));
    });
    child.once('close', () => rpc.close(exited ?? 'app-server closed its pipes'));
    child.once('error', (e: Error) => rpc.close(`app-server: ${e.message}`));
    return rpc;
  }

  get closed(): boolean {
    return this.#closed !== null;
  }

  /** One request; resolves with the result, rejects with RpcError, RpcCancelledError or RpcClosedError. */
  request<K extends keyof ClientRequestMap>(method: K, params: ClientRequestMap[K]['params'], o: CallOptions = {})
    : Promise<ClientRequestMap[K]['result']> {
    if (this.#closed !== null) return Promise.reject(new RpcClosedError(this.#closed));
    if (o.signal?.aborted === true) return Promise.reject(new RpcCancelledError(method, 'aborted'));
    const id = this.#nextId++;
    return new Promise<ClientRequestMap[K]['result']>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = (): void => this.#cancel(id, new RpcCancelledError(method, 'aborted'));
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        o.signal?.removeEventListener('abort', onAbort);
      };
      this.#pending.set(String(id), { method, resolve: resolve as (v: unknown) => void, reject, cleanup });
      if (o.timeoutMs !== undefined) timer = setTimeout(() => this.#cancel(id, new RpcCancelledError(method, 'timeout')), o.timeoutMs);
      o.signal?.addEventListener('abort', onAbort, { once: true });
      this.#send(params === undefined ? { id, method } : { id, method, params });
    });
  }

  /** A client notification (the protocol has one: `initialized`, sent by initialize()). */
  notify(method: 'initialized'): void {
    this.#send({ method });
  }

  /**
   * The handshake: `initialize` (no experimental API, the noisy notifications opted out), then `initialized`. Any
   * other request before it is refused by the server.
   */
  async initialize(clientInfo: ClientInfo, o: CallOptions & { optOut?: readonly string[] } = {}): Promise<InitializeResponse> {
    const r = await this.request('initialize', { clientInfo, capabilities: { experimentalApi: false, requestAttestation: false,
      optOutNotificationMethods: [...(o.optOut ?? NOISY_NOTIFICATIONS)] } }, o);
    this.notify('initialized');
    return r;
  }

  /** Ends the connection: rejects every pending request, ends the server's stdin, stops reading. Idempotent. */
  close(reason = 'closed by sbrain'): void {
    if (this.#closed !== null) return;
    this.#closed = reason;
    this.#input.off('data', this.#onData);
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const p of pending) {
      p.cleanup();
      p.reject(new RpcClosedError(reason));
    }
    try {
      this.#output.end();
    } catch {
      // the pipe is already gone
    }
    this.#resolveDone(reason);
  }

  #cancel(id: number, e: Error): void {
    const p = this.#pending.get(String(id));
    if (p === undefined) return;
    this.#pending.delete(String(id));
    p.cleanup();
    p.reject(e);
  }

  #send(msg: Record<string, unknown>): void {
    if (this.#closed !== null) return;
    this.#output.write(`${JSON.stringify(msg)}\n`);
  }

  // Only the incoming chunk is scanned for `\n`; the pieces before it are joined once, when their line ends. Scanning
  // a growing buffer from 0 on every chunk was quadratic in the frame size (a 40 MB `thread/read` cost ~1.8 s, D-300).
  readonly #onData = (chunk: Buffer | string): void => {
    if (this.#closed !== null) return;
    const s = typeof chunk === 'string' ? chunk : this.#decoder.write(chunk);
    let from = 0;
    let nl: number;
    while (this.#closed === null && (nl = s.indexOf('\n', from)) !== -1) {
      const head = s.slice(from, nl);
      from = nl + 1;
      const line = this.#partial.length === 0 ? head : this.#partial.join('') + head;
      this.#clearPartial();
      this.#onLine(line);
    }
    if (this.#closed !== null || from === s.length) return;
    const rest = from === 0 ? s : s.slice(from);
    this.#partial.push(rest);
    this.#partialChars += rest.length;
    if (this.#partialChars > MAX_LINE_CHARS) {
      this.#clearPartial();
      this.close(`app-server sent a line over ${MAX_LINE_CHARS} characters`);
    }
  };

  #clearPartial(): void {
    this.#partial = [];
    this.#partialChars = 0;
  }

  #onLine(line: string): void {
    const text = line.trim();
    if (text === '') return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      this.#drop('unparsable');
      return;
    }
    if (!isObject(msg)) return this.#drop('not_an_object');
    const method = typeof msg['method'] === 'string' ? msg['method'] : null;
    const id = msg['id'];
    if (method !== null && isId(id)) return void this.#onServerRequest(id, method, msg['params']);
    if (method !== null) return this.#onNotification(method, msg['params'], msg['emittedAtMs']);
    if (isId(id) && ('result' in msg || 'error' in msg)) return this.#onResponse(id, msg);
    this.#drop('unrecognised');
  }

  #drop(why: string, fields: Record<string, string | number> = {}): void {
    this.stats.dropped += 1;
    this.#o.log?.debug('codex_rpc_dropped', { why, ...fields });
  }

  #onResponse(id: RequestId, msg: Record<string, unknown>): void {
    const p = this.#pending.get(String(id));
    if (p === undefined) return this.#drop('unknown_response_id'); // a late answer to a cancelled request
    this.#pending.delete(String(id));
    p.cleanup();
    if (!('error' in msg)) return p.resolve(msg['result']);
    const err = msg['error'];
    if (isObject(err) && typeof err['code'] === 'number' && typeof err['message'] === 'string') {
      p.reject(new RpcError(err['code'], `${p.method}: ${err['message']}`, err['data']));
    } else {
      p.reject(new RpcError(RPC_INTERNAL_ERROR, `${p.method}: malformed error response`, err));
    }
  }

  #onNotification(method: string, params: unknown, emittedAtMs: unknown): void {
    if (!NOTIFICATIONS.has(method)) {
      this.stats.ignored += 1;
      return;
    }
    const n = { method, params, emittedAtMs: typeof emittedAtMs === 'number' ? emittedAtMs : null } as CodexNotification;
    try {
      this.#o.onNotification?.(n);
    } catch (e) {
      this.#o.log?.warn('codex_notification_handler_threw', { method, error: e instanceof Error ? e.message : String(e) });
    }
  }

  async #onServerRequest(id: RequestId, method: string, params: unknown): Promise<void> {
    const handler = SERVER_REQUESTS.has(method)
      ? (this.#o.serverRequests?.[method as keyof ServerRequestMap] as ((p: unknown, id: RequestId) => unknown) | undefined)
      : undefined;
    if (handler === undefined) {
      this.#o.log?.info('codex_server_request_refused', { method });
      return this.#send({ id, error: { code: RPC_INVALID_REQUEST, message: `sbrain does not handle ${method}` } });
    }
    try {
      const result = await handler(params, id);
      this.#send({ id, result: result ?? null });
    } catch (e) {
      const error = e instanceof RpcError
        ? { code: e.code, message: e.message, ...(e.data === undefined ? {} : { data: e.data }) }
        : { code: RPC_INTERNAL_ERROR, message: e instanceof Error ? e.message : String(e) };
      this.#o.log?.warn('codex_server_request_failed', { method, code: error.code });
      this.#send({ id, error });
    }
  }
}
