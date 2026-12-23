import type { Deps } from '../../deps.ts';
import { readOnlyWindowEndDates, riyadhDate } from '../../organization/core/tenant-lifecycle.ts';
import { findExportNoticeRecipients } from '../queries.ts';
import { queueContactEmail } from './queue-contact-email.ts';

/**
 * Queues `tenant_export_ready` for each contact of each tenant whose export is ready, once per end
 * date and address (the outbox key). It runs every pass, after the build, so a notice exists only
 * for an object that is completely stored, and a contact added to a read-only tenant later still
 * gets theirs. Returns how many emails it queued.
 */
export async function queueExportNotices({ db, now }: Pick<Deps, 'db' | 'now'>) {
  const recipients = await findExportNoticeRecipients(
    db,
    readOnlyWindowEndDates(riyadhDate(now())),
  );
  let queued = 0;
  for (const { tenantId, endsOn, email, locale } of recipients) {
    if (endsOn === null) continue;
    const wrote = await db
      .transaction()
      .execute((tx) =>
        queueContactEmail(
          { db: tx, now },
          { tenantId, recipientEmail: email, locale, template: 'tenant_export_ready', endsOn },
        ),
      );
    if (wrote) queued += 1;
  }
  return queued;
}
