import type { Deps } from '../../deps.ts';
import { addDays, riyadhDate } from '../../organization/core/tenant-lifecycle.ts';
import { type ContactTemplate, renderContactEmail } from '../core/contact-email-templates.ts';
import {
  findContactEmail,
  markContactEmailFailed,
  markContactEmailRetry,
  markContactEmailSent,
} from '../queries.ts';
import { deliverEmail, type SendOutcome } from './deliver-email.ts';

export type ContactEmailRef = { id: string };

/** Day 29 of the end window, when deletion starts: 28 days after the end date, day 1. */
const DELETION_OFFSET_DAYS = 28;

/**
 * Sends one customer contact email: the same retries and failure rule as every outbox
 * (`deliverEmail`), and only the sweep calls it. The tenant's name and the dates are read now.
 * A certificate for a tenant not yet deleted is a defect: it throws and the row stays pending.
 */
export async function sendContactEmail(
  { db, now, mail }: Pick<Deps, 'db' | 'now' | 'mail'>,
  { id }: ContactEmailRef,
): Promise<SendOutcome> {
  const email = await findContactEmail(db, id);
  if (email?.status !== 'pending') return 'skipped';

  const template = email.template as ContactTemplate;
  if (template === 'tenant_deletion_certificate' && !(email.deletedAt && email.backupsExpireOn)) {
    throw new Error('a deletion certificate was queued before the tenant was deleted');
  }
  const content = renderContactEmail(email.locale, template, {
    tenantName: email.tenantName,
    deletesOn: addDays(email.endsOn, DELETION_OFFSET_DAYS),
    deletedOn: email.deletedAt ? riyadhDate(email.deletedAt) : undefined,
    backupsExpireOn: email.backupsExpireOn ?? undefined,
  });
  return deliverEmail(
    { now, mail },
    { to: email.to, content, previousAttempts: email.attempts },
    {
      sent: (at) => markContactEmailSent(db, id, at),
      retry: (attempts, code, at) => markContactEmailRetry(db, id, attempts, code, at),
      failed: (attempts, code) => markContactEmailFailed(db, id, attempts, code),
    },
  );
}
