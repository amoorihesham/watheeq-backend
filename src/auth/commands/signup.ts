import { type FieldError, Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import type { Locale } from '../../platform/db/schema.ts';
import { isCommonPassword } from '../common-passwords.ts';
import { hashPassword } from '../password.ts';
import {
  findTenantIdByDomain,
  findUserByEmail,
  insertEmailVerification,
  insertPendingRequester,
} from '../queries.ts';
import { newToken, VERIFICATION_LIFETIME_MS } from '../verification-token.ts';

export type SignupInput = { email: string; name: string; password: string; locale: Locale };

/**
 * A requester signs up with a work email (FR-2.1, FR-2.3).
 *
 * The caller learns only two things: whether the email's domain is registered, and whether the
 * password is acceptable. Both are true or false for everyone, so neither reveals who has an
 * account. Whether the email already has one is never answered: a new address gets a verification
 * email, an existing one gets a "you already have an account" email, and both calls end the same.
 * That is also why the checks run in this order, and why the slow password hash runs in both
 * cases: answering an existing account sooner would tell a stopwatch what the reply hides.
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
  if (isCommonPassword(input.password))
    errors.push({ field: 'password', code: 'password_too_common' });
  if (!tenantId || errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });

  // Outside the transaction: a quarter second of hashing should not hold a pooled connection.
  const passwordHash = await hashPassword(input.password);
  const { token, hash } = newToken();

  await db.transaction().execute(async (tx) => {
    const at = now();
    const userId = await insertPendingRequester(
      tx,
      tenantId,
      { email, name: input.name, locale: input.locale, passwordHash },
      at,
    );

    if (userId) {
      await insertEmailVerification(tx, {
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
      return;
    }

    // The account may sit in another tenant than the domain's (an address that moved), so the
    // email goes to the tenant that holds the account.
    const existing = await findUserByEmail(tx, email);
    if (!existing) throw new Error('signup: the email conflicted but no account holds it');
    await queueEmail(
      { db: tx, now },
      { ...existing, template: 'account_exists', linkPath: '/login' },
    );
  });
}
