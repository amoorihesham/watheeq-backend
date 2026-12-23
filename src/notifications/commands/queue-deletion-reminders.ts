import type { Deps } from '../../deps.ts';
import { reminderDueEndDates, riyadhDate } from '../../organization/core/tenant-lifecycle.ts';
import { findReminderRecipients } from '../queries.ts';
import { queueContactEmail } from './queue-contact-email.ts';

/**
 * Queues `tenant_deletion_reminder` for each contact of each tenant that is on day 22 to day 28 of
 * its end window, once per end date and address (the outbox key). The window runs to day 28, not
 * only day 22, so a sweep that was down on day 22 still sends it before deletion starts. A
 * cancelled end leaves no end date, so it matches nothing, and a new end date is a new key.
 * Returns how many emails it queued.
 */
export async function queueDeletionReminders({ db, now }: Pick<Deps, 'db' | 'now'>) {
  const recipients = await findReminderRecipients(db, reminderDueEndDates(riyadhDate(now())));
  let queued = 0;
  for (const { tenantId, endsOn, email, locale } of recipients) {
    if (endsOn === null) continue;
    const wrote = await db
      .transaction()
      .execute((tx) =>
        queueContactEmail(
          { db: tx, now },
          { tenantId, recipientEmail: email, locale, template: 'tenant_deletion_reminder', endsOn },
        ),
      );
    if (wrote) queued += 1;
  }
  return queued;
}
