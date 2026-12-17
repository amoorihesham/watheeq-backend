import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import { deleteOpenLinks } from '../../auth/commands/delete-open-links.ts';
import { endSessions } from '../../auth/commands/end-sessions.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { leaveSection } from '../../legal-team/commands/change-membership.ts';
import { findManagedSectionId } from '../../legal-team/section-membership.ts';
import { handOverOpenWork } from '../../requests/commands/hand-over-open-work.ts';
import { notifyNewApprovers, snapshotApprovers } from '../../requests/commands/notify-approver.ts';
import { canChangeUserStatus } from '../core/policies.ts';
import {
  holdsAnyRole,
  isOnlyActiveTenantAdmin,
  lockTenantAdminGrants,
  lockUserForStatusChange,
  markUserDeactivated,
} from '../queries.ts';
import { findTenantGcId } from '../tenant-gc.ts';
import { clearPersonalData } from './clear-personal-data.ts';

/**
 * Ends a user's access at once (FR-8.4). Refuses in the contract's order: 403 without
 * `users.status` (before any read, since the permission does not depend on the user), then in one
 * transaction 404 for a user not of this tenant (its row is locked `FOR NO KEY UPDATE`), then 409
 * `is_active_gc` and 409 `is_last_tenant_admin`. A user already deactivated is a no-op: 200, no
 * change, no event.
 *
 * A user who never finished sign-up (`prepared`, `invited`, `pending_verification`) has no
 * password and no work, so `clearPersonalData` clears them as erasure does (Q7) and the only way
 * back is a new account. Everyone else gets status `deactivated`, `deactivated_at`, and every
 * session deleted, keeping roles so a reactivation gives back the same access.
 * `user.deactivated` closes the transaction.
 *
 * A finished user also loses their open work to the GC (`handOverOpenWork`), their section
 * place (a managed section becomes managerless, with the approval notices `removeRole` sends),
 * and any invitation or reset link.
 *
 * Lock order: the user row first, as every command that starts from a user does, and so the
 * calls that turn a link into a change on the account (accept, verify, sign-up, reset, resend)
 * take it before their link; then, for a Tenant-Admin, every admin grant, the guard `removeRole`
 * uses; the requests only last, through the handover (a command holding a request, such as an
 * accept, waits for this row, so claiming requests first would meet it in a circle). The GC needs no second lock:
 * `appointGc` and `grantRole` hold the same user row.
 */
export async function deactivateUser(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  userId: string,
): Promise<void> {
  if (!canChangeUserStatus(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  await db.transaction().execute(async (tx) => {
    const user = await lockUserForStatusChange(tx, actor.tenantId, userId);
    if (!user) throw new Refusal('not_found', 'not_found');
    if (user.status === 'deactivated') return;

    // Read after the lock, so a deactivation that waited is stamped after what it waited for.
    const at = now();
    if (user.email === null) throw new Error(`User ${userId} has no email but is not erased`);

    if (
      user.status === 'prepared' ||
      user.status === 'invited' ||
      user.status === 'pending_verification'
    ) {
      await clearPersonalData(
        { db: tx },
        { tenantId: actor.tenantId, userId, email: user.email, at },
      );
    } else {
      if ((await findTenantGcId(tx, actor.tenantId, at)) === userId) {
        throw new Refusal('conflict', 'is_active_gc');
      }
      if (await holdsAnyRole(tx, actor.tenantId, userId, ['tenant_admin'], at)) {
        const admins = await lockTenantAdminGrants(tx, actor.tenantId);
        if (await isOnlyActiveTenantAdmin(tx, actor.tenantId, userId, admins)) {
          throw new Refusal('conflict', 'is_last_tenant_admin');
        }
      }
      // A manager's section loses its manager, so requests waiting in Approval for them move to
      // the GC and the GC is told once each (Q5 (b)): read who approves before, compare after.
      // The snapshot claims requests with SKIP LOCKED and never waits for one (this transaction
      // holds the user row; see codebase.md section 7).
      const managedSectionId = await findManagedSectionId(tx, actor.tenantId, userId);
      const approversBefore = managedSectionId
        ? await snapshotApprovers(tx, { tenantId: actor.tenantId, at, sectionId: managedSectionId })
        : null;
      // Status first: a reassign that waits for this row then sees a user who cannot work.
      await markUserDeactivated(tx, actor.tenantId, userId, at);
      await endSessions({ db: tx }, { tenantId: actor.tenantId, userId });
      await deleteOpenLinks({ db: tx }, { tenantId: actor.tenantId, userId });
      // Only now the requests, the one allowed wait on a user's own requests, in ID order.
      await handOverOpenWork(
        { db: tx, now },
        { tenantId: actor.tenantId, actorId: actor.userId, userId },
      );
      await leaveSection(tx, actor.tenantId, userId);
      if (approversBefore) {
        await notifyNewApprovers(tx, {
          tenantId: actor.tenantId,
          actorId: actor.userId,
          at,
          before: approversBefore,
        });
      }
    }

    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'user.deactivated',
        targetType: 'user',
        targetId: userId,
        data: { userId },
      },
    );
  });
}
