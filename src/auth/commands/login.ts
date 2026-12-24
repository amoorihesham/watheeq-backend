import { secondsUntilFree } from '../../core/attempt-window.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findTenantAccess } from '../../organization/tenant-access.ts';
import { verifyNothing, verifyPassword } from '../password.ts';
import {
  deleteLoginFailure,
  deleteLoginFailuresOfEmailBefore,
  findLoginAccount,
  insertLoginFailure,
  insertSession,
  lockLoginCountsOf,
  recentLoginFailures,
} from '../queries.ts';
import { newToken } from '../verification-token.ts';

export type LoginInput = { email: string; password: string };

/** 5 failures for one email lock its login; 30 for one IP lock that address (T14). */
export const ACCOUNT_FAILURE_LIMIT = 5;
export const IP_FAILURE_LIMIT = 30;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;

/**
 * Counts this attempt as a failure up front, or refuses it if either limit is already reached.
 * Counting before the password check, under a lock, is what stops simultaneous attempts from all
 * passing the check; the attempt is taken back later if it turns out not to be a failure.
 * The refusal comes before the password is looked at, so the right password gets no answer either,
 * and an email nobody holds is limited exactly like one somebody does.
 */
async function reserveAttempt(
  db: Deps['db'],
  email: string,
  ip: string,
  at: Date,
): Promise<string> {
  return db.transaction().execute(async (tx) => {
    await lockLoginCountsOf(tx, email, ip);
    const recent = await recentLoginFailures(
      tx,
      email,
      ip,
      new Date(at.getTime() - LOGIN_WINDOW_MS),
    );
    // Either limit refuses; the wait is until both let an attempt through.
    const waits = [
      secondsUntilFree(recent.byEmail, ACCOUNT_FAILURE_LIMIT, LOGIN_WINDOW_MS, at),
      secondsUntilFree(recent.byIp, IP_FAILURE_LIMIT, LOGIN_WINDOW_MS, at),
    ].filter((wait): wait is number => wait !== null);
    if (waits.length > 0) {
      throw new Refusal('rate_limited', 'too_many_attempts', {
        retryAfterSeconds: Math.max(...waits),
      });
    }
    return insertLoginFailure(tx, email, ip, at);
  });
}

export async function login(
  { db, now, config }: Pick<Deps, 'db' | 'now' | 'config'>,
  input: LoginInput & { ip: string },
): Promise<{ sessionId: string; tenantId: string; userId: string; at: Date }> {
  const lowerEmail = input.email.toLowerCase();
  // One instant for the whole sign-in, returned so the caller reads the account at the same one:
  // a clock that crosses midnight between two reads could pass the tenant check and then see it
  // closed.
  const at = now();
  // Every `invalid_credentials` below leaves the reserved row in place: that is the failure count.
  const attemptId = await reserveAttempt(db, lowerEmail, input.ip, at);
  const account = await findLoginAccount(db, lowerEmail);
  // A pending account has no password yet (migration 0009), so it takes this path too: the same
  // scrypt cost and the same answer as an email nobody holds.
  if (!account || account.passwordHash == null) {
    await verifyNothing(config.PASSWORD_LOG2_N);
    throw new Refusal('unauthenticated', 'invalid_credentials');
  }

  const passwordOk = await verifyPassword(input.password, account.passwordHash);
  if (!passwordOk) throw new Refusal('unauthenticated', 'invalid_credentials');

  if (account.status !== 'active') throw new Refusal('unauthenticated', 'invalid_credentials');

  // From an ended tenant's deletion day (`tenant-lifecycle.ts`) nobody signs in (FR-O6.2). The
  // answer is the one an unknown account gets, and it comes after the password check so it costs
  // the same.
  if ((await findTenantAccess(db, account.tenantId, at)) === 'closed') {
    throw new Refusal('unauthenticated', 'invalid_credentials');
  }

  const { hash, token } = newToken();
  const started = await insertSession(db, {
    idHash: hash,
    userId: account.userId,
    tenantId: account.tenantId,
    passwordHash: account.passwordHash,
    at,
  });
  // The password was right a moment ago, but a reset or a deactivation committed while it was
  // being checked: the answer is the one the account now gives.
  // Its reserved row stays, so the attempt counts as the failure it now is.
  if (!started) throw new Refusal('unauthenticated', 'invalid_credentials');

  await deleteLoginFailuresOfEmailBefore(db, lowerEmail, attemptId);
  await deleteLoginFailure(db, attemptId);

  return { sessionId: token, tenantId: account.tenantId, userId: account.userId, at };
}
