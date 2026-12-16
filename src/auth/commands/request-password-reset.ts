import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import {
  findUserByEmail,
  lockUserStatus,
  replaceEmailVerification,
  replacePasswordReset,
} from '../queries.ts';
import { newToken, VERIFICATION_LIFETIME_MS } from '../verification-token.ts';
import { takeResendSlot } from './resend-verification.ts';

/** Contract: a reset link works for 60 minutes (`/auth/password-reset/request`). */
export const RESET_LIFETIME_MS = 60 * 60 * 1000;

/**
 * Emails a reset link to someone who forgot their password (FR-8.1). The caller never learns
 * whether the email has an account (FR-8.2): every call ends the same way, and every call counts
 * in the hourly limit shared with resend and sign-up, whether or not anyone holds the email.
 * - an active account gets a reset link, and its earlier one stops working;
 * - an account still waiting for verification has no password to reset, so it gets a fresh
 *   verification link instead, which is how it sets its first one;
 * - any other account (deactivated, invited, prepared) and an unknown email get nothing.
 */
export async function requestPasswordReset(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  input: { email: string },
): Promise<void> {
  const email = input.email.toLowerCase();
  const { token, hash } = newToken();

  await db.transaction().execute(async (tx) => {
    const at = now();
    const slot = await takeResendSlot(tx, email, at);
    if (!slot.taken) {
      throw new Refusal('rate_limited', 'too_many_attempts', {
        retryAfterSeconds: slot.retryAfterSeconds,
      });
    }

    // System-wide: the account may sit outside every registered domain (`outside_domains`, or a
    // domain removed after it joined), and its owner must still be able to reset.
    const found = await findUserByEmail(tx, email);
    // The user row first, then the link, the order deactivation takes them in, and the status is
    // judged again under the lock: a call that waited for a deactivation or clearing sees it and
    // leaves no link behind (the link's foreign key does not wait for the row).
    const account = found
      ? { ...found, status: await lockUserStatus(tx, found.tenantId, found.userId) }
      : null;
    if (account?.status === 'active') {
      const { tenantId, userId } = account;
      await replacePasswordReset(tx, {
        tenantId,
        userId,
        tokenHash: hash,
        expiresAt: new Date(at.getTime() + RESET_LIFETIME_MS),
        at,
      });
      await queueEmail(
        { db: tx, now },
        {
          tenantId,
          userId,
          template: 'reset_password',
          linkPath: `/reset-password?token=${token}`,
        },
      );
    } else if (account?.status === 'pending_verification') {
      const { tenantId, userId } = account;
      await replaceEmailVerification(tx, {
        tenantId,
        userId,
        tokenHash: hash,
        expiresAt: new Date(at.getTime() + VERIFICATION_LIFETIME_MS),
        at,
      });
      await queueEmail(
        { db: tx, now },
        { tenantId, userId, template: 'verify_email', linkPath: `/verify-email?token=${token}` },
      );
    }
  });
}
