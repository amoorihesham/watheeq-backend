import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { requireActorStillOwner } from '../core/actor-recheck.ts';
import {
  deleteOperatorLinksOf,
  deleteOperatorSessionsOf,
  findOperatorView,
  lockOwnerCommandRows,
  markOperatorDeactivated,
} from '../queries.ts';
import { recordOperatorEvent } from './record-operator-event.ts';

/**
 * Deactivates an operator, deletes their live link and their sessions, and records
 * `operator.deactivated`, in one transaction. The target and every Owner row are locked first (see
 * `lockOwnerCommandRows`, which also locks the caller, who is refused if no longer an active Owner),
 * so of two Owners deactivating each other at once the second finds the
 * first gone and is refused as the last. Then the link and the sessions, the operator lock order
 * (codebase.md section 7). An operator already deactivated changes and writes nothing.
 */
export async function deactivateOperator(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  operatorId: string,
) {
  requireOperatorPermission(actor, 'manage_operators');
  return db.transaction().execute(async (tx) => {
    const {
      actor: actorRow,
      target,
      activeOwnersOtherThanTarget,
    } = await lockOwnerCommandRows(tx, {
      actorId: actor.operatorId,
      targetId: operatorId,
    });
    requireActorStillOwner(actorRow);
    if (!target) throw new Refusal('not_found', 'not_found');
    if (target.status !== 'deactivated') {
      if (
        target.role === 'owner' &&
        target.status === 'active' &&
        activeOwnersOtherThanTarget === 0
      ) {
        throw new Refusal('conflict', 'is_last_owner');
      }
      await markOperatorDeactivated(tx, operatorId, now());
      await deleteOperatorLinksOf(tx, operatorId);
      await deleteOperatorSessionsOf(tx, operatorId);
      await recordOperatorEvent(
        { db: tx, now },
        {
          operatorId: actor.operatorId,
          action: 'operator.deactivated',
          targetType: 'operator',
          targetId: operatorId,
        },
      );
    }
    const operator = await findOperatorView(tx, operatorId);
    if (!operator) throw new Error('A locked operator has no row'); // defect
    return operator;
  });
}
