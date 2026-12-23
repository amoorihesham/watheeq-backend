import type { Deps } from '../../deps.ts';
import {
  deletesOnOf,
  readOnlyUntilOf,
  riyadhDate,
} from '../../organization/core/tenant-lifecycle.ts';
import { type ContactTemplate, renderContactEmail } from '../core/contact-email-templates.ts';
import {
  findContactEmail,
  markContactEmailFailed,
  markContactEmailRetry,
  markContactEmailSent,
} from '../queries.ts';
import { deliverEmail, type SendOutcome } from './deliver-email.ts';

export type ContactEmailRef = { id: string };

/**
 * Sends one customer contact email: the same retries and failure rule as every outbox
 * (`deliverEmail`), and only the sweep calls it. The tenant's name and the dates are read now.
 * A certificate for a tenant not yet deleted is a queuing defect: the row is marked failed with
 * `not_deleted`, so it shows and is not picked first on every pass. A row sends only while its
 * end date is still the tenant's: after a cancel or a new end date it is marked failed with
 * `end_changed`, so a cancel needs no clean-up of pending rows.
 */
export async function sendContactEmail(
  { db, now, mail }: Pick<Deps, 'db' | 'now' | 'mail'>,
  { id }: ContactEmailRef,
): Promise<SendOutcome> {
  const email = await findContactEmail(db, id);
  if (email?.status !== 'pending') return 'skipped';

  const template = email.template as ContactTemplate;
  if (template === 'tenant_deletion_certificate' && !(email.deletedAt && email.backupsExpireOn)) {
    await markContactEmailFailed(db, id, email.attempts, 'not_deleted');
    return 'failed';
  }
  if (email.tenantEndsOn !== email.endsOn) {
    await markContactEmailFailed(db, id, email.attempts, 'end_changed');
    return 'failed';
  }
  const content = renderContactEmail(email.locale, template, {
    tenantName: email.tenantName,
    readOnlyUntil: readOnlyUntilOf(email.endsOn),
    deletesOn: deletesOnOf(email.endsOn),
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
