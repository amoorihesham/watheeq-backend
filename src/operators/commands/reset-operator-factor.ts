import { newToken } from '../../auth/verification-token.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { queueOperatorEmail } from '../../notifications/commands/queue-operator-email.ts';
import { requireActorStillOwner } from '../core/actor-recheck.ts';
import { OPERATOR_LINK_LIFETIME_MS } from '../core/link-lifetime.ts';
import {
  clearOperatorFactor,
  deleteOperatorLinksOf,
  deleteOperatorSessionsOf,
  findOperatorView,
  insertOperatorLink,
  lockOperatorRows,
} from '../queries.ts';
import { recordOperatorEvent } from './record-operator-event.ts';

/**
 * Clears another active operator's authenticator secret and used step, replaces any live link with a
 * 24-hour relink link, ends their sessions, queues the `operator_relink` email, and records
 * `operator.factor_reset`, in one transaction. The caller and the operator rows are locked first
 * (one statement, ID order), then the link, then the sessions (codebase.md section 7); a caller no
 * longer an active Owner is refused. Any operator who is not `active`, and the
 * caller's own account (its reset would end the only session able to undo it), is 409
 * `invalid_transition`. The link's token goes to the outbox and
 * nowhere else.
 */
export async function resetOperatorFactor(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  operatorId: string,
) {
  requireOperatorPermission(actor, 'manage_operators');
  return db.transaction().execute(async (tx) => {
    const locked = await lockOperatorRows(tx, [actor.operatorId, operatorId]);
    requireActorStillOwner(locked.get(actor.operatorId) ?? null);
    if (operatorId === actor.operatorId) throw new Refusal('conflict', 'invalid_transition');
    const status = locked.get(operatorId)?.status;
    if (status === undefined) throw new Refusal('not_found', 'not_found');
    if (status !== 'active') throw new Refusal('conflict', 'invalid_transition');
    const at = now();
    await clearOperatorFactor(tx, operatorId);
    await deleteOperatorLinksOf(tx, operatorId);
    const { token, hash } = newToken();
    await insertOperatorLink(tx, {
      operatorId,
      purpose: 'relink',
      tokenHash: hash,
      expiresAt: new Date(at.getTime() + OPERATOR_LINK_LIFETIME_MS.relink),
      at,
    });
    await deleteOperatorSessionsOf(tx, operatorId);
    await queueOperatorEmail(
      { db: tx, now },
      {
        operatorId,
        template: 'operator_relink',
        linkPath: `/relink?token=${encodeURIComponent(token)}`,
      },
    );
    await recordOperatorEvent(
      { db: tx, now },
      {
        operatorId: actor.operatorId,
        action: 'operator.factor_reset',
        targetType: 'operator',
        targetId: operatorId,
      },
    );
    const operator = await findOperatorView(tx, operatorId);
    if (!operator) throw new Error('A locked operator has no row'); // defect
    return operator;
  });
}
