import { verifyNothing, verifyPassword } from '../../auth/password.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { hmacSha1 } from '../../platform/crypto/hmac.ts';
import { open } from '../../platform/crypto/seal.ts';
import { checkCode } from '../core/totp.ts';
import {
  deleteOperatorLoginFailuresOfEmailBefore,
  findOperatorLoginAccount,
  findOperatorMe,
  useOperatorStep,
} from '../queries.ts';
import { recordOperatorEvent } from './record-operator-event.ts';
import { reserveOperatorAttempt } from './reserve-operator-attempt.ts';
import { startOperatorSession } from './start-operator-session.ts';

export type OperatorLoginInput = { email: string; password: string; code: string };

/**
 * One call with email, password, and code. Every refusal is the same 401 `invalid_credentials`,
 * and an email nobody holds costs the same password-hash work as one somebody does.
 *
 * The attempt is counted as a failure before anything is checked (and can be 429); a success takes
 * its count back. The password is checked outside the transaction so scrypt holds no pooled
 * connection. The transaction records the code's step (a step already used is refused, also
 * against a simultaneous sign-in with the same code; so is a code of a secret an Owner's reset
 * cleared meanwhile) and starts the session, which exists only if the operator is still `active`
 * at that moment.
 */
export async function operatorLogin(
  { db, now, config }: Pick<Deps, 'db' | 'now' | 'config'>,
  input: OperatorLoginInput & { ip: string },
): Promise<{
  sessionId: string;
  operator: { id: string; email: string; name: string; role: string };
}> {
  const email = input.email.toLowerCase();
  const attemptId = await reserveOperatorAttempt(db, email, input.ip, now());
  const account = await findOperatorLoginAccount(db, email);

  const passwordOk = account?.passwordHash
    ? await verifyPassword(input.password, account.passwordHash)
    : await verifyNothing(config.PASSWORD_LOG2_N);
  const step = account?.sealedSecret
    ? checkCode({
        hmac: hmacSha1,
        secret: open(account.sealedSecret, config.OPERATOR_SECRET_KEY),
        code: input.code,
        now: now(),
        lastStep: account.lastStep,
      })
    : null;
  if (
    account?.status !== 'active' ||
    !passwordOk ||
    step === null ||
    account.sealedSecret === null
  ) {
    throw new Refusal('unauthenticated', 'invalid_credentials');
  }

  const { sealedSecret } = account;
  // Every refusal below leaves the reserved row in place: that is the failure count.
  return db.transaction().execute(async (tx) => {
    if (!(await useOperatorStep(tx, account.operatorId, step, sealedSecret))) {
      throw new Refusal('unauthenticated', 'invalid_credentials');
    }
    // A deactivation that committed while the password was being checked leaves no session.
    const sessionId = await startOperatorSession({ db: tx, now }, account.operatorId);
    if (!sessionId) throw new Refusal('unauthenticated', 'invalid_credentials');
    await deleteOperatorLoginFailuresOfEmailBefore(tx, email, attemptId);
    await recordOperatorEvent(
      { db: tx, now },
      {
        operatorId: account.operatorId,
        action: 'operator.signed_in',
        targetType: 'operator',
        targetId: account.operatorId,
      },
    );
    const operator = await findOperatorMe(tx, account.operatorId);
    if (!operator) throw new Error('An operator who just signed in has no row'); // defect, not a refusal
    return { sessionId, operator };
  });
}
