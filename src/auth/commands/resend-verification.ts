import { secondsUntilFree } from '../../core/attempt-window.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { findTenantAccess } from '../../organization/tenant-access.ts';
import type { Db } from '../../platform/db/db.ts';
import {
  findPendingUserByEmail,
  insertResend,
  lockResendsOf,
  lockUserStatus,
  recentResendsOf,
  replaceEmailVerification,
} from '../queries.ts';
import { newToken, VERIFICATION_LIFETIME_MS } from '../verification-token.ts';

/** Contract: `/auth/resend-verification` is limited to 3 calls per email per hour. */
export const RESEND_LIMIT = 3;
export const RESEND_WINDOW_MS = 60 * 60 * 1000;

/**
 * Counts one more account-email call for an email, under the email's lock, or says how long to
 * wait when the hourly limit is reached. The lock lives until the transaction ends, so two calls
 * at the same instant count one after the other. Resend, sign-up on a known address (T25), and
 * password reset share this count, so the limit holds however the email is asked for.
 * The count is per typed email, whether or not anyone holds it, so the 429 reveals nothing.
 */
export async function takeResendSlot(
  tx: Db,
  email: string,
  at: Date,
): Promise<{ taken: true } | { taken: false; retryAfterSeconds: number }> {
  const slot = await checkResendSlot(tx, email, at);
  if (slot.taken) await insertResend(tx, email, at);
  return slot;
}

/**
 * The first half of `takeResendSlot`: takes the email's lock and says whether a slot is free,
 * without spending it; the caller spends it with `insertResend` under the same lock. For a call
 * that must lock the user row and judge the account between the two, so a slot is never spent on
 * an account that is gone. The email's lock is still taken before the user row, as in resend.
 */
export async function checkResendSlot(
  tx: Db,
  email: string,
  at: Date,
): Promise<{ taken: true } | { taken: false; retryAfterSeconds: number }> {
  await lockResendsOf(tx, email);
  const recent = await recentResendsOf(tx, email, new Date(at.getTime() - RESEND_WINDOW_MS));
  const retryAfterSeconds = secondsUntilFree(recent, RESEND_LIMIT, RESEND_WINDOW_MS, at);
  if (retryAfterSeconds !== null) return { taken: false, retryAfterSeconds };
  return { taken: true };
}

/**
 * Sends a new verification link to an account still waiting for one (FR-2.3); the old link stops
 * working. Like sign-up, the caller never learns whether the email has an account: every call
 * ends the same way, and the limit counts calls per email whether or not anyone holds it.
 */
export async function resendVerification(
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

    // System-wide: the account may sit in another tenant than its domain's, or outside every
    // registered domain.
    const pending = await findPendingUserByEmail(tx, email);
    if (!pending) return;
    // A suspended or ended tenant gets the usual 202 and no email: a new person joining is a
    // change (ADR 0017). The slot above stays spent, so the limit looks the same everywhere.
    if ((await findTenantAccess(tx, pending.tenantId, at)) !== 'open') return;
    // The user row first, then the link, the order deactivation takes them in; judged again under
    // the lock, so a clearing that this call waited for leaves no link and no email.
    if ((await lockUserStatus(tx, pending.tenantId, pending.userId)) !== 'pending_verification') {
      return;
    }
    await replaceEmailVerification(tx, {
      ...pending,
      tokenHash: hash,
      expiresAt: new Date(at.getTime() + VERIFICATION_LIFETIME_MS),
      at,
    });
    await queueEmail(
      { db: tx, now },
      { ...pending, template: 'verify_email', linkPath: `/verify-email?token=${token}` },
    );
  });
}
