import type { Transaction } from 'kysely';
import type { Deps } from '../../deps.ts';
import type { DB, Role } from '../../platform/db/schema.ts';
import { insertInvitedUser } from '../queries.ts';
import { issueInvitation } from './prepare-requester.ts';

/**
 * Makes the `invited` account an administrator's invitation creates (FR-2.2): the user, the roles
 * the invitation carries (granted by the inviter), and its one live invitation, so the account and
 * everything made with it exist together or not at all (Q7). Later role changes belong to `users`.
 * `grantedBy` is null when Watheeq invites (a new tenant's first Tenant-Admin), as for a seeded user.
 * Returns the new ID and the raw token for the email's link, or null when the address already has
 * an account, in this tenant or another: the caller answers 409 `email_taken`.
 * Like `prepareRequester`, it opens no transaction, so the account exists only if the caller's
 * transaction commits; the caller queues the email and writes the event in that transaction.
 */
export async function createInvitedAccount(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  input: {
    tenantId: string;
    email: string;
    name: string;
    outsideDomains: boolean;
    roles: readonly Role[];
    grantedBy: string | null;
  },
): Promise<{ userId: string; token: string } | null> {
  const userId = await insertInvitedUser(db, input.tenantId, input, now());
  if (!userId) return null;
  const token = await issueInvitation({ db, now }, { tenantId: input.tenantId, userId });
  // A brand-new user has no invitation to be newer than this one, so the token is always stored.
  if (!token) throw new Error('createInvitedAccount: the new account already had an invitation');
  return { userId, token };
}
