import { describe, expect, it } from 'vitest';
import { normaliseEmailDomain, PUBLIC_EMAIL_DOMAINS } from './email-domain-rules.ts';

describe('normaliseEmailDomain', () => {
  it.each([
    ['acme.sa', 'acme.sa'],
    ['ACME.sa', 'acme.sa'],
    ['  Acme.SA ', 'acme.sa'],
    ['legal.acme.com.sa', 'legal.acme.com.sa'],
    ['my-firm.co', 'my-firm.co'],
    ['xn--mgbh0fb.sa', 'xn--mgbh0fb.sa'],
  ])('stores %s as %s', (input, stored) => {
    expect(normaliseEmailDomain(input)).toEqual({ domain: stored, error: null });
  });

  it.each([
    'acme',
    'acme.sa.',
    '',
    '.sa',
    'acme..sa',
    '-acme.sa',
    'acme-.sa',
    'ac me.sa',
    'a@b.sa',
    'acme.sa/path',
    '192.168.0.1',
    'شركة.sa',
    `${'a'.repeat(64)}.sa`,
  ])('refuses %j as invalid_value', (input) => {
    expect(normaliseEmailDomain(input)).toEqual({
      domain: null,
      error: { field: 'domain', code: 'invalid_value' },
    });
  });

  it.each([
    'gmail.com',
    'Gmail.com',
    'outlook.com',
    'hotmail.com',
    'yahoo.com',
    'icloud.com',
    'outlook.sa',
    'hotmail.co.uk',
    'yahoo.co.uk',
    'live.co.uk',
    'windowslive.com',
    'rocketmail.com',
    'pm.me',
    'tutanota.com',
    'mail.ru',
    'yandex.ru',
    'qq.com',
    '163.com',
    'gmx.de',
    'hotmail.fr',
  ])('refuses the public provider %s', (input) => {
    expect(normaliseEmailDomain(input)).toEqual({
      domain: null,
      error: { field: 'domain', code: 'public_email_domain' },
    });
  });

  it('holds only lowercase names, so the lookup cannot miss one', () => {
    expect(PUBLIC_EMAIL_DOMAINS.size).toBeGreaterThan(10);
    for (const domain of PUBLIC_EMAIL_DOMAINS) expect(domain).toBe(domain.toLowerCase());
  });
});
