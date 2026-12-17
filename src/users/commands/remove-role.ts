import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { type Role, rolesWith } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import {
  leaveSection,
  leaveSectionAsHandler,
  stepDownAsSectionManager,
} from '../../legal-team/commands/change-membership.ts';
import { findManagedSectionId } from '../../legal-team/section-membership.ts';
import { handOverOpenWork } from '../../requests/commands/hand-over-open-work.ts';
import { notifyNewApprovers, snapshotApprovers } from '../../requests/commands/notify-approver.ts';
import { canGrantRole } from '../core/policies.ts';
import {
  deleteRoleGrant,
  holdsAnyRole,
  isOnlyActiveTenantAdmin,
  lockTenantAdminGrants,
  lockUserForRoleChange,
} from '../queries.ts';

/**
 * Takes one role from a user (FR-R12). Refuses 403 from the role alone, before any read, with the
 * permission granting the same role needs. Then in one transaction: the user row is locked
 * `FOR NO KEY UPDATE` (another tenant's user is 404; a deactivated user is allowed) and a role
 * not held is a no-op with no event. Removing `tenant_admin` then locks every admin grant of the
 * tenant, so that two removals at once cannot leave none (409 `is_last_tenant_admin`). Only active admins
 * count, as for `deactivateUser`: a deactivated admin keeps the role but cannot act.
 *
 * The lock order, shared with reassign (user row first) and accept so they never wait in a circle: the user row,
 * then the grant is deleted, and only then, when the user no longer holds `request.work`, the
 * handover locks their open requests (Q3) and their section membership goes (a section they
 * managed is left without a manager). A member must stay eligible for their position (tech lead,
 * 2026-12-14): a manager who loses `section_manager` but keeps `handler` stays as a handler member
 * with `is_manager` cleared; a handler member who loses `handler` leaves even if `section_manager`
 * keeps them working (their requests stay with them); a manager who loses `handler` stays.
 * A manager removed tells the GC once for each request waiting in Approval for them (Q5 (b)), and
 * a handover tells the GC once for each of the user's own requests that waited for their
 * section's manager (the handover's own rows, locked in its order).
 * `role.removed` closes the transaction and is the only event: the membership change writes none.
 */
export async function removeRole(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  userId: string,
  role: Role,
): Promise<void> {
  if (!canGrantRole(actor.permissions, role)) throw new Refusal('forbidden', 'forbidden');

  await db.transaction().execute(async (tx) => {
    // The user row first, like every other role change. Two admins removing each other no longer
    // meet in a circle: the audit event's share of the actor's row does not conflict with the
    // `FOR NO KEY UPDATE` the other removal holds, and the second removal queues on the admin
    // grants and then counts the one the first left.
    const user = await lockUserForRoleChange(tx, actor.tenantId, userId);
    if (!user) throw new Refusal('not_found', 'not_found');
    const admins = role === 'tenant_admin' ? await lockTenantAdminGrants(tx, actor.tenantId) : [];
    if (await isOnlyActiveTenantAdmin(tx, actor.tenantId, userId, admins)) {
      throw new Refusal('conflict', 'is_last_tenant_admin');
    }

    if (!(await deleteRoleGrant(tx, actor.tenantId, userId, role))) return;

    // Read after the locks, so a removal that waited is stamped after what it waited for.
    const at = now();
    // A manager removed leaves the requests waiting for them with the GC (Q5 (b)); read who
    // approves them before the handover and the membership change, compare after. Only the
    // manager role moves an approver, and only the section the user manages has one to move. The
    // snapshot never waits for a request: this transaction holds the user row, and an accept holds
    // a request and waits for a user row, so waiting for a request here is a circle.
    const managedSectionId =
      role === 'section_manager' ? await findManagedSectionId(tx, actor.tenantId, userId) : null;
    const approversBefore = managedSectionId
      ? await snapshotApprovers(tx, {
          tenantId: actor.tenantId,
          at,
          sectionId: managedSectionId,
        })
      : null;
    if (!(await holdsAnyRole(tx, actor.tenantId, userId, rolesWith('request.work'), at))) {
      await handOverOpenWork(
        { db: tx, now },
        { tenantId: actor.tenantId, actorId: actor.userId, userId },
      );
      await leaveSection(tx, actor.tenantId, userId);
    } else if (role === 'section_manager') {
      // Still a worker: a handler stays in the section, which is left without a manager; with
      // another work role only, they are no longer eligible for a position there and leave.
      if (await holdsAnyRole(tx, actor.tenantId, userId, ['handler'], at)) {
        await stepDownAsSectionManager(tx, actor.tenantId, userId);
      } else {
        await leaveSection(tx, actor.tenantId, userId);
      }
    } else if (role === 'handler') {
      // A handler member who loses `handler` leaves even if section_manager keeps them working;
      // a manager stays, since `section_manager` is what they hold the position by.
      await leaveSectionAsHandler(tx, actor.tenantId, userId);
    }

    if (approversBefore) {
      await notifyNewApprovers(tx, {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        at,
        before: approversBefore,
      });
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
