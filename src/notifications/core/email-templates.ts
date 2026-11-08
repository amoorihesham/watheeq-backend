export type EmailTemplate = 'verify_email' | 'account_exists';
export type EmailLocale = 'ar' | 'en';

/**
 * Each email says what happened and gives one link; the link is the only way to anything else.
 * No request title, party, or text ever goes in (NFR-2), so a forwarded or intercepted email
 * tells a stranger nothing about legal work.
 */
const TEMPLATES: Record<EmailTemplate, Record<EmailLocale, (link: string) => EmailContent>> = {
  verify_email: {
    en: (link) => ({
      subject: 'Verify your email address - Watheeq',
      text: `Confirm your email address to finish creating your Watheeq account:\n${link}\n\nThe link works once and expires in 24 hours.`,
    }),
    ar: (link) => ({
      subject: 'تأكيد بريدك الإلكتروني - وثيق',
      text: `أكّد بريدك الإلكتروني لإكمال إنشاء حسابك في وثيق:\n${link}\n\nالرابط يعمل مرة واحدة وينتهي بعد 24 ساعة.`,
    }),
  },
  account_exists: {
    en: (link) => ({
      subject: 'You already have a Watheeq account',
      text: `Someone used this email address to sign up, but it already has an account. Sign in here:\n${link}`,
    }),
    ar: (link) => ({
      subject: 'لديك حساب في وثيق بالفعل',
      text: `استُخدم هذا البريد الإلكتروني للتسجيل، لكن لديه حساب بالفعل. سجّل الدخول من هنا:\n${link}`,
    }),
  },
};

export type EmailContent = { subject: string; text: string };

export function renderEmail(
  template: EmailTemplate,
  locale: EmailLocale,
  link: string,
): EmailContent {
  return TEMPLATES[template][locale](link);
}
