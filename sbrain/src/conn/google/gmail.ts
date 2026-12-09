// What the Gmail connector stores and how orch reads it (ARCHITECTURE §7.1–§7.3; D-365).
//
// The raw row is the Gmail message resource exactly as users.messages.get (format `full`) returned it, wrapped with the
// facts the connector learned from authenticated calls: the sign-in's label and the mailbox's own address
// (users.getProfile). normalizeGmail is then a pure function of the row: same row, same output; no I/O, no clock.
//
//   object key     `gmail:<label>:<message id>` (one version: a sent email is never edited)
//   thread key     `gmail:<label>:<thread id>`; the conversation is the thread (type `email` when the owner is a
//                  sender or a To/Cc recipient, else `email_list`: a list or a Bcc copy), titled with the subject
//   direction      `out` for the owner's own (label SENT, or From is the mailbox's address)
//   author         `email:<address>` (lowercased), with the From display name
//   text           the plain-text body (else the HTML body as text), CRLF made LF, the quoted reply cut where it is
//                  easy to find ("On … wrote:", "Le … a écrit :", "-----Original Message-----", a "From:" block
//                  after a rule, trailing "> " lines); the subject when the body is empty
//   no_triage      `promotions` / `social` for Gmail's categories: stored and searchable, never triaged or absorbed
//   own echo       an outbound email carrying the X-Sbrain-Idem header is one sbrain sent (gate/gmail.ts)
// Spam, trash, drafts and chats are never stored (the connector skips them).

import { z } from 'zod';
import { sha256 } from '../../core/hash.js';

export const SKIPPED_LABELS: ReadonlySet<string> = new Set(['SPAM', 'TRASH', 'DRAFT', 'CHAT']);
/** Gmail's categories that are stored but never triaged (owner directive for step 5). */
export const UNTRIAGED_CATEGORIES: Readonly<Record<string, string>> = { CATEGORY_PROMOTIONS: 'promotions', CATEGORY_SOCIAL: 'social' };
export const IDEM_HEADER = 'X-Sbrain-Idem';

const Header = z.looseObject({ name: z.string(), value: z.string() });
export interface GmailPart {
  mimeType?: string | undefined;
  filename?: string | undefined;
  headers?: { name: string; value: string }[] | undefined;
  body?: { data?: string | undefined; attachmentId?: string | undefined; size?: number | undefined } | undefined;
  parts?: GmailPart[] | undefined;
}
const Part: z.ZodType<GmailPart> = z.lazy(() => z.looseObject({
  mimeType: z.string().optional(),
  filename: z.string().optional(),
  headers: z.array(Header).optional(),
  body: z.looseObject({ data: z.string().optional(), attachmentId: z.string().optional(), size: z.number().optional() }).optional(),
  parts: z.array(Part).optional(),
}));

export const GmailMessage = z.looseObject({
  id: z.string().min(1),
  threadId: z.string().min(1),
  labelIds: z.array(z.string()).optional(),
  internalDate: z.string().regex(/^\d+$/),
  snippet: z.string().optional(),
  payload: Part,
});
export type GmailMessage = z.infer<typeof GmailMessage>;

export const RawGmail = z.strictObject({
  v: z.literal(1),
  label: z.string().min(1),
  /** The mailbox's own address (users.getProfile). */
  owner: z.string().min(3),
  message: GmailMessage,
});
export type RawGmail = z.infer<typeof RawGmail>;

/** raw_inbound.external_id: the Gmail message id (an email has one version). */
export function gmailExternalId(raw: Pick<RawGmail, 'message'>): string {
  return raw.message.id;
}

export function gmailThreadKey(label: string, threadId: string): string {
  return `gmail:${label}:${threadId}`;
}
export function gmailObjectKey(label: string, messageId: string): string {
  return `gmail:${label}:${messageId}`;
}
/** The connector key of a whole mailbox: the absorb pass reads a mailbox as one conversation (orch/absorb.ts). */
export function gmailMailboxKey(label: string): string {
  return `gmail:${label}`;
}

// ─────────────────────────────── headers and addresses ───────────────────────────────

export function headerMap(part: GmailPart): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of part.headers ?? []) {
    const k = h.name.toLowerCase();
    if (!(k in out)) out[k] = h.value;
  }
  return out;
}

export interface Address {
  name: string | null;
  email: string;
}

