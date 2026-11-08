import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { activatePendingUser, takeEmailVerification } from '../queries.ts';
import { hashToken } from '../verification-token.ts';

/**
 * Activates the account a verification link belongs to (FR-2.3). The link works once and for
 * 24 hours. Unknown, used, and expired links all get the same `token_invalid`, so a guess learns
 * nothing about which tokens once existed.
 */
export async function verifyEmail(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  { token }: { token: string },
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const verification = await takeEmailVerification(tx, hashToken(token), now());
    if (!verification) throw new Refusal('bad_request', 'token_invalid');
    // An account no longer waiting (deactivated before verifying) is not brought back by an old
    // link; the refusal rolls back the delete, so the row stays as it was.
    if (!(await activatePendingUser(tx, verification.tenantId, verification.userId))) {
      throw new Refusal('bad_request', 'token_invalid');
    }
  });
}
