import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { deletePendingInviteEmailsOf } from '../queries.ts';

/**
 * Deletes a person's invitation emails the sweep has not sent yet. A new invitation kills the old
 * link, and the sweep reads the recipient's address when it sends, so an unsent email would reach
 * the new address with a link that no longer works.
 * Like `queueEmail`, it writes in the caller's open transaction; the type refuses the pool.
 */
export async function cancelPendingInviteEmails(
  db: Transaction<DB>,
  input: { tenantId: string; userId: string },
): Promise<void> {
  await deletePendingInviteEmailsOf(db, input.tenantId, input.userId);
}
