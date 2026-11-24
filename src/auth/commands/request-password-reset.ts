import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import {
  findTenantIdByDomain,
  findUserByEmail,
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
  const domain = email.slice(email.lastIndexOf('@') + 1);
  const { token, hash } = newToken();

  await db.transaction().execute(async (tx) => {
    const at = now();
    const account = await findUserByEmail(tx, email);
    // The count is kept under the domain's tenant, as resend and sign-up keep it, so all three
    // share one limit. An account may sit outside every registered domain (`outside_domains`, or
    // a domain removed after it joined), and its owner must still be able to reset, so it is
    // counted under the account's tenant. An address with neither can never receive an email and
    // is skipped without a count.
    const countTenantId = (await findTenantIdByDomain(tx, domain)) ?? account?.tenantId;
    if (!countTenantId) return;

    const slot = await takeResendSlot(tx, countTenantId, email, at);
    if (!slot.taken) {
      throw new Refusal('rate_limited', 'too_many_attempts', {
        retryAfterSeconds: slot.retryAfterSeconds,
      });
    }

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
