import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import type { Db } from '../../platform/db/db.ts';
import {
  findPendingUserByEmail,
  findTenantIdByDomain,
  insertResend,
  lockResendsOf,
  recentResendsOf,
  replaceEmailVerification,
} from '../queries.ts';
import { newToken, VERIFICATION_LIFETIME_MS } from '../verification-token.ts';

/** Contract: `/auth/resend-verification` is limited to 3 calls per email per hour. */
export const RESEND_LIMIT = 3;
export const RESEND_WINDOW_MS = 60 * 60 * 1000;

/**
 * Counts one more verification-email call for an email, under the email's lock, or says how long
 * to wait when the hourly limit is reached. The lock lives until the transaction ends, so two
 * calls at the same instant count one after the other. Sign-up on a pending address shares this
 * count (T25), so the limit holds however the link is asked for.
 */
export async function takeResendSlot(
  tx: Db,
  tenantId: string,
  email: string,
  at: Date,
): Promise<{ taken: true } | { taken: false; retryAfterSeconds: number }> {
  await lockResendsOf(tx, email);
  const recent = await recentResendsOf(
    tx,
    tenantId,
    email,
    new Date(at.getTime() - RESEND_WINDOW_MS),
  );
  const oldest = recent[0];
  if (oldest && recent.length >= RESEND_LIMIT) {
    // The oldest call leaves the window first; that frees the next slot.
    const waitMs = oldest.getTime() + RESEND_WINDOW_MS - at.getTime();
    return { taken: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
  }
  await insertResend(tx, tenantId, email, at);
  return { taken: true };
}

/**
 * Sends a new verification link to an account still waiting for one (FR-2.3); the old link stops
 * working. Like sign-up, the caller never learns whether the email has an account: every call
 * ends the same way, and the limit counts calls per email whether or not anyone holds it.
 * Only an unregistered domain is skipped silently, since it can never receive an email.
 */
export async function resendVerification(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  input: { email: string },
): Promise<void> {
  const email = input.email.toLowerCase();
  const domain = email.slice(email.lastIndexOf('@') + 1);
  const tenantId = await findTenantIdByDomain(db, domain);
  if (!tenantId) return;

  const { token, hash } = newToken();

  await db.transaction().execute(async (tx) => {
    const at = now();
    const slot = await takeResendSlot(tx, tenantId, email, at);
    if (!slot.taken) {
      throw new Refusal('rate_limited', 'too_many_attempts', {
        retryAfterSeconds: slot.retryAfterSeconds,
      });
    }

    // As in sign-up, the account may sit in another tenant than the domain's.
    const pending = await findPendingUserByEmail(tx, email);
    if (!pending) return;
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
