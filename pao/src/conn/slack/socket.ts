// Socket Mode (D-114, D-126; issue #45): the transport is an interface, the frame logic a pure-ish function.
//
// The default transport is Node's built-in WebSocket client (global `WebSocket`, Node ≥ 22), so the connector adds
// no dependency. Every `events_api` envelope is acked only after its raw row is committed (at-least-once); an
// unacked envelope is redelivered by Slack, and the history sweep covers anything lost while disconnected.

import { z } from 'zod';

export interface SocketConn {
  send(text: string): void;
  close(): void;
}

export interface SocketHandlers {
  onMessage(text: string): void;
  onClose(): void;
}

export interface SocketTransport {
  /** Resolves once the socket is open; rejects if it can't be opened. */
  connect(url: string, h: SocketHandlers): Promise<SocketConn>;
}

export const nodeWebSocketTransport: SocketTransport = {
  connect(url, h) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      let open = false;
      ws.addEventListener('open', () => {
        open = true;
        resolve({ send: (t) => ws.send(t), close: () => ws.close() });
      });
      ws.addEventListener('message', (e) => {
        if (typeof e.data === 'string') h.onMessage(e.data);
      });
      ws.addEventListener('error', () => {
        if (!open) reject(new Error('slack socket: connect failed'));
      });
      ws.addEventListener('close', () => {
        if (!open) reject(new Error('slack socket: closed before open'));
        h.onClose();
      });
    });
  },
};

const Frame = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('hello') }),
  z.looseObject({ type: z.literal('disconnect'), reason: z.string().optional() }),
  z.looseObject({ type: z.literal('events_api'), envelope_id: z.string().min(1), payload: z.unknown() }),
]);
const OtherEnvelope = z.looseObject({ envelope_id: z.string().min(1) });

export interface FrameHandlers {
  ack(envelopeId: string): void;
  /** Stores the event; throwing leaves the envelope unacked so Slack redelivers it. */
  onEvent(payload: unknown): Promise<void>;
  onHello(): void;
  onDisconnect(reason: string): void;
}

export type FrameOutcome = 'hello' | 'disconnect' | 'event' | 'event_failed' | 'acked_other' | 'ignored';

/** Handles one Socket Mode frame. Frame text is never logged (it carries message content). */
export async function handleFrame(text: string, h: FrameHandlers): Promise<FrameOutcome> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return 'ignored';
  }
  const f = Frame.safeParse(json);
  if (!f.success) {
    // slash_commands, interactive, …: the app subscribes to none, but an envelope must still be acked.
    const other = OtherEnvelope.safeParse(json);
    if (!other.success) return 'ignored';
    h.ack(other.data.envelope_id);
    return 'acked_other';
  }
  switch (f.data.type) {
    case 'hello':
      h.onHello();
      return 'hello';
    case 'disconnect':
      h.onDisconnect(f.data.reason ?? 'unknown');
      return 'disconnect';
    case 'events_api':
      try {
        await h.onEvent(f.data.payload);
      } catch {
        return 'event_failed';
      }
      h.ack(f.data.envelope_id);
      return 'event';
  }
}
