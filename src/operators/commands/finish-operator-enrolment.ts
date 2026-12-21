import { isCommonPassword } from '../../auth/common-passwords.ts';
import { hashPassword, verifyNothing, verifyPassword } from '../../auth/password.ts';
import { hashToken } from '../../auth/verification-token.ts';
import { type FieldError, Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { hmacSha1 } from '../../platform/crypto/hmac.ts';
import { open } from '../../platform/crypto/seal.ts';
import { checkCode } from '../core/totp.ts';
import {
  activateOperator,
  deleteOperatorLoginFailuresOfEmailBefore,
  findLiveOperatorLink,
  findOperatorMe,
  lockOperatorStatus,
  takeOperatorLink,
} from '../queries.ts';
import { recordOperatorEvent } from './record-operator-event.ts';
import { reserveOperatorAttempt } from './reserve-operator-attempt.ts';
import { startOperatorSession } from './start-operator-session.ts';

export type FinishEnrolmentInput = { token: string; password: string; code: string };

const MIN_NEW_PASSWORD_LENGTH = 12;

/**
 * Links the authenticator the link holds, sets the password (first invite) or checks it (relink),
 * makes the operator `active`, uses the link up, and starts a session, in one transaction.
 *
 * A wrong code, or a wrong password on a relink, is 401 and leaves the link usable; it counts as
 * a failed sign-in for the operator's email (and can be 429), since the link's holder could
 * otherwise guess without limit. The count is reserved before anything is checked.
 * A link that is unknown, expired, used, or of a deactivated operator is `token_invalid`, which
 * names no email and so is not counted. The password is hashed or checked outside the transaction
 * so a quarter second of scrypt holds no pooled connection.
 */
export async function finishOperatorEnrolment(
  { db, now, config }: Pick<Deps, 'db' | 'now' | 'config'>,
  input: FinishEnrolmentInput & { ip: string },
): Promise<{
  sessionId: string;
  operator: { id: string; email: string; name: string; role: string };
}> {
  const tokenHash = hashToken(input.token);
  const link = await findLiveOperatorLink(db, tokenHash, now());
  if (!link) throw new Refusal('bad_request', 'token_invalid');

  if (link.purpose === 'enrol') {
    const errors: FieldError[] = [];
    if ([...input.password].length < MIN_NEW_PASSWORD_LENGTH) {
      errors.push({ field: 'password', code: 'too_short' });
    } else if (isCommonPassword(input.password)) {
      errors.push({ field: 'password', code: 'password_too_common' });
    }
    if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });
  }

  const attemptId = await reserveOperatorAttempt(db, link.email, input.ip, now());

  // Both checks always run, so the answer and its time do not say which one failed.
  let passwordOk = true;
  if (link.purpose === 'relink') {
    passwordOk = link.passwordHash
      ? await verifyPassword(input.password, link.passwordHash)
      : await verifyNothing(config.PASSWORD_LOG2_N);
  }
  const pending = link.pendingSecret;
  const step =
    pending === null
      ? null
      : checkCode({
          hmac: hmacSha1,
          secret: open(pending, config.OPERATOR_SECRET_KEY),
          code: input.code,
          now: now(),
          lastStep: link.lastStep,
        });
  if (!passwordOk || pending === null || step === null) {
    throw new Refusal('unauthenticated', 'invalid_credentials');
  }
  const passwordHash =
    link.purpose === 'enrol' ? await hashPassword(input.password, config.PASSWORD_LOG2_N) : null;

  return db.transaction().execute(async (tx) => {
    // The operator row first, then the link: deactivation takes them in that order.
    if ((await lockOperatorStatus(tx, link.operatorId)) === null) {
      throw new Refusal('bad_request', 'token_invalid');
    }
    if (!(await takeOperatorLink(tx, tokenHash, now(), pending))) {
      // The link is still there but holds another secret: a start replaced it after the code was
      // read, so the code was checked against an old secret.
      if (await findLiveOperatorLink(tx, tokenHash, now())) {
        throw new Refusal('unauthenticated', 'invalid_credentials');
      }
      throw new Refusal('bad_request', 'token_invalid');
    }
    // A deactivation that committed while the password was being hashed leaves it deactivated.
    const activated = await activateOperator(tx, link.operatorId, {
      passwordHash,
      sealedSecret: pending,
      step,
    });
    if (!activated) throw new Refusal('bad_request', 'token_invalid');
    const sessionId = await startOperatorSession({ db: tx, now }, link.operatorId);
    if (!sessionId) throw new Refusal('bad_request', 'token_invalid');
    await deleteOperatorLoginFailuresOfEmailBefore(tx, link.email, attemptId);
    await recordOperatorEvent(
      { db: tx, now },
      {
        operatorId: link.operatorId,
        action: link.purpose === 'enrol' ? 'operator.enrolled' : 'operator.relinked',
        targetType: 'operator',
        targetId: link.operatorId,
      },
    );
    const operator = await findOperatorMe(tx, link.operatorId);
    if (!operator) throw new Error('An operator who just enrolled has no row'); // defect, not a refusal
    return { sessionId, operator };
  });
}
