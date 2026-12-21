import { hashToken } from '../../auth/verification-token.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { randomSecretBytes } from '../../platform/crypto/hmac.ts';
import { seal } from '../../platform/crypto/seal.ts';
import type { OperatorLinkPurpose } from '../core/link-lifetime.ts';
import { newSecret, otpauthUri } from '../core/totp.ts';
import { setPendingSecret } from '../queries.ts';

export type EnrolmentStart = { purpose: OperatorLinkPurpose; email: string; otpauthUri: string };

/**
 * Checks an enrolment or relink link and holds a new authenticator secret on it, sealed; calling
 * again replaces the secret. Unknown, expired, and used links, and any link of a deactivated
 * operator, are `token_invalid`. The link is not used up: `finishOperatorEnrolment` does that.
 */
export async function startOperatorEnrolment(
  { db, now, config }: Pick<Deps, 'db' | 'now' | 'config'>,
  { token }: { token: string },
): Promise<EnrolmentStart> {
  const secret = newSecret(randomSecretBytes());
  const link = await setPendingSecret(
    db,
    hashToken(token),
    now(),
    seal(secret, config.OPERATOR_SECRET_KEY),
  );
  if (!link) throw new Refusal('bad_request', 'token_invalid');
  return { purpose: link.purpose, email: link.email, otpauthUri: otpauthUri(secret, link.email) };
}
