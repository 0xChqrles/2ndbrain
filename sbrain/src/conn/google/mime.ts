// An outgoing email as RFC 5322 text for users.messages.send (D-367): plain text in UTF-8, base64 body, encoded words
// for non-ASCII headers. Pure: the same params and key give the same bytes. No From header: Gmail sets the account's
// default sending address.

export interface OutgoingEmail {
  to: readonly string[];
  cc: readonly string[];
  subject: string;
  text: string;
  /** The Message-ID header, with its angle brackets. */
  messageId: string;
  inReplyTo: string | null;
  references: string | null;
  /** Extra headers (X-Sbrain-Idem). */
  headers: Readonly<Record<string, string>>;
}

/** An RFC 2047 encoded word when the value is not plain ASCII, else the value. */
export function encodeHeader(v: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  // Encoded words are at most 75 characters: split the UTF-8 bytes on character boundaries.
  const words: string[] = [];
  let chunk = '';
  for (const ch of v) {
    if (Buffer.byteLength(chunk + ch) > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk !== '') words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

const oneLine = (s: string): string => s.replace(/[\r\n]+/g, ' ').trim();

export function buildEmail(e: OutgoingEmail): string {
  const lines = [
    `To: ${e.to.join(', ')}`,
    ...(e.cc.length > 0 ? [`Cc: ${e.cc.join(', ')}`] : []),
    `Subject: ${encodeHeader(oneLine(e.subject))}`,
    `Message-ID: ${e.messageId}`,
    ...(e.inReplyTo ? [`In-Reply-To: ${oneLine(e.inReplyTo)}`] : []),
    ...(e.references ? [`References: ${oneLine(e.references)}`] : []),
    ...Object.entries(e.headers).map(([k, v]) => `${k}: ${oneLine(v)}`),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  const body = Buffer.from(e.text.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  return `${lines.join('\r\n')}\r\n\r\n${body}`;
}

/** The raw message as users.messages.send takes it (base64url). */
export function rawOf(email: string): string {
  return Buffer.from(email, 'utf8').toString('base64url');
}
