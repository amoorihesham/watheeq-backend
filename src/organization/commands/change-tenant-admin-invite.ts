import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import { reissueInvitation } from '../../auth/commands/reissue-invitation.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { cancelPendingInviteEmails } from '../../notifications/commands/cancel-pending-invite-emails.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { lockOperatorCaller } from '../../operators/commands/lock-operator-caller.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import { isOperatorEmail } from '../../operators/operator-input.ts';
import { findTenantIdByDomain } from '../queries.ts';
import { requireTenantCanAcceptInvite } from '../tenant-access.ts';
import { lockTenantAdminInvite } from './lock-tenant-admin-invite.ts';
import { sendNewInviteLink } from './resend-tenant-admin-invite.ts';

/**
 * Moves the unaccepted first Tenant-Admin invite to another address (FR-O2.3): the person keeps
 * their ID, the old link dies, and the new address gets a working one. Writes `user.invite_changed`
 * (the person's ID only, no address, ADR 0005) to the tenant's record as Watheeq and
 * `tenant.admin_invite_changed` to the operator record, and queues the `user_invited` email, in
 * one transaction.
 * A change to the person's current address is a resend (`user.invited` and
 * `tenant.admin_invite_resent`), so the tenant's record never claims a change that did not happen.
 * Refuses in the order 403, 404 (no tenant), 409 `tenant_suspended`, `tenant_ended`, or
 * `invalid_transition` (a tenant that cannot accept a link), 404 (no invited account), 409
 * `invite_accepted`, 422, 409 `email_taken`; a refusal writes nothing.
 * The address follows `inviteUser`'s domain rules: on the tenant's own domain it is
 * inside, on no registered domain it is outside (`outsideDomains`), and on another tenant's domain
 * it is 422 `domain_not_registered` on `adminEmail` (as `createTenant`), before the 409, so the 409
 * does not say that such an address has an account.
 * Locks the caller's operator row, then the tenant row `FOR SHARE`, then the Tenant-Admin's user
 * row, then moves the address (the unique index decides two moves to one address) and replaces the
 * link; two changes at once queue on the user row, and the later one moves the account again.
 */
export async function changeTenantAdminInvite(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  tenantId: string,
  input: { adminEmail: string },
): Promise<void> {
  requireOperatorPermission(actor, 'manage_tenants');
  const email = input.adminEmail.toLowerCase();

  await db.transaction().execute(async (tx) => {
    await lockOperatorCaller(tx, actor, 'manage_tenants');
    await requireTenantCanAcceptInvite(tx, tenantId, now());
    const admin = await lockTenantAdminInvite(tx, tenantId, { movesAddress: true });

    if (!isOperatorEmail(email)) throw invalidEmail('invalid_format');
    if (email === admin.email) return sendNewInviteLink(tx, now, actor, tenantId, admin);
    const owner = await findTenantIdByDomain(tx, email.slice(email.lastIndexOf('@') + 1));
    if (owner !== null && owner !== tenantId) throw invalidEmail('domain_not_registered');

    const issued = await reissueInvitation(
      { db: tx, now },
      { tenantId, userId: admin.userId, moveTo: { email, outsideDomains: owner === null } },
    );
    if (issued === 'email_taken') throw new Refusal('conflict', 'email_taken');

    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId,
        actorId: null,
        actorKind: 'watheeq',
        action: 'user.invite_changed',
        targetType: 'user',
        targetId: admin.userId,
        data: { userId: admin.userId },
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
        action: 'tenant.admin_invite_changed',
        targetType: 'user',
        targetId: admin.userId,
      },
    );
  });
}

function invalidEmail(code: 'invalid_format' | 'domain_not_registered') {
  return new Refusal('invalid', 'validation_failed', {
    errors: [{ field: 'adminEmail', code }],
  });
}
