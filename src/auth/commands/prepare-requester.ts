import type { Transaction } from 'kysely';
import type { Deps } from '../../deps.ts';
import type { DB } from '../../platform/db/schema.ts';
import { insertPreparedRequester, replaceInvitation } from '../queries.ts';
import { INVITATION_LIFETIME_MS, newToken } from '../verification-token.ts';

/**
 * Makes a `prepared` requester account for an address a request is being logged for (FR-3.4).
 * Returns its ID, or null when the address already has an account, whether it was there before or
 * a logging at the same instant just made it: the caller re-reads the address instead of failing.
 * Like `queueEmail`, it opens no transaction, so the account exists only if the logging commits.
 */
export async function prepareRequester(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  input: { tenantId: string; email: string; name: string },
): Promise<string | null> {
  return insertPreparedRequester(db, input.tenantId, input, now());
}

/**
 * Gives a prepared account its one live invitation, valid 7 days, and returns the raw token for
 * the email's link. Only the token's hash is stored, so a leaked row opens nothing. A newer call
 * replaces the invitation, so only the newest email's link works (Q2).
 * Returns null when a logging with a later instant already holds the invitation (never with
 * `replaceNewer`, for a caller that holds the user's row; see `replaceInvitation`): this call's token
 * was never stored, so no link may carry it, and the newer logging's email is the one that works.
 */
export async function issueInvitation(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  input: { tenantId: string; userId: string; replaceNewer?: boolean },
): Promise<string | null> {
  const at = now();
  const { token, hash } = newToken();
  const stored = await replaceInvitation(db, {
    ...input,
    tokenHash: hash,
    expiresAt: new Date(at.getTime() + INVITATION_LIFETIME_MS),
    at,
  });
  return stored ? token : null;
}
