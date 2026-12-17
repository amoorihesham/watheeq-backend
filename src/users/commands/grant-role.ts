import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import type { Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { alertsGc, canGrantRole, isWorkingRole } from '../core/policies.ts';
import { hasLiveOutgoingGcGrant, insertRoleGrant, lockUserForRoleChange } from '../queries.ts';
import { findTenantGcId } from '../tenant-gc.ts';

/**
 * Gives a user one more role (FR-R3, FR-R5 to FR-R7). Refuses 403 from the role alone, before any
 * read, then in one transaction: the user row is locked `FOR NO KEY UPDATE`, another tenant's
 * user is 404, and a deactivated or erased user is 409 `invalid_transition`. `invited`, `prepared`, and
 * `pending_verification` users may be granted roles. A `handler` or `section_manager` grant to a
 * user with a live `outgoing_gc` grant is 403 whoever gives it, her included (Q14, FR-8.9); the
 * read comes after the user lock, which the handover also takes first, so it sees a committed handover. A role already held is a no-op: no event,
 * no alert. A new grant records `role.granted` and, when someone other than the GC gives
 * `handler` or `section_manager`, tells the GC (FR-R7). `users` writes this later change itself
 * (Q7); `auth` only makes the account.
 */
export async function grantRole(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  userId: string,
  role: Role,
): Promise<void> {
  if (!canGrantRole(actor.permissions, role)) throw new Refusal('forbidden', 'forbidden');

  await db.transaction().execute(async (tx) => {
    const at = now();
    const user = await lockUserForRoleChange(tx, actor.tenantId, userId);
    if (!user) throw new Refusal('not_found', 'not_found');
    if (user.status === 'deactivated' || user.erased_at !== null) {
      throw new Refusal('conflict', 'invalid_transition');
    }

    if (isWorkingRole(role) && (await hasLiveOutgoingGcGrant(tx, actor.tenantId, userId, at))) {
      throw new Refusal('forbidden', 'forbidden');
    }

    const granted = await insertRoleGrant(tx, {
      tenantId: actor.tenantId,
      userId,
      role,
      grantedBy: actor.userId,
      at,
    });
    if (!granted) return;

    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'role.granted',
        targetType: 'user',
        targetId: userId,
        data: { userId, role },
      },
    );
    if (alertsGc([role]) && !actor.roles.includes('gc')) {
      const gcId = await findTenantGcId(tx, actor.tenantId, at);
      if (gcId) {
        await notifyUser(
          { db: tx, now },
          {
            tenantId: actor.tenantId,
            userId: gcId,
            kind: 'role_granted_by_other',
            requestId: null,
          },
        );
        await queueEmail(
          { db: tx, now },
          {
            tenantId: actor.tenantId,
            userId: gcId,
            template: 'role_granted_by_other',
            linkPath: '/team',
          },
        );
      }
    }
  });
}
