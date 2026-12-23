import type { EmailContent, EmailLocale } from './email-templates.ts';

export type ContactTemplate =
  | 'tenant_export_ready'
  | 'tenant_deletion_reminder'
  | 'tenant_deletion_certificate';

export const CONTACT_TEMPLATES: readonly ContactTemplate[] = [
  'tenant_export_ready',
  'tenant_deletion_reminder',
  'tenant_deletion_certificate',
];

/**
 * Everything a contact email may show (NFR-2): the tenant's name and calendar dates, `YYYY-MM-DD`
 * in Riyadh. No request, person, or link: the contact is not a user, and the General Counsel
 * downloads the export after signing in.
 */
export type ContactEmailInput = {
  tenantName: string;
  /** The last day the export can be downloaded, day 28 of the end window. */
  readOnlyUntil: string;
  /** The date deletion starts, day 29 of the end window. */
  deletesOn: string;
  /** The certificate's facts: the day the data was deleted and the day the backups expire. */
  deletedOn?: string | undefined;
  backupsExpireOn?: string | undefined;
};

type Render = (
  input: ContactEmailInput & { deletedOn: string; backupsExpireOn: string },
) => EmailContent;

const TEXTS: Record<ContactTemplate, Record<EmailLocale, Render>> = {
  tenant_export_ready: {
    en: ({ tenantName, readOnlyUntil }) => ({
      subject: `Your data export is ready - ${tenantName} - Watheeq`,
      text: `The subscription of ${tenantName} on Watheeq has ended, and the export of its data is ready. The General Counsel can download it after signing in through ${readOnlyUntil}, the last day before the data is deleted.`,
    }),
    ar: ({ tenantName, readOnlyUntil }) => ({
      subject: `تصدير بياناتك جاهز - ${tenantName} - وثيق`,
      text: `انتهى اشتراك ${tenantName} في وثيق، وتصدير بياناتها جاهز. يستطيع المستشار القانوني العام تنزيله بعد تسجيل الدخول حتى نهاية يوم ${readOnlyUntil}، وهو آخر يوم قبل حذف البيانات.`,
    }),
  },
  tenant_deletion_reminder: {
    en: ({ tenantName, deletesOn }) => ({
      subject: `Your data is deleted on ${deletesOn} - ${tenantName} - Watheeq`,
      text: `The data of ${tenantName} on Watheeq is deleted on ${deletesOn}. Download the export before then; it cannot be recovered afterwards.`,
    }),
    ar: ({ tenantName, deletesOn }) => ({
      subject: `تُحذف بياناتك في ${deletesOn} - ${tenantName} - وثيق`,
      text: `تُحذف بيانات ${tenantName} من وثيق بتاريخ ${deletesOn}. نزّل التصدير قبل هذا التاريخ، فلا يمكن استرجاعها بعده.`,
    }),
  },
  tenant_deletion_certificate: {
    en: ({ tenantName, deletedOn, backupsExpireOn }) => ({
      subject: `Deletion certificate - ${tenantName} - Watheeq`,
      text: `The data of ${tenantName} was deleted from Watheeq on ${deletedOn}. Copies in backups are removed by ${backupsExpireOn}. This email is the certificate of deletion.`,
    }),
    ar: ({ tenantName, deletedOn, backupsExpireOn }) => ({
      subject: `شهادة الحذف - ${tenantName} - وثيق`,
      text: `حُذفت بيانات ${tenantName} من وثيق في ${deletedOn}. تُزال النسخ الموجودة في النسخ الاحتياطية بحلول ${backupsExpireOn}. هذه الرسالة هي شهادة الحذف.`,
    }),
  },
};

export function renderContactEmail(
  locale: EmailLocale,
  template: ContactTemplate,
  input: ContactEmailInput,
): EmailContent {
  return TEXTS[template][locale]({
    ...input,
    deletedOn: input.deletedOn ?? '',
    backupsExpireOn: input.backupsExpireOn ?? '',
  });
}
