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

function ibanValid(x: string): boolean {
  let m = 0;
  for (const c of x.slice(4) + x.slice(0, 4)) {
    for (const d of /\d/.test(c) ? c : String(c.charCodeAt(0) - 55)) m = (m * 10 + Number(d)) % 97;
  }
  return m === 1;
}

/** `a.b.example.co.uk` → `example.co.uk`: who the link goes to, never a name made up to carry data. */
function site(host: string): string {
  const p = host.toLowerCase().split('.');
  return p.slice(p.length > 2 && (p.at(-2) ?? '').length <= 3 ? -3 : -2).join('.');
}

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi;
const BARE_URL_RE = /(?<![@\w./-])((?:[a-z0-9-]+\.)+[a-z]{2,24})(?::\d+)?[/?#][^\s<>"'`]*/gi;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const TOKEN = new RegExp('\\b(?:' + ['sk-[\\w-]{16,}', '[sr]k_(?:live|test)_\\w{16,}', 'gh[pousr]_\\w{20,}', 'github_pat_\\w{20,}',
  'xox[abeoprs]-[\\w-]{10,}', 'xapp-[\\w-]{10,}', 'AKIA[0-9A-Z]{16}', 'AIza[\\w-]{35}', 'glpat-[\\w-]{20,}', 'npm_\\w{36}',
  'sbd_[\\w-]{43}', 'eyJ[\\w-]{8,}\\.[\\w-]{8,}\\.[\\w-]{8,}'].join('|') + ')', 'g');
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g;
const CARD = /(?<![\w+.-])\d(?:[ -]?\d){14,15}(?![\w-]|\.\d)/g;
const CARD_ISSUER = /^(?:4|5[1-5]|2[2-7]|3[47]|6(?:011|5))/;
const PASSWORD = /(?<!\p{L})((?:password|passwd|pwd|passphrase|mot de passe|mdp)(?!\p{L})[^\S\n]*(?:(?:is|est|c'est|c’est)(?!\p{L}))?[^\S\n]*[:=]?[^\S\n]*)((?=\S*\d)(?=\S*[^\d\s.,;])\S{6,})/giu;
const SIGN_IN = '(?:one[- ]?time|verification|security|login|log[- ]?in|sign[- ]?in|authentication|confirmation|2fa|otp|v[ée]rification|s[ée]curit[ée]|connexion|validation|usage unique)';
const CODE_CUE = new RegExp(`(?<!\\p{L})(?:${SIGN_IN}\\s+(?:code|pin|passcode)|(?:code|pin)\\s+(?:de\\s+|d['’]\\s?|à\\s+)?${SIGN_IN}|otp`
  + '|is your(?:\\s+[\\w-]+){0,3}\\s+code|(?:your|votre|ton)(?:\\s+[\\w-]+){0,2}\\s+code(?:\\s+[\\w-]+)?\\s*(?:is(?!\\p{L})|est(?!\\p{L})|:))(?!\\p{L})', 'giu');
const CODE = /(?<![\w+.,/€$£:-])(?:G-)?(?:\d{3}[ -]\d{3}|\d{4,8})(?!\w|[.,/:-]\d|\s?(?:€|\$|£|eur|usd|k\b|%|ms\b|lines|lignes))/gi;
/** A code this close to a sign-in phrase is that sign-in's code. */
const CODE_NEAR = 40;

const hidden = (what: string): string => `[${what} hidden on the phone]`;

function maskIban(m: string): string {
  const x = m.replaceAll(' ', '');
  for (let n = x.length; n >= 15; n--) {
    if (!ibanValid(x.slice(0, n))) continue;
    let i = 0;
    for (let k = 0; k < n; i++) if (m[i] !== ' ') k++;
    return hidden('IBAN') + m.slice(i);
  }
  return m;
}

/** `text` as the door shows it. `fresh`: a message young enough for a sign-in code in it to still work. */
export function masked(text: string, fresh = false): string {
  let t = text.replace(INVISIBLE, '')
    .replace(URL_RE, (u) => { const h = /^[^:]+:\/\/(?:[^/?#@]*@)?([^/?#:)\]]+)/.exec(u)?.[1]; return `[link: ${h ? site(h) : '?'}]`; })
    .replace(BARE_URL_RE, (_, h: string) => `[link: ${site(h)}]`)
    .replace(PRIVATE_KEY, hidden('private key'))
    .replace(TOKEN, hidden('key'))
    .replace(IBAN, maskIban)
    .replace(CARD, (m) => { const d = m.replace(/\D/g, ''); return CARD_ISSUER.test(d) && luhn(d) ? hidden('card number') : m; })
    .replace(PASSWORD, (_, lead: string) => lead + hidden('password'));
  if (fresh) {
    const near = [...t.matchAll(CODE_CUE)].map((m) => [m.index - CODE_NEAR, m.index + m[0].length + CODE_NEAR] as const);
    t = t.replace(CODE, (m: string, at: number) => (near.some(([a, b]) => at >= a && at <= b) ? hidden('code') : m));
  }
  return t;
}
