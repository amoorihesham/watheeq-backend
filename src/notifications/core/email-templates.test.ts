import { describe, expect, it } from 'vitest';
import {
  type AccountTemplate,
  type EmailInput,
  type EmailLocale,
  type EmailTemplate,
  emailInputOf,
  REQUEST_TEMPLATES,
  type RequestTemplate,
  renderEmail,
} from './email-templates.ts';

const accountTemplates: AccountTemplate[] = [
  'verify_email',
  'account_exists',
  'reset_password',
  'user_invited',
  'role_granted_by_other',
  'work_reassigned_to_gc',
  'gc_replaced',
];
// Built from the source's own list, so a new request template is tested without anyone remembering to.
const requestTemplates: readonly RequestTemplate[] = REQUEST_TEMPLATES;
const templates: EmailTemplate[] = [...accountTemplates, ...requestTemplates];
const locales: EmailLocale[] = ['ar', 'en'];

/** Two different sets of everything an email may carry, as `emailInputOf` builds them. */
const first = { link: 'https://a.test/x', reference: '2026-0042' };
const second = { link: 'https://b.test/y', reference: '2031-12345' };
const inputOf = (template: EmailTemplate, vars: typeof first): EmailInput =>
  emailInputOf(template, vars.link, vars.reference);

/** The email with every allowed value cut out, so what is left is fixed text. */
function fixedPartOf(locale: EmailLocale, template: EmailTemplate, vars: typeof first) {
  const { subject, text } = renderEmail(locale, inputOf(template, vars));
  const cut = (s: string) => s.replaceAll(vars.link, '').replaceAll(vars.reference, '');
  return { subject: cut(subject), text: cut(text) };
}

describe('renderEmail', () => {
  describe.each(templates)('%s', (template) => {
    it.each(locales)('in %s names the event and carries the link', (locale) => {
      const { subject, text } = renderEmail(locale, inputOf(template, first));

      expect(subject).not.toBe('');
      expect(text).toContain(first.link);
    });

    it('is Arabic text in ar and Latin text in en', () => {
      const arabic = /[؀-ۿ]/;

      expect(arabic.test(renderEmail('ar', inputOf(template, first)).text)).toBe(true);
      expect(arabic.test(renderEmail('en', inputOf(template, first)).text)).toBe(false);
    });

    it.each(locales)(
      'in %s differs only by the link and the reference, so nothing else is interpolated (NFR-2)',
      (locale) => {
        expect(fixedPartOf(locale, template, first)).toEqual(fixedPartOf(locale, template, second));
      },
    );
  });

  describe.each(requestTemplates)('%s', (template) => {
    it.each(locales)('in %s names the request by its reference', (locale) => {
      const { subject, text } = renderEmail(locale, inputOf(template, first));

      expect(subject).toContain(first.reference);
      expect(text).toContain(first.reference);
    });
  });

  describe.each(accountTemplates)('%s', (template) => {
    it.each(locales)('in %s carries no reference, even when one is at hand', (locale) => {
      const { subject, text } = renderEmail(locale, inputOf(template, first));

      expect(`${subject}\n${text}`).not.toContain(first.reference);
    });
  });
});

describe('approval_inherited', () => {
  it('says the approval was inherited and names no one (phase 9, T11)', () => {
    const { text } = renderEmail('en', inputOf('approval_inherited', first));

    expect(text).toContain('You inherited this approval from the previous General Counsel');
  });
});

describe('requester_changed', () => {
  it('says the request is now theirs, names no one, and never says GC (Q15)', () => {
    for (const locale of ['en', 'ar'] as const) {
      const { subject, text } = renderEmail(locale, inputOf('requester_changed', first));
      expect(`${subject}\n${text}`).toContain(first.reference);
      expect(text).toContain(first.link);
      expect(`${subject}\n${text}`).not.toMatch(/\bGC\b/);
    }
  });
});

describe('emailInputOf', () => {
  it('treats a request email without a reference as a defect', () => {
    expect(() => emailInputOf('request_accepted', first.link, null)).toThrow(
      'A request_accepted email has no request',
    );
  });

  it('drops a reference given to an account email', () => {
    expect(emailInputOf('reset_password', first.link, first.reference)).toEqual({
      template: 'reset_password',
      link: first.link,
    });
  });
});
