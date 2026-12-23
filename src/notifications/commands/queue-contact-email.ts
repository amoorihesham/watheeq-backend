import type { Transaction } from 'kysely';
import type { Deps } from '../../deps.ts';
import type { DB } from '../../platform/db/schema.ts';
import type { ContactTemplate } from '../core/contact-email-templates.ts';
import { insertContactOutboxEmail } from '../queries.ts';

export type QueuedContactEmail = {
  tenantId: string;
  /** The contact's address and language, copied: the row never points at the contacts list. */
  recipientEmail: string;
  locale: 'ar' | 'en';
  template: ContactTemplate;
  /** The tenant's end date this notice belongs to. */
  endsOn: string;
};

/**
 * Writes a contact email to its outbox; the sweep sends it later. Like `queueEmail`, it opens no
 * transaction, so the email exists if and only if the step that caused it commits. Queuing the
 * same notice again writes nothing and returns false.
 */
export function queueContactEmail(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  email: QueuedContactEmail,
): Promise<boolean> {
  return insertContactOutboxEmail(db, { ...email, at: now() });
}
