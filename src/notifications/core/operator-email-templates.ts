import type { EmailContent } from './email-templates.ts';

export type OperatorTemplate =
  | 'operator_invited'
  | 'operator_relink'
  | 'tenant_deletion_failed'
  | 'tenant_deletion_stopped';

type Text = { subject: string; text: (link: string, lifetime: string) => string };

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** The lifetime in days when it is two or more whole days, else in hours, per language. */
function lifetimeWords(ms: number): { en: string; ar: string } {
  const days = ms / DAY_MS;
  if (Number.isInteger(days) && days >= 2) {
    const ar =
      days === 1 ? 'يوم واحد' : days === 2 ? 'يومان' : days <= 10 ? `${days} أيام` : `${days} يومًا`;
    return { en: days === 1 ? '1 day' : `${days} days`, ar };
  }
  const hours = Math.ceil(ms / HOUR_MS);
  const ar =
    hours === 1
      ? 'ساعة واحدة'
      : hours === 2
        ? 'ساعتان'
        : hours <= 10
          ? `${hours} ساعات`
          : `${hours} ساعة`;
  return { en: hours === 1 ? '1 hour' : `${hours} hours`, ar };
}

/**
 * Operators have no language setting, so each email carries both languages, English first, as one
 * message. It names the event and holds the link, nothing else: no tenant, request, or person.
 * The deletion alerts have no lifetime to state; their link is the tenant's page, an ID only.
 * The stop's email goes out again after a second stop, so it states no count of failed runs.
 */
const TEXTS: Record<OperatorTemplate, { en: Text; ar: Text }> = {
  operator_invited: {
    en: {
      subject: 'You are invited to the Watheeq operator console',
      text: (link, lifetime) =>
        `You were invited to the Watheeq operator console. Set your password and link your authenticator here:\n${link}\n\nThe link works once and expires in ${lifetime}.`,
    },
    ar: {
      subject: 'دعوة إلى لوحة مشغّلي وثيق',
      text: (link, lifetime) =>
        `تمت دعوتك إلى لوحة مشغّلي وثيق. عيّن كلمة مرورك واربط تطبيق المصادقة من هنا:\n${link}\n\nالرابط يعمل مرة واحدة وينتهي بعد ${lifetime}.`,
    },
  },
  operator_relink: {
    en: {
      subject: 'Link your authenticator again - Watheeq operators',
      text: (link, lifetime) =>
        `The authenticator of your Watheeq operator account was reset. Link a new one here:\n${link}\n\nThe link works once and expires in ${lifetime}.`,
    },
    ar: {
      subject: 'اربط تطبيق المصادقة من جديد - مشغّلو وثيق',
      text: (link, lifetime) =>
        `أُعيد تعيين تطبيق المصادقة لحسابك في لوحة مشغّلي وثيق. اربط تطبيقًا جديدًا من هنا:\n${link}\n\nالرابط يعمل مرة واحدة وينتهي بعد ${lifetime}.`,
    },
  },
  tenant_deletion_failed: {
    en: {
      subject: 'A tenant deletion failed - Watheeq operators',
      text: (link) =>
        `The deletion of a tenant's data did not finish. Watheeq retries once a day for 5 days, and promises the customer deletion within 35 days of the end date. Open the tenant:\n${link}`,
    },
    ar: {
      subject: 'فشل حذف بيانات عميل - مشغّلو وثيق',
      text: (link) =>
        `لم يكتمل حذف بيانات أحد العملاء. تعيد وثيق المحاولة مرة كل يوم لمدة 5 أيام، وقد وعدنا العميل بالحذف خلال 35 يومًا من تاريخ الانتهاء. افتح صفحة العميل:\n${link}`,
    },
  },
  tenant_deletion_stopped: {
    en: {
      subject: 'URGENT: a tenant deletion has stopped - Watheeq operators',
      text: (link) =>
        `The deletion of a tenant's data keeps failing, and the automatic retries have stopped. The deadline promised to the customer, 35 days after the end date, has come. Someone must act now. Open the tenant:\n${link}`,
    },
    ar: {
      subject: 'عاجل: توقف حذف بيانات عميل - مشغّلو وثيق',
      text: (link) =>
        `يتكرر فشل حذف بيانات أحد العملاء، وقد توقفت إعادة المحاولة التلقائية. حلّ الموعد الذي وعدنا به العميل، وهو 35 يومًا بعد تاريخ الانتهاء. يلزم التدخل الآن. افتح صفحة العميل:\n${link}`,
    },
  },
};

export function renderOperatorEmail(
  template: OperatorTemplate,
  link: string,
  lifetimeMs: number,
): EmailContent {
  const { en, ar } = TEXTS[template];
  const words = lifetimeWords(lifetimeMs);
  return {
    subject: `${en.subject} / ${ar.subject}`,
    text: `${en.text(link, words.en)}\n\n----\n\n${ar.text(link, words.ar)}`,
  };
}
