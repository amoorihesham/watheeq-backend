import type { Transaction } from 'kysely';
import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import { reissueInvitation } from '../../auth/commands/reissue-invitation.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import type { Deps } from '../../deps.ts';
import { cancelPendingInviteEmails } from '../../notifications/commands/cancel-pending-invite-emails.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { lockOperatorCaller } from '../../operators/commands/lock-operator-caller.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import type { DB } from '../../platform/db/schema.ts';
import { requireTenantCanAcceptInvite } from '../tenant-access.ts';
import { lockTenantAdminInvite } from './lock-tenant-admin-invite.ts';

/**
 * Sends the first Tenant-Admin a new invitation link and kills the old one (FR-O2.3), while the
 * invite is unaccepted. Writes `user.invited` again to the tenant's record as Watheeq (no actor,
 * so the tenant never learns which operator) and `tenant.admin_invite_resent` to the operator
 * record, and queues the `user_invited` email (dropping one not yet sent, whose link is dead), in
 * one transaction.
 * Refuses in the order 403, 404 (no tenant), 409 `tenant_suspended`, `tenant_ended`, or
 * `invalid_transition` (a tenant that cannot accept a link: suspended, read-only, deleting, or
 * deleted), 404 (no invited account), 409 `invite_accepted`.
 * Locks the caller's operator row, then the tenant row `FOR SHARE`, then the Tenant-Admin's user
 * row, before the link: a suspension in flight finishes before the tenant is judged, and an accept
 * of the old link at the same moment queues behind the user row, so exactly one of them wins.
 */
export async function resendTenantAdminInvite(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  tenantId: string,
): Promise<void> {
  requireOperatorPermission(actor, 'manage_tenants');

  await db.transaction().execute(async (tx) => {
    await lockOperatorCaller(tx, actor, 'manage_tenants');
    await requireTenantCanAcceptInvite(tx, tenantId, now());
    const admin = await lockTenantAdminInvite(tx, tenantId, { movesAddress: false });
    await sendNewInviteLink(tx, now, actor, tenantId, admin);
  });
}

/**
 * The steps of a resend once the Tenant-Admin's row is locked and still `invited`: replace the
 * link, record `user.invited` and `tenant.admin_invite_resent`, and queue the email. A change to
 * the person's current address ends here too, so the tenant's record never claims a change that
 * did not happen.
 */
export async function sendNewInviteLink(
  tx: Transaction<DB>,
  now: Deps['now'],
  actor: OperatorActor,
  tenantId: string,
  admin: { userId: string; outsideDomains: boolean },
): Promise<void> {
  const issued = await reissueInvitation({ db: tx, now }, { tenantId, userId: admin.userId });
  if (issued === 'email_taken') throw new Error('a resend moves no address');

  await recordAuditEvent(
    { db: tx, now },
    {
      tenantId,
      actorId: null,
      actorKind: 'watheeq',
      action: 'user.invited',
      targetType: 'user',
      targetId: admin.userId,
      data: {
        userId: admin.userId,
        roles: ['tenant_admin'],
        outsideDomains: admin.outsideDomains,
      },
    },
  );
  await cancelPendingInviteEmails(tx, { tenantId, userId: admin.userId });
  await queueEmail(
    { db: tx, now },
    {
      tenantId,
      userId: admin.userId,
      template: 'user_invited',
      linkPath: `/accept-invite?token=${issued.token}`,
    },
  );
  await recordOperatorEvent(
    { db: tx, now },
    {
      operatorId: actor.operatorId,
      tenantId,
      action: 'tenant.admin_invite_resent',
      targetType: 'user',
      targetId: admin.userId,
    },
  );
}
