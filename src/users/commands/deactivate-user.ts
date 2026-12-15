import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import { endSessions } from '../../auth/commands/end-sessions.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { canChangeUserStatus } from '../core/policies.ts';
import {
  findTenantGcId,
  holdsAnyRole,
  isOnlyActiveTenantAdmin,
  lockTenantAdminGrants,
  lockUserForStatusChange,
  markUserDeactivated,
} from '../queries.ts';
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
 * Not built here (T3): the work handover, the section step, and the invitations and reset links
 * of a finished user.
 *
 * Lock order: the user row first, as every command that starts from a user does, and so the
 * calls that turn a link into a change on the account (accept, verify, sign-up) take it before
 * their link; then, for a Tenant-Admin, every admin grant, the guard `removeRole` uses. The GC
 * needs no second lock: `appointGc` and `grantRole` hold the same user row.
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
      await markUserDeactivated(tx, actor.tenantId, userId, at);
      await endSessions({ db: tx }, { tenantId: actor.tenantId, userId });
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
