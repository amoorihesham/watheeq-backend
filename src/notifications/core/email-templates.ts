/** Emails about the person's account: they carry a link and nothing else. */
export type AccountTemplate =
  | 'verify_email'
  | 'account_exists'
  | 'reset_password'
  | 'user_invited'
  | 'role_granted_by_other'
  | 'work_reassigned_to_gc'
  | 'gc_replaced';
/** Emails about one request: they carry its reference and a link to it. */
export type RequestTemplate =
  | 'request_accepted'
  | 'request_rejected'
  | 'request_closed'
  | 'question_asked'
  | 'request_logged'
  | 'sla_breached'
  | 'sla_breached_escalated'
  | 'notice_breached'
  | 'approval_requested'
  | 'approval_inherited'
  | 'requester_changed';
export type EmailTemplate = AccountTemplate | RequestTemplate;
export type EmailLocale = 'ar' | 'en';

export const REQUEST_TEMPLATES: readonly RequestTemplate[] = [
  'request_accepted',
  'request_rejected',
  'request_closed',
  'question_asked',
  'request_logged',
  'sla_breached',
  'sla_breached_escalated',
  'notice_breached',
  'approval_requested',
  'approval_inherited',
  'requester_changed',
];

export function isRequestTemplate(template: EmailTemplate): template is RequestTemplate {
  return (REQUEST_TEMPLATES as readonly EmailTemplate[]).includes(template);
}

/**
 * Everything an email may show (NFR-2): the link, and for a request email the reference.
 * No request title, party, text, or person's name ever goes in, not even the handler's (D2), so
 * a forwarded or intercepted email tells a stranger nothing about legal work. The reference is
 * allowed because it means nothing without signing in.
 */
export type EmailInput =
  | { template: AccountTemplate; link: string }
  | { template: RequestTemplate; link: string; reference: string };

export type EmailContent = { subject: string; text: string };

type ByLocale<Render> = Record<EmailLocale, Render>;

const ACCOUNT_TEMPLATES: Record<AccountTemplate, ByLocale<(link: string) => EmailContent>> = {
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
  reset_password: {
    en: (link) => ({
      subject: 'Reset your password - Watheeq',
      text: `Someone asked to reset the password of your Watheeq account. Set a new password here:\n${link}\n\nThe link works once and expires in 60 minutes. If you did not ask for this, ignore this email; your password stays the same.`,
    }),
    ar: (link) => ({
      subject: 'إعادة تعيين كلمة المرور - وثيق',
      text: `طُلبت إعادة تعيين كلمة مرور حسابك في وثيق. عيّن كلمة مرور جديدة من هنا:\n${link}\n\nالرابط يعمل مرة واحدة وينتهي بعد 60 دقيقة. إن لم تطلب ذلك فتجاهل هذه الرسالة، وستبقى كلمة مرورك كما هي.`,
    }),
  },
  user_invited: {
    en: (link) => ({
      subject: 'You are invited to Watheeq',
      text: `You were invited to join your organization on Watheeq. Accept the invitation and set your password here:\n${link}`,
    }),
    ar: (link) => ({
      subject: 'دعوة للانضمام إلى وثيق',
      text: `تمت دعوتك للانضمام إلى مؤسستك في وثيق. اقبل الدعوة وعيّن كلمة مرورك من هنا:\n${link}`,
    }),
  },
  // For the GC (FR-R7). Says that a role was given, never to whom or which: the team page shows it.
  role_granted_by_other: {
    en: (link) => ({
      subject: 'A role was granted in your team - Watheeq',
      text: `Someone other than you granted a role in your team. Review it here:\n${link}`,
    }),
    ar: (link) => ({
      subject: 'مُنح دور في فريقك - وثيق',
      text: `منح شخص غيرك دورًا في فريقك. راجعه من هنا:\n${link}`,
    }),
  },
  // For the GC (Q3). Says that work moved to them, never whose or how many: the list shows it.
  work_reassigned_to_gc: {
    en: (link) => ({
      subject: 'Requests were handed over to you - Watheeq',
      text: `Open requests were handed over to you because their handler can no longer work requests. Review them here:\n${link}`,
    }),
    ar: (link) => ({
      subject: 'سُلّمت إليك طلبات - وثيق',
      text: `سُلّمت إليك طلبات مفتوحة لأن المسؤول عنها لم يعد يستطيع العمل على الطلبات. راجعها من هنا:\n${link}`,
    }),
  },
  gc_replaced: {
    en: (link) => ({
      subject: 'You are no longer the General Counsel - Watheeq',
      text: `Another person was appointed General Counsel. For a limited time you can still read the requests of your organization, but you can no longer act on them. See them here:\n${link}`,
    }),
    ar: (link) => ({
      subject: 'لم تعد المستشار القانوني العام - وثيق',
      text: `عُيّن شخص آخر مستشارًا قانونيًا عامًا. يمكنك لفترة محدودة الاطلاع على طلبات مؤسستك، لكن لم يعد بإمكانك العمل عليها. اطّلع عليها من هنا:\n${link}`,
    }),
  },
};

