import type { Actor } from '../core/actor.ts';
import { managedSectionIds } from '../legal-team/section-membership.ts';
import type { Db } from '../platform/db/db.ts';

/**
 * The base query of requests the actor may see (ADR 0003): the tenant filter first, then
 * need-to-know (FR-R9 to FR-R11). Every read of requests starts here and adds its own
 * select, filters, and order.
 *
 * A request is visible when any grant matches, and the grants sit inside one pair of
 * parentheses so none of them can reach past the tenant filter:
 * - `request.read_all` (GC, outgoing GC): the whole tenant.
 * - its requester.
 * - its assigned handler, only while they hold `request.work`, so removing the role ends
 *   their access even to requests still assigned to them.
 * - for `oversight.section`, a request whose stored section is one the actor manages now
 *   (FR-R10a). The stamp decides, never the handler's membership, so a handler who moved keeps
 *   their requests with the old section's manager.
 * Logging a request for someone grants nothing (FR-R10).
 *
 * Investigations need no clause of their own: they are never stamped (a database check), so the
 * section grant cannot match one, and the other grants are exactly FR-R11's list.
 */
export function visibleRequests(db: Db, actor: Actor) {
  const requestsQuery = db.selectFrom('requests').where('requests.tenant_id', '=', actor.tenantId);

  if (actor.permissions.includes('request.read_all')) return requestsQuery;

  const query = requestsQuery.where((eb) => {
    const grants = [eb('requests.requester_id', '=', actor.userId)];
    if (actor.permissions.includes('request.work'))
      grants.push(eb('requests.handler_id', '=', actor.userId));
    if (actor.permissions.includes('oversight.section'))
      grants.push(
        eb('requests.section_id', 'in', managedSectionIds(db, actor.tenantId, actor.userId)),
      );

    return eb.or(grants);
  });

  return query;
}

/**
 * Loads one request the actor may see and locks its row until the caller's transaction ends
 * (codebase.md section 7). Every command that changes a request starts here, inside its
 * transaction, so two people acting on the same request at once run one after the other:
 * the second waits on the lock, then reads the row as the first left it, and its own checks
 * (state, policy) judge that, instead of a copy read before the first committed (lost update).
 *
 * After the wait, Postgres checks the visibility filter again against the committed row, so a
 * handler unassigned by the first transaction finds nothing. `undefined` means "not found or
 * not yours", which the command reports as 404 either way.
 *
 * On the pool the lock would end with the statement and protect nothing, so that is a defect.
 */
export function findVisibleRequestForUpdate(db: Db, actor: Actor, requestId: string) {
  if (!db.isTransaction) throw new Error('findVisibleRequestForUpdate needs a transaction');
  return visibleRequests(db, actor)
    .where('requests.id', '=', requestId)
    .selectAll('requests')
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/**
 * Like `findVisibleRequestForUpdate`, for the one command that removes the row: `FOR UPDATE`,
 * because deleting a row changes its key (test/lock-strength.test.ts lists this reason).
 */
export function findVisibleRequestForDelete(db: Db, actor: Actor, requestId: string) {
  if (!db.isTransaction) throw new Error('findVisibleRequestForDelete needs a transaction');
  return visibleRequests(db, actor)
    .where('requests.id', '=', requestId)
    .selectAll('requests')
    .forUpdate()
    .executeTakeFirst();
}