/** An address list header (`"A, B" <a@x>, b@y, Name <c@z>`) as addresses, lowercased; groups and junk are dropped. */
export function parseAddresses(value: string | undefined): Address[] {
  if (!value) return [];
  const out: Address[] = [];
  // Split on commas outside quotes and angle brackets.
  let cur = '', quoted = false, angle = 0;
  const parts: string[] = [];
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '<') angle++;
    else if (!quoted && ch === '>') angle = Math.max(0, angle - 1);
    if (ch === ',' && !quoted && angle === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  for (const p of parts) {
    const t = p.trim();
    if (t === '') continue;
    const m = /^(.*?)<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/.exec(t);
    if (m) {
      const name = (m[1] ?? '').trim().replace(/^"(.*)"$/, '$1').replace(/\\(.)/g, '$1').trim();
      out.push({ name: name === '' ? null : decodeWords(name), email: (m[2] ?? '').toLowerCase() });
    } else if (/^[^\s@]+@[^\s@]+$/.test(t)) {
      out.push({ name: null, email: t.toLowerCase() });
    }
  }
  return out;
}

/** RFC 2047 encoded words (`=?UTF-8?B?…?=`, `=?ISO-8859-1?Q?…?=`) decoded; Gmail usually decodes them already. */
export function decodeWords(s: string): string {
  return s.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=(\s+(?==\?))?/g, (_all, charset: string, enc: string, text: string) => {
    const bytes = enc.toUpperCase() === 'B' ? Buffer.from(text, 'base64')
      : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    return decodeBytes(bytes, charset);
  });
}

function decodeBytes(bytes: Buffer, charset: string | null): string {
  const cs = (charset ?? 'utf-8').toLowerCase().replace(/^"|"$/g, '');
  try {
    return new TextDecoder(cs === 'us-ascii' ? 'utf-8' : cs).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

// ─────────────────────────────── the body ───────────────────────────────

function charsetOf(part: GmailPart): string | null {
  const ct = headerMap(part)['content-type'] ?? '';
  const m = /charset\s*=\s*"?([^";\s]+)"?/i.exec(ct);
  return m?.[1] ?? null;
}

function partText(part: GmailPart): string {
  const data = part.body?.data;
  if (!data) return '';
  return decodeBytes(Buffer.from(data, 'base64url'), charsetOf(part));
}

function isAttachment(part: GmailPart): boolean {
  return (part.filename ?? '') !== '' || (headerMap(part)['content-disposition'] ?? '').toLowerCase().startsWith('attachment');
}

/** The first text/plain part that is not an attachment, else the first text/html one, depth first. */
function findBody(part: GmailPart, mime: string): GmailPart | null {
  if (part.mimeType === mime && !isAttachment(part)) return part;
  for (const p of part.parts ?? []) {
    const hit = findBody(p, mime);
    if (hit) return hit;
  }
  return null;
}

export function attachmentsOf(part: GmailPart): { name: string; mime: string | null; size: number | null }[] {
  const out: { name: string; mime: string | null; size: number | null }[] = [];
  const walk = (p: GmailPart): void => {
    if (isAttachment(p) && (p.filename ?? '') !== '') out.push({ name: p.filename ?? '', mime: p.mimeType ?? null, size: p.body?.size ?? null });
    for (const c of p.parts ?? []) walk(c);
  };
  walk(part);
  return out;
}

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** HTML as readable text: scripts and styles dropped, block ends as newlines, tags removed, entities decoded. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '\n') // the quoted reply
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') {
        const n = e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

/** The reply-header lines a client puts above the quoted message. */
const QUOTE_HEADS: readonly RegExp[] = [
  /^On .{1,200}wrote:\s*$/m,
  /^Le .{1,200}a écrit\s?:\s*$/m,
  /^-{2,}\s*Original Message\s*-{2,}\s*$/im,
  /^-{2,}\s*Message d'origine\s*-{2,}\s*$/im,
  /^_{10,}\s*\n(From|De)\s?:/m,
  /^(From|De)\s?: .+\n(Sent|Envoyé|Date)\s?: .+\n/m,
];

/**
 * The new part of a reply: cut at the first reply header found (a forward's content is kept: it is the point), and
 * the trailing `>` quote lines dropped. An "On … wrote:" split over two lines (Gmail wraps long ones) is found too.
 */
export function stripQuoted(text: string): string {
  let t = text.replace(/\r\n?/g, '\n');
  let cut = t.length;
  for (const re of QUOTE_HEADS) {
    const m = re.exec(t);
    if (m && m.index < cut && m.index > 0) cut = m.index;
  }
  // "On Tue, 8 Dec 2026 at 10:02, Alice <a@x>\nwrote:" (wrapped)
  const wrapped = /^(On|Le) [^\n]{1,200}\n[^\n]{0,120}(wrote|a écrit)\s?:\s*$/m.exec(t);
  if (wrapped && wrapped.index > 0 && wrapped.index < cut) cut = wrapped.index;
  t = t.slice(0, cut);
  const lines = t.split('\n');
  while (lines.length > 0 && /^\s*(>.*)?$/.test(lines[lines.length - 1] ?? '')) lines.pop();
  return lines.map((l) => l.replace(/[ \t]+$/, '')).join('\n').trim();
}

