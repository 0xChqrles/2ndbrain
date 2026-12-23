// What the door hides (D-449): links, secrets with a shape, the word after "password", fresh sign-in codes; and what it
// must not touch: phone numbers, prices, dates, order numbers. Every value here is invented or a published test number.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { masked } from '../src/door/mask.js';

const KEPT = ['Appelle-moi au 06 12 34 56 78', 'call +33 6 12 34 56 78', '+33612345678', 'phone 415-555-0132', 'the rent is 1200 euros', 'It costs 1,250.00 €',
  'paid 12500€ on 2026-03-14', 'see you at 14:30 on 12/05/2026', 'order 402-1234567-1234567', 'tracking 1Z999AA10123456784', 'commit 3f2a9c1d', 'PR #1163, build 20261223',
  'the postal code is 75011', 'code postal : 75011', 'my number is 0612345678, password is wrong', 'the security review costs 45000', 'the login page has 1200 users',
  'verification took 1500 ms', 'the password policy says 12chars', 'code promo : 202512', 'error code 50013 on login', 'I reviewed your code yesterday, 1500 lines',
  'SIRET 732 829 320 00074', 'telegram id 5123456789012', 'mot de passe : demande à Bob', 'flight AF1234 seat 12A', 'ISBN 9782070360024', 'me@example.com', '24/7', 'v1.2.3',
  'and/or', 'café 👨‍👩‍👧 ok', 'مرحبا'];
const HIDDEN: [string, string][] = [
  ['card 4111 1111 1111 1111 exp 12/27', '1111 1111'], ['4111-1111-1111-1111', '1111-1111'], ['amex 378282246310005', '378282246310005'],
  ['IBAN FR14 2004 1010 0505 0001 3M02 606', '2004 1010'], ['iban FR1420041010050500013M02606 MERCI', '20041010'], ['GB82WEST12345698765432', 'WEST'],
  ['Your verification code is 482913', '482913'], ['482913 is your Acme verification code', '482913'], ['G-482913 est votre code de validation', '482913'],
  ['Votre code de connexion : 482 913', '482 913'], ['OTP 5521', '5521'], ['Your code is 4\u200b82913', '2913'], ['password: hunter2!', 'hunter2'], ['mdp = Azerty123', 'Azerty123'],
  ["mon mdp c'est Azerty123", 'Azerty123'], [`token ghp_${'abcdefghij'.repeat(3)}`, 'ghp_'], [`sk-ant-api03-${'a'.repeat(24)}`, 'sk-ant'], [`sbd_${'A'.repeat(43)}`, 'sbd_'],
  ['https://u:p@a.evil.co.uk:8/x?t=secret', 'secret'], ['[Reset](https://x.example.com/reset?token=abc)', 'token=abc'], ['see bit.ly/abc123', 'abc123'], ['myapp://login?t=secret', 'secret'],
  ['-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----', 'MIIabc'],
];

describe('the door’s masks', () => {
  it('leave what the owner asks about', () => {
    for (const t of KEPT) expect(masked(t, true)).toBe(t);
  });
  it('hide what opens something', () => {
    for (const [t, secret] of HIDDEN) {
      expect(masked(t, true), t).not.toContain(secret);
      expect(masked(t, true), t).toMatch(/hidden on the phone\]|\[link: /);
    }
  });
  it('name only the site of a link, never a host made up to carry data', () => {
    expect(masked('https://c2VjcmV0.track.example.co.uk/p')).toBe('[link: example.co.uk]');
    expect(masked('![x](https://a.example.com/i.png?d=1)')).toBe('![x]([link: example.com]');
  });
  it('leave an old code alone, and hide a fresh one', () => {
    expect(masked('Your verification code is 482913')).toContain('482913');
    expect(masked('Your verification code is 482913', true)).not.toContain('482913');
  });
  it('hide them as people write them: French spaces, after another number, with words in between', () => {
    for (const [t, secret] of [['IBAN FR14\u00a02004\u00a01010\u00a00505\u00a00001\u00a03M02\u00a0606', '2004'], ['4111\u202f1111\u202f1111\u202f1111', '4111'], ['2024 4111 1111 1111 1111', '4111'],
      ['TVA FR12345678901 IBAN FR14 2004 1010 0505 0001 3M02 606', '2004'], ['Votre code de connexion : 482\u00a0913', '482'], ['mot de passe du wifi : Abc12345', 'Abc12345'],
      ['Utilisez 482913 pour vous connecter', '482913'], ['482913 est votre code Acme', '482913'], ['Code : 482913', '482913'], ["https://x.example.com/it's?token=SECRET", 'SECRET'],
      ['203.0.113.7:8080/reset?token=SECRET', 'SECRET']] as const) expect(masked(t, true), t).not.toContain(secret);
    for (const t of ['Votre code postal : 75011', 'your zip code is 94110', 'did you read README.md?']) expect(masked(t, true)).toBe(t);
  });
  it('take a moment on any text: one message must not freeze the door', () => {
    for (const s of ['password' + ' '.repeat(200_000) + '.', ...['a.', 'a-', 'eyJ-', 'OTP 1234 ', 'password:', 'FR14 ', 'your code ', '4111 '].map((x) => x.repeat(200_000 / x.length))]) {
      const t0 = performance.now();
      masked(s, true);
      expect(performance.now() - t0, s.slice(0, 12)).toBeLessThan(1_000);
    }
  });
  it('no address and no valid card survives, wherever it stands', () => {
    const card = fc.tuple(fc.constantFrom('4', '51', '6011'), fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 15, maxLength: 15 })).map(([p, ds]) => {
      const body = (p + ds.join('')).slice(0, 15);
      const sum = [...body].reverse().reduce((n, d, i) => { let x = Number(d); if (i % 2 === 0) { x *= 2; if (x > 9) x -= 9; } return n + x; }, 0);
      return body + String((10 - (sum % 10)) % 10);
    });
    const word = fc.constantFrom('hello', 'voici', 'le', 'numéro', '(', ')', ',', ':');
    fc.assert(fc.property(fc.array(word), card, fc.webUrl({ withQueryParameters: true }), fc.array(word), (a, c, u, b) => {
      const out = masked([...a, c, u, ...b].join(' '));
      expect(out).not.toContain(c);
      expect(out).not.toContain('://');
    }));
  });
});
