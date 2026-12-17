import type { Transaction } from 'kysely';
import { deleteSignInRecords } from '../../auth/commands/delete-sign-in-records.ts';
import { deleteNotices } from '../../notifications/commands/delete-notices-of.ts';
import type { DB } from '../../platform/db/schema.ts';
import { clearMessagesOf } from '../../requests/commands/clear-messages-of.ts';
import { deleteLookupCounts } from '../../requests/commands/delete-lookup-counts.ts';
import { clearUserRow, deleteRoleGrantsOf } from '../queries.ts';

/**
 * Clears one person's personal data and leaves the row (FR-8.13, ADR 0005): name, email, and
 * password, the roles, sessions, invitation, verification and reset links, waiting emails,
 * notifications, requester-lookup counts, and the rate-limit rows that hold their email. Every
 * link to the row, such as a request naming them, still holds and shows `erased: true`.
 *
 * This is the one place that clears a person. Deactivating a user who never finished sign-up
 * calls it (Q7); carrying out an erasure request calls it with `erasure: true`, which adds the
 * erasure-only parts (Q1): the body of every message they wrote and the file names on those
 * messages. A person who never finished sign-up has written none, so Q7 skips them.
 * Like `queueEmail`, it opens no transaction: the caller's transaction holds the user row
 * `FOR NO KEY UPDATE`, which is what keeps another call from completing the account meanwhile.
 * The columns this clears are classified in `users/core/erasure-columns.ts`; add a new text column
 * there (`test/erasure-leaves-no-trace.test.ts` fails until you do).
 * `email` is the address read under that lock, before the row loses it.
 */
export async function clearPersonalData(
  { db }: { db: Transaction<DB> },
  {
    tenantId,
    userId,
    email,
    at,
    erasure = false,
  }: { tenantId: string; userId: string; email: string; at: Date; erasure?: boolean },
): Promise<void> {
  if (erasure) await clearMessagesOf({ db }, { tenantId, userId });
  await deleteNotices({ db }, { tenantId, userId });
  await deleteLookupCounts({ db }, { tenantId, userId });
  await deleteRoleGrantsOf(db, tenantId, userId);
  await deleteSignInRecords({ db }, { tenantId, userId, email });
  await clearUserRow(db, tenantId, userId, at);
}
