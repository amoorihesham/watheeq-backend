import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { deleteInvitationOf, deletePasswordResetOf } from '../queries.ts';

/**
 * Deletes a user's live invitation and password reset link, so neither can be used after their
 * access ends (FR-8.4). Like `queueEmail`, it opens no transaction: `db` is the caller's, which
 * holds the user row, so a link another call is using is gone or kept as that call left it.
 */
export async function deleteOpenLinks(
  { db }: { db: Transaction<DB> },
  { tenantId, userId }: { tenantId: string; userId: string },
): Promise<void> {
  await deleteInvitationOf(db, tenantId, userId);
  await deletePasswordResetOf(db, tenantId, userId);
}
