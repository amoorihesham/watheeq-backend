import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import { lockInvitedAccount } from '../../auth/commands/lock-invited-account.ts';
import { reissueInvitation } from '../../auth/commands/reissue-invitation.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { cancelPendingInviteEmails } from '../../notifications/commands/cancel-pending-invite-emails.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { canInvite, canInviteSomeone } from '../core/policies.ts';
import { findLiveGrants } from '../queries.ts';

/**
 * Sends an `invited` person a new invitation link and kills the old one (FR-2.2a), as often as
 * asked. Refuses in the order 403 (the caller may invite nobody, before any read), 404 (no such
 * user in this tenant), 409 `invalid_transition` (not `invited`), then 403 (the caller may not
 * invite someone with these roles or this address, by the rule of `inviteUser`).
 * One transaction replaces the link, records `user.invited` again with the caller as the actor,
 * drops an invitation email not yet sent, and queues a new one. No role is given, so the GC is
 * not told.
 * Locks the invited person's user row before the link, the order accept and deactivation take
 * them in. The roles are read after that lock, so a role granted meanwhile is judged.
 */
export async function resendInvitation(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  userId: string,
): Promise<void> {
  if (!canInviteSomeone(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  await db.transaction().execute(async (tx) => {
    const target = { tenantId: actor.tenantId, userId };
    const account = await lockInvitedAccount(tx, target);
    if (!account) throw new Refusal('not_found', 'not_found');
    if (!account.invited) throw new Refusal('conflict', 'invalid_transition');

    // A statement of its own after the lock, so it sees what a change it waited for committed.
    const grants = await findLiveGrants(tx, actor.tenantId, [userId], now());
    const roles = grants.map((grant) => grant.role);
    const placement = account.outsideDomains ? 'unregistered' : 'registered';
    if (!canInvite(actor.permissions, roles, placement)) {
      throw new Refusal('forbidden', 'forbidden');
    }

    const issued = await reissueInvitation({ db: tx, now }, target);
    if (issued === 'email_taken') throw new Error('a resend moves no address');

    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'user.invited',
        targetType: 'user',
        targetId: userId,
        data: { userId, roles, outsideDomains: account.outsideDomains },
      },
    );
    await cancelPendingInviteEmails(tx, target);
    await queueEmail(
      { db: tx, now },
      {
        ...target,
        template: 'user_invited',
        linkPath: `/accept-invite?token=${issued.token}`,
      },
    );
  });
}