const REQUEST_TEMPLATE_TEXTS: Record<
  RequestTemplate,
  ByLocale<(link: string, reference: string) => EmailContent>
> = {
  request_accepted: {
    en: (link, reference) => ({
      subject: `Request ${reference} was accepted - Watheeq`,
      text: `Your request ${reference} was accepted and work on it has started. Follow it here:\n${link}`,
    }),
    ar: (link, reference) => ({
      subject: `قُبل الطلب ${reference} - وثيق`,
      text: `قُبل طلبك رقم ${reference} وبدأ العمل عليه. تابعه من هنا:\n${link}`,
    }),
  },
  request_rejected: {
    en: (link, reference) => ({
      subject: `Request ${reference} was not accepted - Watheeq`,
      text: `Your request ${reference} was not accepted. The reason is on the request page:\n${link}`,
    }),
    ar: (link, reference) => ({
      subject: `لم يُقبل الطلب ${reference} - وثيق`,
      text: `لم يُقبل طلبك رقم ${reference}. تجد السبب في صفحة الطلب:\n${link}`,
    }),
  },
  // Says that it closed, never how (completed or withdrawn) or why: the outcome is on the page.
  request_closed: {
    en: (link, reference) => ({
      subject: `Request ${reference} was closed - Watheeq`,
      text: `Your request ${reference} was closed. See it here:\n${link}`,
    }),
    ar: (link, reference) => ({
      subject: `أُغلق الطلب ${reference} - وثيق`,
      text: `أُغلق طلبك رقم ${reference}. اطّلع عليه من هنا:\n${link}`,
    }),
  },
  // Says that legal asked something, never what: the question is on the page (NFR-2).
  question_asked: {
    en: (link, reference) => ({
      subject: `Legal has a question on request ${reference} - Watheeq`,
      text: `Legal asked a question on your request ${reference}. Answer it here:\n${link}`,
    }),
    ar: (link, reference) => ({
      subject: `لدى الشؤون القانونية سؤال على الطلب ${reference} - وثيق`,
      text: `طرحت الشؤون القانونية سؤالًا على طلبك رقم ${reference}. أجب عنه من هنا:\n${link}`,
    }),
  },
  // Says that a request was logged for the person, never by whom or about what (NFR-2). The one
  // link is the request page, or the invite page for a prepared account; the text fits both.
  request_logged: {
    en: (link, reference) => ({
      subject: `Request ${reference} was logged for you - Watheeq`,
      text: `Legal logged request ${reference} on your behalf. Open it here:\n${link}`,
    }),
    ar: (link, reference) => ({
      subject: `سُجّل الطلب ${reference} نيابةً عنك - وثيق`,
      text: `سجّلت الشؤون القانونية الطلب رقم ${reference} نيابةً عنك. افتحه من هنا:\n${link}`,
    }),
  },
  // The three escalation emails go to the GC (FR-6.2, FR-6.3, FR-6.9). Each says the event and
  // the reference, never who handles the request or what it is about (NFR-2).
  sla_breached: {
    en: (link, reference) => ({
      subject: `Request ${reference} is overdue - Watheeq`,
      text: `Request ${reference} passed its deadline. See it here:\n${link}`,
    }),
    ar: (link, reference) => ({
      subject: `تأخر الطلب ${reference} - وثيق`,
      text: `تجاوز الطلب رقم ${reference} موعده النهائي. اطّلع عليه من هنا:\n${link}`,
    }),
  },
  sla_breached_escalated: {
    en: (link, reference) => ({
      subject: `Request ${reference} is still overdue - Watheeq`,
      text: `Request ${reference} is still overdue, one working day after its deadline. See it here:\n${link}`,
    }),
    ar: (link, reference) => ({
      subject: `ما زال الطلب ${reference} متأخرًا - وثيق`,
      text: `ما زال الطلب رقم ${reference} متأخرًا بعد مرور يوم عمل على موعده النهائي. اطّلع عليه من هنا:\n${link}`,
    }),
  },
  notice_breached: {
    en: (link, reference) => ({
      subject: `Request ${reference} has waited too long for triage - Watheeq`,
      text: `Request ${reference} passed its notice time without being triaged. See it here:\n${link}`,
    }),
    ar: (link, reference) => ({
      subject: `انتظر الطلب ${reference} طويلًا للفرز - وثيق`,
      text: `تجاوز الطلب رقم ${reference} مهلة الإشعار دون أن يُفرز. اطّلع عليه من هنا:\n${link}`,
    }),
  },
  // For the approver (Q4). Says that a request waits for approval, never who moved it or what it
  // is about (NFR-2).
  approval_requested: {
    en: (link, reference) => ({
      subject: `Request ${reference} awaits your approval - Watheeq`,
      text: `Request ${reference} moved to Approval and waits for your decision. Review it here:\n${link}`,
    }),
    ar: (link, reference) => ({
      subject: `الطلب ${reference} بانتظار اعتمادك - وثيق`,
      text: `انتقل الطلب رقم ${reference} إلى مرحلة الاعتماد وينتظر قرارك. راجعه من هنا:\n${link}`,
    }),
  },
  approval_inherited: {
    en: (link, reference) => ({
      subject: `You inherited the approval of request ${reference} - Watheeq`,
      text: `You inherited this approval from the previous General Counsel. Request ${reference} is in Approval and waits for your decision. Review it here:\n${link}`,
    }),
    ar: (link, reference) => ({
      subject: `آل إليك اعتماد الطلب ${reference} - وثيق`,
      text: `آل إليك هذا الاعتماد من المستشار القانوني العام السابق. الطلب رقم ${reference} في مرحلة الاعتماد وينتظر قرارك. راجعه من هنا:\n${link}`,
    }),
  },
  // For the new requester (FR-8.8). Says the request is now theirs, never who it was before or what
  // it is about (NFR-2). For a prepared account the link is the invitation.
  requester_changed: {
    en: (link, reference) => ({
      subject: `Request ${reference} is now yours - Watheeq`,
      text: `Request ${reference} was moved to you as its requester. Open it here:\n${link}`,
    }),
    ar: (link, reference) => ({
      subject: `أصبح الطلب ${reference} طلبك - وثيق`,
      text: `نُقل إليك الطلب رقم ${reference} بصفتك مقدّمه. افتحه من هنا:\n${link}`,
    }),
  },
};

export function renderEmail(locale: EmailLocale, input: EmailInput): EmailContent {
  if ('reference' in input) {
    return REQUEST_TEMPLATE_TEXTS[input.template][locale](input.link, input.reference);
  }
  return ACCOUNT_TEMPLATES[input.template][locale](input.link);
}

/**
 * The input for an outbox row as the sweep reads it. A request email whose row has no reference
 * is a defect, since the database requires a request on every request email.
 */
export function emailInputOf(
  template: EmailTemplate,
  link: string,
  reference: string | null,
): EmailInput {
  if (!isRequestTemplate(template)) return { template, link };
  if (reference === null) throw new Error(`A ${template} email has no request`);
  return { template, link, reference };
}
