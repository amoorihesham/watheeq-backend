import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findTenantAccess, requireOpenTenant } from '../../organization/tenant-access.ts';
import type { Locale } from '../../platform/db/schema.ts';
import { isCommonPassword } from '../common-passwords.ts';
import { hashPassword } from '../password.ts';
import {
  completeInvitedUser,
  findInvitationOwner,
  isInvitationLive,
  lockUserStatus,
  takeInvitation,
} from '../queries.ts';
import { hashToken } from '../verification-token.ts';

export type AcceptInviteInput = { token: string; name: string; password: string; locale: Locale };

/**
 * Completes the `prepared` or `invited` account an invitation link belongs to (FR-2.2, FR-3.4).
 * It has the shape of `verifyEmail`: the link is a bearer token, so whoever holds it gets the
 * account, which is why only its hash is stored, it lives 7 days, and it works once. Unknown,
 * expired, used, replaced, and wrong-status all get the same `token_invalid`. A refused password
 * is checked first and leaves the link unused. No session is opened; the person logs in next.
 */
export async function acceptInvite(
  { db, now, config }: Pick<Deps, 'db' | 'now' | 'config'>,
  { token, name, password, locale }: AcceptInviteInput,
): Promise<void> {
  if (isCommonPassword(password)) {
    throw new Refusal('invalid', 'validation_failed', {
      errors: [{ field: 'password', code: 'password_too_common' }],
    });
  }
  // Hashing costs a quarter second of CPU and this endpoint needs no session, so a token that
  // could never work is refused before it; the transaction below still decides, since the link
  // may be used up or replaced in between.
  if (!(await isInvitationLive(db, hashToken(token), now()))) {
    throw new Refusal('bad_request', 'token_invalid');
  }
  // A new person joining is a change: refused in a suspended or read-only tenant, and the link
  // stays unused (ADR 0017). The token is live, so its owner exists; judged before the hashing.
  const invitedOwner = await findInvitationOwner(db, hashToken(token), now());
  if (!invitedOwner) throw new Refusal('bad_request', 'token_invalid');
  requireOpenTenant(await findTenantAccess(db, invitedOwner.tenantId, now()));
  // Outside the transaction: a quarter second of hashing should not hold a pooled connection.
  const passwordHash = await hashPassword(password, config.PASSWORD_LOG2_N);

  await db.transaction().execute(async (tx) => {
    // The user row first, then the link: deactivation takes them in that order, and the other
    // order would meet it in a circle. A user cleared meanwhile has no invitation left to take.
    const owner = await findInvitationOwner(tx, hashToken(token), now());
    if (!owner) throw new Refusal('bad_request', 'token_invalid');
    await lockUserStatus(tx, owner.tenantId, owner.userId);
    const invitation = await takeInvitation(tx, hashToken(token), now());
    if (!invitation) throw new Refusal('bad_request', 'token_invalid');
    // An account that signed up or was deactivated meanwhile is not taken over by an old link; the
    // refusal rolls back the delete, so the invitation stays as it was.
    if (
      !(await completeInvitedUser(tx, invitation.tenantId, invitation.userId, {
        name,
        locale,
        passwordHash,
      }))
    ) {
      throw new Refusal('bad_request', 'token_invalid');
    }
  });
}
