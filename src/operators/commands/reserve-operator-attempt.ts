import { secondsUntilFree } from '../../core/attempt-window.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import {
  insertOperatorLoginFailure,
  lockOperatorLoginCountsOf,
  recentOperatorLoginFailures,
} from '../queries.ts';

/** 5 failures for one email lock its operator sign-in; 30 for one IP lock that address. */
export const OPERATOR_ACCOUNT_FAILURE_LIMIT = 5;
export const OPERATOR_IP_FAILURE_LIMIT = 30;
export const OPERATOR_LOGIN_WINDOW_MS = 15 * 60 * 1000;

/**
 * Counts this attempt as a failure up front, or refuses it with 429 if either limit is already
 * reached. Counting before the secrets are checked, under a lock, is what stops simultaneous
 * attempts from all passing the check; a success takes its row back. Returns the row's ID.
 */
export async function reserveOperatorAttempt(
  db: Deps['db'],
  email: string,
  ip: string,
  at: Date,
): Promise<string> {
  return db.transaction().execute(async (tx) => {
    await lockOperatorLoginCountsOf(tx, email, ip);
    const recent = await recentOperatorLoginFailures(
      tx,
      email,
      ip,
      new Date(at.getTime() - OPERATOR_LOGIN_WINDOW_MS),
    );
    const waits = [
      secondsUntilFree(
        recent.byEmail,
        OPERATOR_ACCOUNT_FAILURE_LIMIT,
        OPERATOR_LOGIN_WINDOW_MS,
        at,
      ),
      secondsUntilFree(recent.byIp, OPERATOR_IP_FAILURE_LIMIT, OPERATOR_LOGIN_WINDOW_MS, at),
    ].filter((wait): wait is number => wait !== null);
    if (waits.length > 0) {
      throw new Refusal('rate_limited', 'too_many_attempts', {
        retryAfterSeconds: Math.max(...waits),
      });
    }
    return insertOperatorLoginFailure(tx, email, ip, at);
  });
}
