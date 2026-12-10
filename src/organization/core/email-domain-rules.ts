import type { FieldError } from '../../core/refusal.ts';

/**
 * Email providers anyone can sign up with. A tenant that registered one would take in every
 * stranger who uses it (Q6, FR-1.1), so none may be registered; the operator settles any other
 * disputed domain. A fixed list, not a lookup: it changes in a commit, with a record of why.
 */
export const PUBLIC_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  '163.com',
  'aol.com',
  'gmail.com',
  'gmx.com',
  'gmx.de',
  'gmx.net',
  'googlemail.com',
  'hotmail.co.uk',
  'hotmail.com',
  'hotmail.fr',
  'icloud.com',
  'live.co.uk',
  'live.com',
  'mac.com',
  'mail.com',
  'mail.ru',
  'me.com',
  'msn.com',
  'outlook.com',
  'outlook.sa',
  'pm.me',
  'proton.me',
  'protonmail.com',
  'qq.com',
  'rocketmail.com',
  'tutanota.com',
  'windowslive.com',
  'yahoo.co.uk',
  'yahoo.com',
  'yandex.com',
  'yandex.ru',
  'ymail.com',
  'zoho.com',
]);

/** One hostname label: letters, digits, and inner hyphens, at most 63 characters. */
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * The domain as stored: trimmed and lowercase, or the field error that refuses it.
 * It must look like a hostname with at least one dot (`acme` is refused), with no trailing dot
 * (`acme.sa.` is refused), and a last label with a letter in it, so an IP address is not a domain.
 * Non-ASCII names are refused; an internationalised domain is registered in its `xn--` form.
 */
export function normaliseEmailDomain(
  input: string,
): { domain: string; error: null } | { domain: null; error: FieldError } {
  const domain = input.trim().toLowerCase();
  const labels = domain.split('.');
  const last = labels.at(-1) ?? '';
  const looksLikeHostname =
    domain.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => LABEL.test(label)) &&
    /[a-z]/.test(last);
  if (!looksLikeHostname)
    return { domain: null, error: { field: 'domain', code: 'invalid_value' } };
  if (PUBLIC_EMAIL_DOMAINS.has(domain)) {
    return { domain: null, error: { field: 'domain', code: 'public_email_domain' } };
  }
  return { domain, error: null };
}
