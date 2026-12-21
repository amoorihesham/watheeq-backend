import type { Transaction } from 'kysely';
import type { Deps } from '../../deps.ts';
import type { DB } from '../../platform/db/schema.ts';
import { moveInvitedUser } from '../queries.ts';
import { issueInvitation } from './prepare-requester.ts';

/**
 * Gives an `invited` account a new link, which kills the old one (Q2), and returns the raw token
 * for the email. With `moveTo`, the account first moves to that address and keeps its ID; the
 * answer is `email_taken` when the address already has an account, and nothing is changed.
 * The caller holds the account's row (`lockInvitedAccount`) and queues the email and the event.
 * Opens no transaction: the change exists only if the caller's transaction commits.
 */
export async function reissueInvitation(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  input: {
    tenantId: string;
    userId: string;
    moveTo?: { email: string; outsideDomains: boolean };
  },
): Promise<{ token: string } | 'email_taken'> {
  if (input.moveTo && !(await moveInvitedUser(db, input.tenantId, input.userId, input.moveTo))) {
    return 'email_taken';
  }
  const token = await issueInvitation(
    { db, now },
    { tenantId: input.tenantId, userId: input.userId, replaceNewer: true },
  );
  // The caller holds the account's row, so no other logging races this one and the replace is
  // unconditional: an app clock behind the stored link's is no reason to fail.
  if (!token) throw new Error('reissueInvitation: the invitation was not replaced');
  return { token };
}
