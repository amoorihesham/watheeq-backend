import type { Transaction } from 'kysely';
import type { OperatorActor } from '../../core/operator-actor.ts';
import type { OperatorPermission } from '../../core/operator-permissions.ts';
import type { DB } from '../../platform/db/schema.ts';
import { requireActorStillPermitted } from '../core/actor-recheck.ts';
import { lockOperatorRows } from '../queries.ts';

/**
 * Locks the calling operator's row and judges it again, for an operator command that lives in
 * another feature and so cannot reach `operators/queries.ts`. The session hook read the caller
 * before the command waited, so the row it locks here is the one that counts.
 */
export async function lockOperatorCaller(
  tx: Transaction<DB>,
  actor: OperatorActor,
  permission: OperatorPermission,
): Promise<void> {
  const rows = await lockOperatorRows(tx, [actor.operatorId]);
  requireActorStillPermitted(rows.get(actor.operatorId) ?? null, permission);
}
