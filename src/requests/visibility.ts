import type { Actor } from '../core/actor.ts';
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
 * Logging a request for someone grants nothing (FR-R10).
 *
 * Investigations need no clause of their own because these grants are exactly FR-R11's list.
 * The section manager grant (FR-R10a) must exclude investigations when sections arrive.
 */
export function visibleRequests(db: Db, actor: Actor) {
  const requestsQuery = db.selectFrom('requests').where('requests.tenant_id', '=', actor.tenantId);

  if (actor.permissions.includes('request.read_all')) return requestsQuery;

  const query = requestsQuery.where((eb) => {
    const grants = [eb('requests.requester_id', '=', actor.userId)];
    if (actor.permissions.includes('request.work'))
      grants.push(eb('requests.handler_id', '=', actor.userId));

    return eb.or(grants);
  });

  return query;
}