/** The message's text as orch stores it (see the header). */
export function gmailBody(m: GmailMessage): string {
  const plain = findBody(m.payload, 'text/plain');
  if (plain) return stripQuoted(partText(plain));
  const html = findBody(m.payload, 'text/html');
  if (html) return stripQuoted(htmlToText(partText(html)));
  return '';
}

// ─────────────────────────────── normalize ───────────────────────────────

export interface NormalizedGmail {
  kind: 'message';
  objectKey: string;
  objectVersion: 1;
  occurredAt: string;
  direction: 'in' | 'out';
  threadKey: string;
  conversation: { key: string; type: 'email' | 'email_list'; title: string | null };
  author: { kind: 'email'; id: string } | null;
  authorName: string | null;
  text: string;
  contentHash: string;
  permalink: string;
  mentionsOwner: boolean;
  badges: ('attachment')[];
  attachments: { name: string; mime: string | null; size: number | null }[];
  noTriage: string | null;
  /** The email carries sbrain's idempotency header: sbrain sent it (gate/gmail.ts). */
  ownEcho: boolean;
}

export function normalizeGmail(input: unknown): NormalizedGmail {
  const raw = RawGmail.parse(input);
  const m = raw.message;
  const h = headerMap(m.payload);
  const owner = raw.owner.toLowerCase();
  const labels = new Set(m.labelIds ?? []);
  const from = parseAddresses(h['from'])[0] ?? null;
  const to = parseAddresses(h['to']);
  const cc = parseAddresses(h['cc']);
  const direction = labels.has('SENT') || from?.email === owner ? 'out' : 'in';
  const addressed = direction === 'out' || [...to, ...cc].some((a) => a.email === owner);
  const subject = h['subject'] === undefined ? null : decodeWords(h['subject']).trim() || null;
  const body = gmailBody(m);
  const text = body !== '' ? body : subject ?? '';
  const attachments = attachmentsOf(m.payload);
  const category = [...labels].map((l) => UNTRIAGED_CATEGORIES[l]).find((c) => c !== undefined) ?? null;
  const threadKey = gmailThreadKey(raw.label, m.threadId);
  return {
    kind: 'message',
    objectKey: gmailObjectKey(raw.label, m.id),
    objectVersion: 1,
    occurredAt: new Date(Number(m.internalDate)).toISOString(),
    direction,
    threadKey,
    conversation: { key: threadKey, type: addressed ? 'email' : 'email_list', title: subject },
    author: from ? { kind: 'email', id: from.email } : null,
    authorName: from?.name ?? null,
    text,
    contentHash: sha256(text).toString('hex'),
    permalink: `https://mail.google.com/mail/?authuser=${encodeURIComponent(owner)}#all/${m.id}`,
    mentionsOwner: to.some((a) => a.email === owner),
    badges: attachments.length > 0 ? ['attachment'] : [],
    attachments,
    noTriage: category,
    ownEcho: direction === 'out' && h[IDEM_HEADER.toLowerCase()] !== undefined,
  };
}

/**
 * How a reply to this email is addressed (reply all, the owner left out): to the Reply-To or the sender (for the owner's
 * own email, its To), Cc the other recipients; `Re:` once; In-Reply-To and References from its Message-ID.
 */
export function replyAddressing(input: unknown): { account: string; thread_id: string; to: string[]; cc: string[]; subject: string;
  in_reply_to: string | null; references: string | null } {
  const raw = RawGmail.parse(input);
  const h = headerMap(raw.message.payload);
  const owner = raw.owner.toLowerCase();
  const from = parseAddresses(h['from']);
  const own = from[0]?.email === owner || (raw.message.labelIds ?? []).includes('SENT');
  const replyTo = parseAddresses(h['reply-to']);
  const toList = own ? parseAddresses(h['to']) : replyTo.length > 0 ? replyTo : from;
  const to = [...new Set(toList.map((a) => a.email).filter((e) => e !== owner))];
  const others = [...parseAddresses(own ? h['cc'] : h['to']), ...parseAddresses(own ? undefined : h['cc'])].map((a) => a.email);
  const cc = [...new Set(others.filter((e) => e !== owner && !to.includes(e)))];
  const subject = decodeWords(h['subject'] ?? '').trim();
  const msgId = h['message-id']?.trim() || null;
  const refs = [h['references']?.trim(), msgId].filter((x): x is string => !!x).join(' ') || null;
  return { account: raw.label, thread_id: raw.message.threadId, to: to.length > 0 ? to : own ? [] : from.map((a) => a.email),
    cc, subject: /^re\s?:/i.test(subject) ? subject : `Re: ${subject}`.trim(), in_reply_to: msgId, references: refs };
}
