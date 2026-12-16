import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { deleteNoticesOf } from '../queries.ts';

/**
 * Removes a person's waiting emails and notifications when their personal data is cleared.
 * Like `queueEmail`, it opens no transaction: `db` is the caller's open transaction.
 */
export async function deleteNotices(
  { db }: { db: Transaction<DB> },
  { tenantId, userId }: { tenantId: string; userId: string },
): Promise<void> {
  await deleteNoticesOf(db, tenantId, userId);
}
