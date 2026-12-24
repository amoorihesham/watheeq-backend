import type { Deps } from '../../deps.ts';
import { reminderDueEndDates, riyadhDate } from '../../organization/core/tenant-lifecycle.ts';
import { findReminderRecipients } from '../queries.ts';
import { queueContactEmail } from './queue-contact-email.ts';

/**
 * Queues `tenant_deletion_reminder` for each contact of each tenant whose reminder is due
 * (`reminderDueEndDates` in `tenant-lifecycle.ts`), once per end date and address (the outbox key).
 * It stays due through the last read-only day, not only on its first day, so a sweep that was down
 * that day still sends it before deletion starts. A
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
