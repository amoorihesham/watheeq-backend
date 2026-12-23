import { describe, expect, it } from 'vitest';
import { CONTACT_TEMPLATES, renderContactEmail } from './contact-email-templates.ts';

const input = {
  tenantName: 'Acme Legal',
  readOnlyUntil: '2026-12-05',
  deletesOn: '2026-12-06',
  deletedOn: '2026-12-06',
  backupsExpireOn: '2027-01-05',
};

describe('renderContactEmail', () => {
  it.each(
    CONTACT_TEMPLATES.flatMap((template) => [[template, 'en'] as const, [template, 'ar'] as const]),
  )('%s in %s names the tenant and a date', (template, locale) => {
    const { subject, text } = renderContactEmail(locale, template, input);
    expect(`${subject}${text}`).toContain('Acme Legal');
    expect(text).toMatch(/2026-12-0[56]|2027-01-05/);
    expect(subject).toMatch(locale === 'ar' ? /[؀-ۿ]/ : /^[^؀-ۿ]+$/);
  });

  it.each([
    ['en', 'through 2026-12-05'],
    ['ar', 'حتى نهاية يوم 2026-12-05'],
  ] as const)(
    'the export notice in %s names the last download day, not the deletion day',
    (locale, phrase) => {
      const { text } = renderContactEmail(locale, 'tenant_export_ready', input);
      expect(text).toContain(phrase);
      expect(text).not.toContain('2026-12-06');
    },
  );

  it('the Arabic reminder says "from Watheeq on <date>" without repeating في', () => {
    const { text } = renderContactEmail('ar', 'tenant_deletion_reminder', input);
    expect(text).toContain('تُحذف بيانات Acme Legal من وثيق بتاريخ 2026-12-06.');
    expect(text).not.toContain('في وثيق في');
  });
});
