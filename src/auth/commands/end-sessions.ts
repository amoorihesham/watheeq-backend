import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { deleteSessionsOf } from '../queries.ts';

/**
 * Ends every session of a user, in every browser, so their next call is 401 (FR-8.4).
 * Like `queueEmail`, it opens no transaction: `db` is the caller's open transaction.
 */
export async function endSessions(
  { db }: { db: Transaction<DB> },
  { tenantId, userId }: { tenantId: string; userId: string },
): Promise<void> {
  await deleteSessionsOf(db, tenantId, userId);
}
