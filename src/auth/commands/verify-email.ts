import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findTenantAccess, requireOpenTenant } from '../../organization/tenant-access.ts';
import { isCommonPassword } from '../common-passwords.ts';
import { hashPassword } from '../password.ts';
import {
  activatePendingUser,
  findEmailVerificationOwner,
  isEmailVerificationLive,
  lockUserStatus,
  takeEmailVerification,
} from '../queries.ts';
import { hashToken } from '../verification-token.ts';

export type VerifyEmailInput = { token: string; password: string };

/**
 * Activates the account a verification link belongs to and sets its password (FR-2.3). Until now
 * the account had none: the password comes from whoever holds the link, so the person who proves
 * the inbox is the person who gets the account.
 * The link works once and for 24 hours. Unknown, used, and expired links all get the same
 * `token_invalid`, so a guess learns nothing about which tokens once existed. A refused password
 * is checked first and leaves the link unused, so the person can try another.
 */
export async function verifyEmail(
  { db, now, config }: Pick<Deps, 'db' | 'now' | 'config'>,
  { token, password }: VerifyEmailInput,
): Promise<void> {
  if (isCommonPassword(password)) {
    throw new Refusal('invalid', 'validation_failed', {
      errors: [{ field: 'password', code: 'password_too_common' }],
    });
  }
  // Hashing costs a quarter second of CPU, and this endpoint needs no session, so a token that
  // could never work is refused before it; the transaction below still decides, since the token
  // may be used up in between.
  if (!(await isEmailVerificationLive(db, hashToken(token), now()))) {
    throw new Refusal('bad_request', 'token_invalid');
  }
  // A new person joining is a change: refused in a suspended or read-only tenant, and the link
  // stays unused (ADR 0017). The token is live, so its owner exists; judged before the hashing.
  const pendingOwner = await findEmailVerificationOwner(db, hashToken(token), now());
  if (!pendingOwner) throw new Refusal('bad_request', 'token_invalid');
  requireOpenTenant(await findTenantAccess(db, pendingOwner.tenantId, now()));
  // Outside the transaction: a quarter second of hashing should not hold a pooled connection.
  const passwordHash = await hashPassword(password, config.PASSWORD_LOG2_N);

  await db.transaction().execute(async (tx) => {
    // The user row first, then the link, the order deactivation takes them in; a user cleared
    // meanwhile has no verification left to take.
    const owner = await findEmailVerificationOwner(tx, hashToken(token), now());
    if (!owner) throw new Refusal('bad_request', 'token_invalid');
    await lockUserStatus(tx, owner.tenantId, owner.userId);
    const verification = await takeEmailVerification(tx, hashToken(token), now());
    if (!verification) throw new Refusal('bad_request', 'token_invalid');
    // An account no longer waiting (deactivated before verifying) is not brought back by an old
    // link; the refusal rolls back the delete, so the row stays as it was.
    if (
      !(await activatePendingUser(tx, verification.tenantId, verification.userId, passwordHash))
    ) {
      throw new Refusal('bad_request', 'token_invalid');
    }
  });
}
