import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { canEndOutgoingGc } from '../core/policies.ts';
import { deleteLiveOutgoingGcGrant } from '../queries.ts';

/**
 * Ends the outgoing GC's read-only access early (FR-8.10). Refuses in the contract's order: 403
 * without `roles.manage_admin` (before any read), then in one transaction 403 for a caller whose
 * own `outgoing_gc` grant is live (she may not end her own month, Q11), then 409
 * `invalid_transition` when no outgoing GC's month is still running.
 *
 * The live grant is deleted, so the person's next read is 404, and `gc.outgoing_ended` closes
 * the transaction. A month that runs out by itself writes nothing.
 *
 * Lock order (codebase.md section 7): the one `outgoing_gc` grant row, taken by the delete itself,
 * and nothing else, so no circle with a handover (user rows, then the grant rows) is possible. A
 * handover committing meanwhile is waited for and then seen: the grant it deleted is gone (409),
 * and one it inserted after this call began is not seen, so the call answers 409 too.
 */
export async function endOutgoingGc(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
): Promise<void> {
  if (!canEndOutgoingGc(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  await db.transaction().execute(async (tx) => {
    const userId = await deleteLiveOutgoingGcGrant(tx, actor.tenantId, now());
    // The outgoing GC may not end her own month (Q11); the throw rolls the delete back.
    if (userId === actor.userId) throw new Refusal('forbidden', 'forbidden');
    if (userId === null) throw new Refusal('conflict', 'invalid_transition');
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'gc.outgoing_ended',
        targetType: 'user',
        targetId: userId,
        data: { userId },
      },
    );
  });
}
