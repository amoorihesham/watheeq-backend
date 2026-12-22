import type { Transaction } from 'kysely';
import { type FieldError, Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { findTenantAccess } from '../../organization/tenant-access.ts';
import type { Db } from '../../platform/db/db.ts';
import type { DB, Locale } from '../../platform/db/schema.ts';
import {
  deleteInvitationOf,
  findPendingUserByEmail,
  findTenantIdByDomain,
  findUserByEmail,
  insertEmailVerification,
  insertPendingRequester,
  insertResend,
  lockUserStatus,
  refreshPendingProfile,
  replaceEmailVerification,
  turnUnfinishedIntoPending,
} from '../queries.ts';
import { newToken, VERIFICATION_LIFETIME_MS } from '../verification-token.ts';
import { checkResendSlot, takeResendSlot } from './resend-verification.ts';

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
 * - an active account gets a "you already have an account" email; it counts in the same limit,
 *   so sign-up cannot be used to flood the owner's inbox;
 * - a deactivated account gets no email, but the call counts in the same limit, so the answer
 *   and the limit look the same as for an active one.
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

  // A suspended or ended tenant answers the same 202 and creates and sends nothing, so a stranger
  // learns nothing about it (ADR 0017).
  if (!(await isOpen(db, tenantId, now()))) return;

  const { token, hash } = newToken();

  // A deactivation that clears the address while this call waits for its row leaves nothing to
  // refresh and no account holding the address: the call then starts over, and the address is free.
  await db.transaction().execute(async (tx) => {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (
        (await signupOnce(tx, now, { email, tenantId, profile: input, hash, token })) === 'done'
      ) {
        return;
      }
    }
    throw new Error('signup: the address kept changing under the call');
  });
}

const MAX_ATTEMPTS = 3;

/** The account may sit in another tenant than the domain's, so each tenant that is touched is judged. */
async function isOpen(db: Db, tenantId: string, at: Date): Promise<boolean> {
  return (await findTenantAccess(db, tenantId, at)) === 'open';
}

async function signupOnce(
  tx: Transaction<DB>,
  now: Deps['now'],
  call: {
    email: string;
    tenantId: string;
    profile: { name: string; locale: Locale };
    hash: Buffer;
    token: string;
  },
): Promise<'done' | 'again'> {
  const { email, tenantId, hash, token } = call;
  const profile = { name: call.profile.name, locale: call.profile.locale };
  const at = now();
  const expiresAt = new Date(at.getTime() + VERIFICATION_LIFETIME_MS);

  // The unique index decides which of two new sign-ups at the same instant creates the account.
  const userId = await insertPendingRequester(tx, tenantId, { email, ...profile }, at);
  if (userId) {
    await insertEmailVerification(tx, { tenantId, userId, tokenHash: hash, expiresAt, at });
    await queueEmail(
      { db: tx, now },
      { tenantId, userId, template: 'verify_email', linkPath: `/verify-email?token=${token}` },
    );
    return 'done';
  }

  // The account may sit in another tenant than the domain's (an address that moved), so the
  // emails go to the tenant that holds the account.
  const prepared = await findUserByEmail(tx, email);
  if (prepared?.status === 'prepared' || prepared?.status === 'invited') {
    const { tenantId: holder, userId: preparedId } = prepared;
    if (!(await isOpen(tx, holder, at))) return 'done';
    // The user row first, then its invitation, the order deactivation takes them in. The
    // status is judged again under the lock: a call that waited sees what the winner left.
    const status = await lockUserStatus(tx, holder, preparedId);
    if (status === 'prepared' || status === 'invited') {
      await deleteInvitationOf(tx, holder, preparedId);
      // The row is locked and was judged just above, so this always changes it; a miss is a
      // lock gone missing, and answers 500 rather than a quiet 202 (codebase.md section 5).
      if (!(await turnUnfinishedIntoPending(tx, holder, preparedId, profile))) {
        throw new Error(`signup: ${preparedId} changed under its own lock`);
      }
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
      return 'done';
    }
    return 'again';
  }

  const pending = await findPendingUserByEmail(tx, email);
  if (pending) {
    if (!(await isOpen(tx, pending.tenantId, at))) return 'done';
    // The email's count lock first (as resend does), then the user row, the order deactivation
    // takes it in; the slot is spent only once the account is judged still waiting, so a row
    // cleared or verified while this call waited costs the address no slot.
    const slot = await checkResendSlot(tx, email, at);
    if (!slot.taken) return 'done'; // past the limit: skip the email, the reply stays 202
    if ((await lockUserStatus(tx, pending.tenantId, pending.userId)) !== 'pending_verification') {
      return 'again'; // verified or cleared while this call waited for the row
    }
    await insertResend(tx, email, at);
    if (!(await refreshPendingProfile(tx, pending.tenantId, pending.userId, profile))) {
      throw new Error(`signup: ${pending.userId} changed under its own lock`);
    }
    await replaceEmailVerification(tx, { ...pending, tokenHash: hash, expiresAt, at });
    await queueEmail(
      { db: tx, now },
      { ...pending, template: 'verify_email', linkPath: `/verify-email?token=${token}` },
    );
    return 'done';
  }

  const existing = await findUserByEmail(tx, email);
  if (!existing) return 'again'; // the holder was cleared since the insert met it
  if (!(await isOpen(tx, existing.tenantId, at))) return 'done';
  const slot = await takeResendSlot(tx, email, at);
  if (!slot.taken) return 'done'; // past the limit: skip the email, the reply stays 202
  // A deactivated account is emailed nothing (FR-8.4), but the slot above is spent all the same,
  // so the limit and the reply look the same as for an active account.
  if (existing.status === 'deactivated') return 'done';
  await queueEmail(
    { db: tx, now },
    { ...existing, template: 'account_exists', linkPath: '/login' },
  );
  return 'done';
}
