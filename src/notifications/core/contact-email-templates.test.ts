import { describe, expect, it } from 'vitest';
import { CONTACT_TEMPLATES, renderContactEmail } from './contact-email-templates.ts';

const input = {
  tenantName: 'Acme Legal',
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
    expect(text).toMatch(/2026-12-06|2027-01-05/);
    expect(subject).toMatch(locale === 'ar' ? /[؀-ۿ]/ : /^[^؀-ۿ]+$/);
  });
});
