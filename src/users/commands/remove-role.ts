import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { type Role, rolesWith } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { handOverOpenWork } from '../../requests/commands/hand-over-open-work.ts';
import { canGrantRole } from '../core/policies.ts';
import {
  deleteRoleGrant,
  holdsAnyRole,
  lockTenantAdminGrants,
  lockUserForRoleChange,
} from '../queries.ts';

/**
 * Takes one role from a user (FR-R12). Refuses 403 from the role alone, before any read, with the
 * permission granting the same role needs. Then in one transaction: the user row is locked
 * `FOR UPDATE` (another tenant's user is 404; a deactivated user is allowed) and a role not held
 * is a no-op with no event. Removing `tenant_admin` first locks every admin grant of the tenant,
 * before the user row, so that two removals at once cannot leave none (409
 * `is_last_tenant_admin`).
 *
 * The lock order, shared with reassign and accept so they never wait in a circle: the user row,
 * then the grant is deleted, and only then, when the user no longer holds `request.work`, the
 * handover locks their open requests (Q3). `role.removed` closes the transaction.
 */
export async function removeRole(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  userId: string,
  role: Role,
): Promise<void> {
  if (!canGrantRole(actor.permissions, role)) throw new Refusal('forbidden', 'forbidden');

  await db.transaction().execute(async (tx) => {
    // The admin grants come before the user row, not after. Two admins removing each other each
    // hold their own user row and then need the other's grant lock, and the audit event's actor
    // foreign key asks for a share of the actor's user row, which the other holds `FOR UPDATE`:
    // user row first is a circle. With the grants first the second removal waits before it
    // holds any user row.
    const admins = role === 'tenant_admin' ? await lockTenantAdminGrants(tx, actor.tenantId) : [];
    const user = await lockUserForRoleChange(tx, actor.tenantId, userId);
    if (!user) throw new Refusal('not_found', 'not_found');
    if (admins.length === 1 && admins[0] === userId) {
      throw new Refusal('conflict', 'is_last_tenant_admin');
    }

    if (!(await deleteRoleGrant(tx, actor.tenantId, userId, role))) return;

    // Read after the locks, so a removal that waited is stamped after what it waited for.
    const at = now();
    if (!(await holdsAnyRole(tx, actor.tenantId, userId, rolesWith('request.work'), at))) {
      await handOverOpenWork(
        { db: tx, now },
        { tenantId: actor.tenantId, actorId: actor.userId, userId },
      );
    }

    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'role.removed',
        targetType: 'user',
        targetId: userId,
        data: { userId, role },
      },
    );
  });
}
