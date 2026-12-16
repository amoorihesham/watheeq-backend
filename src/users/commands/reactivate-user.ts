import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { canChangeUserStatus } from '../core/policies.ts';
import { lockUserForStatusChange, markUserActive } from '../queries.ts';

/**
 * Gives a deactivated user their access back (FR-8.6). Refuses in the contract's order: 403
 * without `users.status` (before any read), then in one transaction 404 for a user not of this
 * tenant (its row is locked `FOR NO KEY UPDATE`, as `deactivateUser` does), then 409
 * `invalid_transition` for an erased user, whom only a new account can replace. A user who is not
 * deactivated is a no-op: 200, no change, no event.
 *
 * The status goes back to `active` and `deactivated_at` to null. The roles were kept, so access
 * is the same; the section and the work were not, and are not given back (the GC does that).
 * `user.reactivated` closes the transaction, so the record shows who restored the access.
 *
 * Lock order: only the user row, taken first, so an erasure that holds it is waited for and then
 * seen as erased (an unlocked read would reactivate a cleared row).
 */
export async function reactivateUser(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  userId: string,
): Promise<void> {
  if (!canChangeUserStatus(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  await db.transaction().execute(async (tx) => {
    const user = await lockUserForStatusChange(tx, actor.tenantId, userId);
    if (!user) throw new Refusal('not_found', 'not_found');
    if (user.erased_at !== null) throw new Refusal('conflict', 'invalid_transition');
    if (user.status !== 'deactivated') return;

    await markUserActive(tx, actor.tenantId, userId);
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'user.reactivated',
        targetType: 'user',
        targetId: userId,
        data: { userId },
      },
    );
  });
}
