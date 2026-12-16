import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { isCommonPassword } from '../common-passwords.ts';
import { hashPassword } from '../password.ts';
import {
  deleteLoginFailuresOfEmail,
  deleteSessionsOf,
  findPasswordResetOwner,
  isPasswordResetLive,
  lockUserStatus,
  setPasswordOfActiveUser,
  takePasswordReset,
} from '../queries.ts';
import { hashToken } from '../verification-token.ts';

export type ConfirmPasswordResetInput = { token: string; password: string };

/**
 * Sets a new password from a reset link (FR-8.1) and ends every session of the user (FR-8.3).
 * A reset is usually the reaction to someone else knowing the password, so a session that person
 * already opened must not outlive it; the browser that asked is signed out too and signs in again.
 * The account's failed logins are cleared, so a locked-out person who proved the inbox gets in.
 * All of it commits together or not at all: a new password with the old sessions still alive
 * would be the one outcome worse than no change.
 * Unknown, used, and expired links all get `token_invalid`, as at verification. A refused
 * password is checked first and leaves the link usable.
 */
export async function confirmPasswordReset(
  { db, now, config }: Pick<Deps, 'db' | 'now' | 'config'>,
  { token, password }: ConfirmPasswordResetInput,
): Promise<void> {
  if (isCommonPassword(password)) {
    throw new Refusal('invalid', 'validation_failed', {
      errors: [{ field: 'password', code: 'password_too_common' }],
    });
  }
  // Hashing costs a quarter second of CPU, and this endpoint needs no session, so a token that
  // could never work is refused before it; the transaction below still decides, since the token
  // may be used up in between.
  if (!(await isPasswordResetLive(db, hashToken(token), now()))) {
    throw new Refusal('bad_request', 'token_invalid');
  }
  // Outside the transaction: a quarter second of hashing should not hold a pooled connection.
  const passwordHash = await hashPassword(password, config.PASSWORD_LOG2_N);

  await db.transaction().execute(async (tx) => {
    // The user row first, then the link, the order deactivation takes them in; a user cleared
    // meanwhile has no reset left to take.
    const owner = await findPasswordResetOwner(tx, hashToken(token), now());
    if (!owner) throw new Refusal('bad_request', 'token_invalid');
    await lockUserStatus(tx, owner.tenantId, owner.userId);
    const reset = await takePasswordReset(tx, hashToken(token), now());
    if (!reset) throw new Refusal('bad_request', 'token_invalid');
    // An account deactivated after asking is not given a password by an old link; the refusal
    // rolls back the delete, so the row stays as it was.
    const email = await setPasswordOfActiveUser(tx, reset.tenantId, reset.userId, passwordHash);
    if (!email) throw new Refusal('bad_request', 'token_invalid');
    await deleteSessionsOf(tx, reset.tenantId, reset.userId);
    await deleteLoginFailuresOfEmail(tx, email);
  });
}
