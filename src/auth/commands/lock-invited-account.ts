import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { lockInvitedUser } from '../queries.ts';

/**
 * Locks an account's row and says whether it is still `invited` (no one has accepted the link) and
 * whether its address is outside the tenant's domains; null for an ID that is not in the tenant.
 * The caller takes this before `reissueInvitation`, so it queues with an accept of the same link.
 * Opens no transaction: the lock lasts as long as the caller's.
 */
export async function lockInvitedAccount(
  db: Transaction<DB>,
  input: { tenantId: string; userId: string },
): Promise<{ invited: boolean; outsideDomains: boolean } | null> {
  return lockInvitedUser(db, input.tenantId, input.userId);
}
