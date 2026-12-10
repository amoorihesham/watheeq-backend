import { type FieldError, Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import type { Locale } from '../../platform/db/schema.ts';
import {
  deleteInvitationOf,
  findPendingUserByEmail,
  findTenantIdByDomain,
  findUserByEmail,
  insertEmailVerification,
  insertPendingRequester,
  refreshPendingProfile,
  replaceEmailVerification,
  turnUnfinishedIntoPending,
} from '../queries.ts';
import { newToken, VERIFICATION_LIFETIME_MS } from '../verification-token.ts';
import { takeResendSlot } from './resend-verification.ts';

export type SignupInput = { email: string; name: string; locale: Locale };

/**
 * A requester signs up with a work email (FR-2.1, FR-2.3). Sign-up sets no password: the account
 * gets one when its owner follows the emailed link (`verifyEmail`), so a stranger who signs up
 * first with someone else's address leaves nothing behind for the owner to activate.
 *
 * The caller learns only one thing: whether the email's domain is registered, which is the same
 * for everyone. Whether the email already has an account is never answered, and every call that
 * passes the domain check ends the same way (202):
 * - a new address gets an account waiting for verification and a verification email;
 * - a prepared address (a handler logged a request for it) or an invited one (an administrator
 *   invited it) is completed by this call: the account
 *   waits for verification with this call's name and language, gets the same verification email,
 *   and loses its invitation, so exactly one path (this link or the invite link) completes it,
 *   and the requests already logged for it show up once it is verified, and an invited account keeps
 *   its roles;
 * - an address still waiting gets a fresh link that kills the old one, and the name and language
 *   of this call; it counts in the resend limit, and past the limit no email is sent;
 * - an active or deactivated account gets a "you already have an account" email; it counts in the
 *   same limit, so sign-up cannot be used to flood the owner's inbox.
 */
export async function signup(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  input: SignupInput,
): Promise<void> {
  const email = input.email.toLowerCase();
  const domain = email.slice(email.lastIndexOf('@') + 1);

  const tenantId = await findTenantIdByDomain(db, domain);
  const errors: FieldError[] = [];
  if (!tenantId) errors.push({ field: 'email', code: 'domain_not_registered' });
  if (!tenantId || errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });

  const { token, hash } = newToken();

  await db.transaction().execute(async (tx) => {
    const at = now();
    const expiresAt = new Date(at.getTime() + VERIFICATION_LIFETIME_MS);
    const profile = { name: input.name, locale: input.locale };

    // The unique index decides which of two new sign-ups at the same instant creates the account.
    const userId = await insertPendingRequester(tx, tenantId, { email, ...profile }, at);
    if (userId) {
      await insertEmailVerification(tx, { tenantId, userId, tokenHash: hash, expiresAt, at });
      await queueEmail(
        { db: tx, now },
        { tenantId, userId, template: 'verify_email', linkPath: `/verify-email?token=${token}` },
      );
      return;
    }

    // The account may sit in another tenant than the domain's (an address that moved), so the
    // emails go to the tenant that holds the account.
    const prepared = await findUserByEmail(tx, email);
    if (prepared?.status === 'prepared' || prepared?.status === 'invited') {
      const { tenantId: holder, userId: preparedId } = prepared;
      await deleteInvitationOf(tx, holder, preparedId);
      // False when an accept-invite completed the account first: this call then falls through and
      // finds it active, like any sign-up on an existing account.
      if (await turnUnfinishedIntoPending(tx, holder, preparedId, profile)) {
        await replaceEmailVerification(tx, {
          tenantId: holder,
          userId: preparedId,
          tokenHash: hash,
          expiresAt,
          at,
        });
        await queueEmail(
          { db: tx, now },
          {
            tenantId: holder,
            userId: preparedId,
            template: 'verify_email',
            linkPath: `/verify-email?token=${token}`,
          },
        );
        return;
      }
    }

    const pending = await findPendingUserByEmail(tx, email);
    if (pending) {
      const slot = await takeResendSlot(tx, email, at);
      if (!slot.taken) return; // past the limit: skip the email, the reply stays 202
      await refreshPendingProfile(tx, pending.tenantId, pending.userId, profile);
      await replaceEmailVerification(tx, { ...pending, tokenHash: hash, expiresAt, at });
      await queueEmail(
        { db: tx, now },
        { ...pending, template: 'verify_email', linkPath: `/verify-email?token=${token}` },
      );
      return;
    }

    const existing = await findUserByEmail(tx, email);
    if (!existing) throw new Error('signup: the email conflicted but no account holds it');
    const slot = await takeResendSlot(tx, email, at);
    if (!slot.taken) return; // past the limit: skip the email, the reply stays 202
    await queueEmail(
      { db: tx, now },
      { ...existing, template: 'account_exists', linkPath: '/login' },
    );
  });
}
