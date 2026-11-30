// Files on Slack messages (D-128, issue #55). Slack puts a `files` array on a message (a `file_share`, or any
// message with uploads); each file has `url_private_download`, which needs the user token and the `files:read`
// user scope (deploy/slack/manifest.yaml). Without that scope Slack answers with its HTML sign-in page instead of
// the file, which is recorded as `failed`.

import { z } from 'zod';
import { AttachmentTooLarge, readCapped, type AttachmentRef } from '../attachments.js';
import { permalink } from './normalize.js';
import type { RawSlack } from './raw.js';

const SlackFile = z.looseObject({
  id: z.string().min(1),
  name: z.string().nullish(),
  title: z.string().nullish(),
  mimetype: z.string().nullish(),
  size: z.number().int().nonnegative().nullish(),
  url_private_download: z.string().nullish(),
  permalink: z.string().nullish(),
  mode: z.string().nullish(), // 'tombstone' (deleted), 'hidden_by_limit' (free plan), 'external', …
});

export type SlackFileDownloader = (url: string, maxBytes: number, mime: string | null) => Promise<Uint8Array>;

/** The files of the message version a raw row holds (none for a delete). */
export function slackAttachmentRefs(raw: RawSlack, download: SlackFileDownloader | null): AttachmentRef[] {
  const m = raw.message as Record<string, unknown> & { subtype?: string; ts: string; thread_ts?: string };
  if (m.subtype === 'message_deleted') return [];
  const holder = (m.subtype === 'message_changed' ? m['message'] : m) as Record<string, unknown> | undefined;
  const files = z.array(z.unknown()).safeParse(holder?.['files']);
  if (!files.success) return [];
  const msgLink = permalink(raw.team_url, raw.channel, String(holder?.['ts'] ?? m.ts),
    typeof holder?.['thread_ts'] === 'string' ? holder['thread_ts'] : undefined);
  return files.data.flatMap((f): AttachmentRef[] => {
    const p = SlackFile.safeParse(f);
    if (!p.success) return [];
    const file = p.data;
    const url = file.mode === 'tombstone' || file.mode === 'hidden_by_limit' ? null : file.url_private_download ?? null;
    return [{
      fileKey: file.id,
      name: file.name ?? file.title ?? null,
      mime: file.mimetype ?? null,
      size: file.size ?? null,
      link: file.permalink ?? msgLink,
      fetch: url !== null && download !== null ? (max) => download(url, max, file.mimetype ?? null) : null,
    }];
  });
}

export interface FetchSlackFileOptions {
  userToken: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Only URLs under this prefix get the token (default Slack's file host). */
  allowedPrefix?: string;
}

/**
 * A downloader for `url_private_download` with the user token. The token is only ever sent to Slack's file host,
 * whatever a payload says the URL is.
 */
export function fetchSlackFile(opts: FetchSlackFileOptions): SlackFileDownloader {
  const doFetch = opts.fetch ?? fetch;
  const prefix = opts.allowedPrefix ?? 'https://files.slack.com/';
  return async (url, maxBytes, mime) => {
    if (!url.startsWith(prefix)) throw new Error('slack file: unexpected host');
    const res = await doFetch(url, {
      headers: { authorization: `Bearer ${opts.userToken}` },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
      redirect: 'follow', // fetch drops the authorization header on a cross-origin redirect
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`slack file: http_${res.status}`);
    }
    // A missing files:read scope or an expired token yields the sign-in page with status 200.
    if ((res.headers.get('content-type') ?? '').startsWith('text/html') && mime !== 'text/html') {
      await res.body?.cancel();
      throw new Error('slack file: got an HTML page');
    }
    const declared = Number(res.headers.get('content-length') ?? 'NaN');
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel();
      throw new AttachmentTooLarge();
    }
    return readCapped(res.body, maxBytes);
  };
}
