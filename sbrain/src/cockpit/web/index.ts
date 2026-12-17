// The web cockpit as a module of `sbrain serve` (M3, issue #44; D-200): the HTTP server, the VAPID key pair and the
// push sender, the notifier wrapper that adds web push to every delivery, and the "Lead replied" push.

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import type { GateDeps } from '../../gate/gateway.js';
import type { Notifier, OwnerTurnPort } from '../../orch/ports.js';
import type { TurnLive } from '../../orch/turnlive.js';
import { pushAll, webPushNotifier } from './fanout.js';
import { createPushSender, loadOrCreateVapid, type PushSender } from './push.js';
import type { KnowledgeAskPort } from './knowledge/index.js';
import type { QuickWeb } from './quick.js';
import { createWebServer } from './server.js';

export interface WebOptions {
  host: string;
  port: number;
  /** The public https URL (`sbrain cockpit expose`, D-413): the pairing link, the VAPID subject and the web server's
   * same-origin check. */
  publicUrl?: string | null;
  /** Web push on (default true). */
  push?: boolean;
  /** VAPID `sub` (RFC 8292): a mailto: or https URL. Default: publicUrl, else a placeholder address. */
  pushSubject?: string | null;
  /** Test hook: the push transport. */
  fetch?: typeof fetch;
}

/**
 * The web cockpit's config (D-200): on by default on loopback (127.0.0.1:8792), where only `tailscale serve` (or the
 * laptop) reaches it and every page needs a paired device. SBRAIN_WEB=off turns it off; SBRAIN_WEB_HOST /
 * SBRAIN_WEB_PORT move it; SBRAIN_COCKPIT_URL is the public https URL (the pairing link, the same-origin check, the VAPID
 * subject); SBRAIN_WEB_PUSH=off turns push off; SBRAIN_WEB_PUSH_SUBJECT overrides the VAPID subject.
 */
export function webOptionsFromEnv(env: NodeJS.ProcessEnv): WebOptions | null {
  if (env['SBRAIN_WEB'] === 'off') return null;
  const port = Number(env['SBRAIN_WEB_PORT'] ?? 8792);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('SBRAIN_WEB_PORT is not a port');
  const url = env['SBRAIN_COCKPIT_URL'] ?? null;
  if (url !== null && !/^https:\/\/[a-z0-9.-]+(:\d+)?\/?$/i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(url)) {
    throw new Error('SBRAIN_COCKPIT_URL must be an https origin (or http://localhost in development)');
  }
  return { host: env['SBRAIN_WEB_HOST'] ?? '127.0.0.1', port, publicUrl: url?.replace(/\/+$/, '') ?? null,
    push: env['SBRAIN_WEB_PUSH'] !== 'off', pushSubject: env['SBRAIN_WEB_PUSH_SUBJECT'] ?? null };
}

export interface WebHandle {
  url: string;
  push: PushSender | null;
  /** Wraps the Telegram notifier: every delivery is also pushed; without Telegram the push is the delivery. */
  wrap(telegram: Notifier | null): Notifier;
  /** The owner-turn port's `replied` hook: "<Lead> replied" to every device. */
  replied: NonNullable<OwnerTurnPort['replied']>;
  stop(): Promise<void>;
}

export async function startWeb(o: WebOptions & { sql: Sql; gate: GateDeps; now: () => Date; dataDir: string; haltSentinel: string;
  killAll?: () => number; log?: Logger; knowledgeDir?: string | null; turnLive?: TurnLive | null; quick?: QuickWeb | null;
  knowledgeAsk?: KnowledgeAskPort | null }): Promise<WebHandle> {
  const keys = o.push === false ? null : loadOrCreateVapid(join(o.dataDir, 'web', 'vapid.json'));
  const subject = o.pushSubject ?? (o.publicUrl?.startsWith('https://') ? o.publicUrl : 'mailto:owner@sbrain.invalid');
  const push = keys ? createPushSender({ keys, subject, now: o.now, ...(o.fetch ? { fetch: o.fetch } : {}) }) : null;
  const server: Server = createWebServer({ sql: o.sql, gate: o.gate, now: o.now, haltSentinel: o.haltSentinel,
    pushPublicKey: keys?.publicKey ?? null, knowledgeDir: o.knowledgeDir ?? null, dataDir: o.dataDir, publicUrl: o.publicUrl ?? null, turnLive: o.turnLive ?? null, quick: o.quick ?? null, knowledgeAsk: o.knowledgeAsk ?? null, ...(o.killAll ? { killAll: o.killAll } : {}), ...(o.log ? { log: o.log } : {}) });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, o.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const host = o.host === '0.0.0.0' || o.host === '::' ? '127.0.0.1' : o.host;
  return {
    url: `http://${host}:${port}`,
    push,
    wrap: (telegram) => webPushNotifier({ sql: o.sql, telegram, push, now: o.now, ...(o.log ? { log: o.log } : {}) }),
    async replied(r) {
      if (!push) return;
      const line = r.text.replace(/\s+/g, ' ').trim();
      await pushAll(o.sql, push, { title: `${r.agentId} replied`, body: line.length > 160 ? `${line.slice(0, 159)}…` : line,
        url: `/thread/${r.threadId}`, tag: `thread-${r.threadId}` }, { now: o.now() });
    },
    stop: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
