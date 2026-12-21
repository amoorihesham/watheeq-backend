import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { lockInvitedUser } from '../queries.ts';

/**
 * Locks an account's row and says whether it is still `invited` (no one has accepted the link), its
 * address, and whether its address is outside the tenant's domains; null for an ID that is not in the tenant.
 * The caller takes this before `reissueInvitation`, so it queues with an accept of the same link.
 * Pass `movesAddress` when the caller will move the account to another address (it locks the row
 * `FOR UPDATE`, which that update needs). Opens no transaction: the lock lasts as long as the caller's.
 */
export async function lockInvitedAccount(
  db: Transaction<DB>,
  input: { tenantId: string; userId: string; movesAddress?: boolean },
): Promise<{ invited: boolean; email: string | null; outsideDomains: boolean } | null> {
  return lockInvitedUser(db, input.tenantId, input.userId, {
    movesAddress: input.movesAddress ?? false,
  });
}
