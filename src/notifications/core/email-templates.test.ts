import { describe, expect, it } from 'vitest';
import { type EmailLocale, type EmailTemplate, renderEmail } from './email-templates.ts';

const LINK = 'https://app.watheeq.test/verify-email?token=abc123';
const templates: EmailTemplate[] = ['verify_email', 'account_exists'];
const locales: EmailLocale[] = ['ar', 'en'];

describe('renderEmail', () => {
  describe.each(templates)('%s', (template) => {
    it.each(locales)('in %s names the event and carries the link', (locale) => {
      const { subject, text } = renderEmail(template, locale, LINK);

      expect(subject).not.toBe('');
      expect(text).toContain(LINK);
    });

    it('is Arabic text in ar and Latin text in en', () => {
      const arabic = /[؀-ۿ]/;

      expect(arabic.test(renderEmail(template, 'ar', LINK).text)).toBe(true);
      expect(arabic.test(renderEmail(template, 'en', LINK).text)).toBe(false);
    });

    it.each(locales)(
      'in %s differs only by the link, so nothing else is interpolated (NFR-2)',
      (locale) => {
        const first = renderEmail(template, locale, 'https://a.test/x');
        const second = renderEmail(template, locale, 'https://b.test/y');

        expect(first.text.replace('https://a.test/x', '')).toBe(
          second.text.replace('https://b.test/y', ''),
        );
        expect(first.subject).toBe(second.subject);
      },
    );
  });
});
