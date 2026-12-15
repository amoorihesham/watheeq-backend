import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { deleteLookupsOf } from '../queries.ts';

/**
 * Removes the requester-lookup counts of one user when their personal data is cleared (FR-8.13).
 * Like `queueEmail`, it opens no transaction: `db` is the caller's open transaction.
 */
export async function deleteLookupCounts(
  { db }: { db: Transaction<DB> },
  { tenantId, userId }: { tenantId: string; userId: string },
): Promise<void> {
  await deleteLookupsOf(db, tenantId, userId);
}
