// What the door (door/main.ts, D-449) hides in every text it returns: links (a reset link is a key, and a link is a way
// out for data), secrets with a recognisable shape, the word after "password", and fresh sign-in codes. Patterns only:
// they miss what has no shape (a password alone on its line), which the owner is told. A phone number, a price, a date
// or an order number survives.

const INVISIBLE = /[\u00AD\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = digits.length - 1, twice = false; i >= 0; i--, twice = !twice) {
    let n = Number(digits[i]);
    if (twice) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

/** `a.b.example.co.uk` → `example.co.uk`: who the link goes to, never a name made up to carry data. */
function site(host: string): string {
  const p = host.toLowerCase().split('.');
  return p.slice(p.length > 2 && (p.at(-2) ?? '').length <= 3 ? -3 : -2).join('.');
}

const URL_RE = /[a-z][a-z0-9+.-]{0,30}:\/\/[^\s<>"`]+/gi;
const BARE_URL_RE = /(?<![@\w./-])((?:[a-z0-9-]+\.)+[a-z]{2,24})(?::\d+)?[/?#][^\s<>"`]+/gi;
/** What is left of a link the two above did not know (an address by number, one cut in two): the part that opens. */
const LINK_SECRET = /([?&#](?:token|code|key|sig|signature|secret|otp|reset|ticket)=)[^\s&<>"`]+/gi;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const TOKEN = new RegExp('\\b(?:' + ['sk-[\\w-]{16,}', '[sr]k_(?:live|test)_\\w{16,}', 'gh[pousr]_\\w{20,}', 'github_pat_\\w{20,}',
  'xox[abeoprs]-[\\w-]{10,}', 'xapp-[\\w-]{10,}', 'AKIA[0-9A-Z]{16}', 'AIza[\\w-]{35}', 'glpat-[\\w-]{20,}', 'npm_\\w{36}',
  'sbd_[\\w-]{43}', 'whsec_\\w{16,}', 'hf_\\w{20,}', 'tskey-[\\w-]{16,}', 'ya29\\.[\\w-]{16,}', '(?<![\\w-])eyJ[\\w-]{8,}\\.[\\w-]{8,}\\.[\\w-]{8,}'].join('|') + ')', 'g');
const IBAN = /\b(?=([A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b))/g;
const CARD = /(?<![\w+.-])(?=(\d(?:[ -]?\d){14,15})(?![\w-]|\.\d))/g;
const CARD_ISSUER = /^(?:4|5[1-5]|2[2-7]|3[47]|6(?:011|5))/;
const PASSWORD = new RegExp("(?<!\\p{L})((?:password|passwd|pwd|passphrase|mot de passe|mdp)(?!\\p{L})(?:(?:[^\\S\\n]+[\\p{L}-]{1,20}){1,3}(?=[^\\S\\n]*[:=])|[^\\S\\n]*(?:is|est|c['’]est)(?!\\p{L}))?"
  + '[^\\S\\n]*(?:[:=][^\\S\\n]*)?)((?=\\S{0,200}\\d)(?=\\S{0,200}[^\\d\\s.,;])\\S{6,})', 'giu');
const SIGN_IN = '(?:one[- ]?time|verification|security|login|log[- ]?in|sign[- ]?in|authentication|confirmation|2fa|otp|v[ée]rification|s[ée]curit[ée]|connexion|validation|usage unique)';
const CODE_CUE = new RegExp(`(?<!\\p{L})(?:${SIGN_IN}\\s+(?:codes?|pin|passcode)|(?:codes?|pin)\\s+(?:de\\s+|d['’]\\s?|à\\s+)?${SIGN_IN}|otp`
  + `|(?:log|sign) in|(?:vous|te) connecter|(?:use|enter|utilisez|entrez|saisissez)\\s+(?:(?:the|this|le|ce)\\s+)?code|est (?:votre|ton) code|(?<=^|\\n)code\\s*:`
  + '|is your(?:\\s+[\\w-]+){0,3}\\s+code|(?:your|votre|ton)(?:\\s+(?!zip|postal|promo|discount)[\\w-]+){0,2}\\s+code(?:\\s+(?!postal|promo)[\\w-]+)?\\s*(?:is(?!\\p{L})|est(?!\\p{L})|:))(?!\\p{L})', 'giu');
const CODE = /(?<![\w+.,/€$£:-])(?:G-)?(?:\d{3}[ -]\d{3}|\d{4,8})(?!\w|[.,/:-]\d|\s?(?:€|\$|£|eur|usd|k\b|%|ms\b|lines|lignes))/gi;
/** A code this close to a sign-in phrase is that sign-in's code. */
const CODE_NEAR = 40;

const hidden = (what: string): string => `[${what} hidden on the phone]`;

/** `re` looks ahead from every place it can start, so a number that is nothing never swallows the start of a real one. */
function hide(t: string, re: RegExp, size: (m: string) => number, what: string): string {
  let out = '';
  let at = 0;
  for (const m of t.matchAll(re)) {
    const n = m.index < at ? 0 : size(m[1]!);
    if (n) { out += t.slice(at, m.index) + hidden(what); at = m.index + n; }
  }
  return out + t.slice(at);
}

/** How much of `m` is a valid IBAN (mod 97, its first four characters read last), the longest; 0: none. */
function ibanSize(m: string): number {
  const add = (r: number, c: string): number => (c <= '9' ? r * 10 + Number(c) : r * 100 + c.charCodeAt(0) - 55) % 97;
  const head = [...m.slice(0, 5).replace(' ', '')].slice(0, 4);
  let size = 0;
  for (let i = 0, n = 0, r = 0; i < m.length; i++) {
    if (m[i] === ' ' || ++n <= 4) continue;
    r = add(r, m[i]!);
    if (n >= 15 && head.reduce(add, r) === 1) size = i + 1;
  }
  return size;
}
const cardSize = (m: string): number => { const d = m.replace(/\D/g, ''); return CARD_ISSUER.test(d) && luhn(d) ? m.length : 0; };

/** `text` as the door shows it. `fresh`: a message young enough for a sign-in code in it to still work. */
export function masked(text: string, fresh = false): string {
  let t = text.replace(INVISIBLE, '').replace(/[\u00a0\u2007\u202f]/g, ' ')
    .replace(URL_RE, (u) => { const h = /^[^:]+:\/\/(?:[^/?#@]*@)?([^/?#:)\]]+)/.exec(u)?.[1]; return `[link: ${h ? site(h) : '?'}]`; })
    .replace(BARE_URL_RE, (_, h: string) => `[link: ${site(h)}]`)
    .replace(LINK_SECRET, (_, lead: string) => lead + hidden('secret'))
    .replace(PRIVATE_KEY, hidden('private key'))
    .replace(TOKEN, hidden('key'));
  t = hide(hide(t, IBAN, ibanSize, 'IBAN'), CARD, cardSize, 'card number')
    .replace(PASSWORD, (_, lead: string) => lead + hidden('password'));
  if (fresh) {
    const near = [...t.matchAll(CODE_CUE)].map((m) => [m.index - CODE_NEAR, m.index + m[0].length + CODE_NEAR] as const);
    let i = 0;
    t = t.replace(CODE, (m: string, at: number) => {
      while (i < near.length && near[i]![1] < at) i++;
      return i < near.length && at >= near[i]![0] ? hidden('code') : m;
    });
  }
  return t;
}
