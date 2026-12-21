import type { Transaction } from 'kysely';
import { deleteOperatorLoginFailures } from '../../operators/commands/delete-login-failures.ts';
import type { DB } from '../../platform/db/schema.ts';
import {
  deleteEmailVerificationOf,
  deleteInvitationOf,
  deleteLoginFailuresOfEmail,
  deletePasswordResetOf,
  deleteResendsOfEmail,
  deleteSessionsOf,
} from '../queries.ts';

/**
 * Deletes everything that lets a person sign in or come back to an account, or that counts their
 * attempts: sessions, the invitation, the verification and reset links, and the global counts of
 * sign-in failures (tenant and operator sign-in) and verification resends typed with their email (migrations 0004 and 0006
 * key those by the address, so they hold it after the account no longer does).
 * Like `queueEmail`, it opens no transaction: `db` is the caller's, which holds the user row.
 * It takes the links after that lock, so a link already in use by another call (which locked the
 * same user first) is gone or kept as that call left it.
 */
export async function deleteSignInRecords(
  { db }: { db: Transaction<DB> },
  { tenantId, userId, email }: { tenantId: string; userId: string; email: string },
): Promise<void> {
  await deleteSessionsOf(db, tenantId, userId);
  await deleteEmailVerificationOf(db, tenantId, userId);
  await deletePasswordResetOf(db, tenantId, userId);
  await deleteResendsOfEmail(db, email);
  await deleteLoginFailuresOfEmail(db, email);
  await deleteOperatorLoginFailures({ db }, { email });
  await deleteInvitationOf(db, tenantId, userId);
}
