import type { EmailContent } from './email-templates.ts';

export type OperatorTemplate = 'operator_invited' | 'operator_relink';

type Text = { subject: string; text: (link: string) => string };

/**
 * Operators have no language setting, so each email carries both languages, English first, as one
 * message. It names the event and holds the link, nothing else: no tenant, request, or person.
 */
const TEXTS: Record<OperatorTemplate, { en: Text; ar: Text }> = {
  operator_invited: {
    en: {
      subject: 'You are invited to the Watheeq operator console',
      text: (link) =>
        `You were invited to the Watheeq operator console. Set your password and link your authenticator here:\n${link}\n\nThe link works once and expires in 7 days.`,
    },
    ar: {
      subject: 'دعوة إلى لوحة مشغّلي وثيق',
      text: (link) =>
        `تمت دعوتك إلى لوحة مشغّلي وثيق. عيّن كلمة مرورك واربط تطبيق المصادقة من هنا:\n${link}\n\nالرابط يعمل مرة واحدة وينتهي بعد 7 أيام.`,
    },
  },
  operator_relink: {
    en: {
      subject: 'Link your authenticator again - Watheeq operators',
      text: (link) =>
        `The authenticator of your Watheeq operator account was reset. Link a new one here:\n${link}\n\nThe link works once and expires in 24 hours.`,
    },
    ar: {
      subject: 'اربط تطبيق المصادقة من جديد - مشغّلو وثيق',
      text: (link) =>
        `أُعيد تعيين تطبيق المصادقة لحسابك في لوحة مشغّلي وثيق. اربط تطبيقًا جديدًا من هنا:\n${link}\n\nالرابط يعمل مرة واحدة وينتهي بعد 24 ساعة.`,
    },
  },
};

export function renderOperatorEmail(template: OperatorTemplate, link: string): EmailContent {
  const { en, ar } = TEXTS[template];
  return {
    subject: `${en.subject} / ${ar.subject}`,
    text: `${en.text(link)}\n\n----\n\n${ar.text(link)}`,
  };
}
