import type { OperatorActor, OperatorRole } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { requireActorStillOwner } from '../core/actor-recheck.ts';
import { findOperatorView, lockOwnerCommandRows, setOperatorRole } from '../queries.ts';
import { recordOperatorEvent } from './record-operator-event.ts';

/**
 * Gives an operator another role and records `operator.role_changed`. The target and every Owner
 * row are locked first (see `lockOwnerCommandRows`), so the caller is judged again, and the
 * last-Owner rule is judged, on rows no other Owner command can change meanwhile. The same role again changes and writes nothing; the
 * new role applies from the operator's next call, since the session hook reads it each time.
 */
export async function changeOperatorRole(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  operatorId: string,
  role: OperatorRole,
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
    if (target.status === 'deactivated') throw new Refusal('conflict', 'invalid_transition');
    if (target.role !== role) {
      if (
        target.role === 'owner' &&
        target.status === 'active' &&
        activeOwnersOtherThanTarget === 0
      ) {
        throw new Refusal('conflict', 'is_last_owner');
      }
      await setOperatorRole(tx, operatorId, role);
      await recordOperatorEvent(
        { db: tx, now },
        {
          operatorId: actor.operatorId,
          action: 'operator.role_changed',
          targetType: 'operator',
          targetId: operatorId,
          data: { fromRole: target.role, toRole: role },
        },
      );
    }
    const operator = await findOperatorView(tx, operatorId);
    if (!operator) throw new Error('A locked operator has no row'); // defect
    return operator;
  });
}
