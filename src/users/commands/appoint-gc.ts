import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { leaveSection } from '../../legal-team/commands/change-membership.ts';
import { clearStampsOfOpenWork } from '../../requests/commands/clear-section-stamps.ts';
import { canAppointGc } from '../core/policies.ts';
import { insertGcGrant, lockUserForRoleChange } from '../queries.ts';
import { findTenantGcId } from '../tenant-gc.ts';

/**
 * Appoints the tenant's first GC (FR-1.10, Q1): this phase builds the appointment only for a
 * tenant with no GC, and a later phase replaces the 409 below with the handover. Refuses in the
 * contract's order: 403 without `roles.manage_admin` (before any read), then in one transaction
 * 404 for a user not of this tenant (its row is locked `FOR NO KEY UPDATE`), 409 `gc_already_appointed`,
 * 409 `user_not_active` (any status but `active`, and an erased user). The grant goes in under
 * the one-GC index, so two appointments at once give one GC and the later one is the same 409.
 * `gc.appointed` closes the transaction, and no `role.granted` is written. `users` writes this
 * later role change (Q7).
 *
 * The lock order is that of `grantRole`: the appointee's row, then the grant. The grant's actor
 * foreign key and the audit event ask for a share of the actor's user row, which an appointment
 * of the actor by someone else holds only `FOR NO KEY UPDATE`, so two admins appointing each
 * other do not wait in a circle.
 */
export async function appointGc(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  userId: string,
): Promise<void> {
  if (!canAppointGc(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  await db.transaction().execute(async (tx) => {
    const user = await lockUserForRoleChange(tx, actor.tenantId, userId);
    if (!user) throw new Refusal('not_found', 'not_found');

    // Read after the lock, so an appointment that waited is stamped after what it waited for.
    const at = now();
    if (await findTenantGcId(tx, actor.tenantId, at)) {
      throw new Refusal('conflict', 'gc_already_appointed');
    }
    if (user.status !== 'active' || user.erased_at !== null) {
      throw new Refusal('conflict', 'user_not_active');
    }

    const granted = await insertGcGrant(tx, {
      tenantId: actor.tenantId,
      userId,
      grantedBy: actor.userId,
      at,
    });
    if (!granted) throw new Refusal('conflict', 'gc_already_appointed');

    // The GC is never in a section, and their open requests, handled like any GC's, carry no
    // stamp (Q3). Requests first, then the membership: `deleteSection` clears the stamps of the
    // section and then deletes its members, so the other order meets it in a circle. A section
    // the appointee managed is left without a manager. No `section.updated`: `gc.appointed` is
    // the one event.
    await clearStampsOfOpenWork(tx, { tenantId: actor.tenantId, userId });
    await leaveSection(tx, actor.tenantId, userId);

    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'gc.appointed',
        targetType: 'user',
        targetId: userId,
        data: { userId },
      },
    );
  });
}
