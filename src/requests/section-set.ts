import type { Actor } from '../core/actor.ts';
import { findManagedSectionId, managedSectionIds } from '../legal-team/section-membership.ts';
import type { Db } from '../platform/db/db.ts';
import { visibleRequests } from './visibility.ts';

/**
 * The section whose set the actor's oversight covers, or null when their scope is not a section
 * (phase 8, scope default): a caller with `oversight.tenant` has the tenant scope, and a caller
 * with `oversight.section` who manages no section has none, so they read as a plain handler.
 * `GET /oversight` uses the same answer for `scope: section`.
 */
export function findSectionScope(db: Db, actor: Actor): Promise<string | null> {
  if (actor.permissions.includes('oversight.tenant')) return Promise.resolve(null);
  if (!actor.permissions.includes('oversight.section')) return Promise.resolve(null);
  return findManagedSectionId(db, actor.tenantId, actor.userId);
}

/**
 * The section set: the requests stored with the section the actor manages now, and nothing
 * else. It reads the stamp and the current manager row, never the handler's membership, so a
 * handler who moved away keeps their old requests in the old section's set and one who joined
 * later brings none. An investigation is never stamped (database check), so none is in it, and
 * a request waiting for triage is never stamped either.
 *
 * The base query of every section figure queue and every section figure (`scopedRequests`), so a
 * figure and the list behind it count the same rows. The caller adds its own select and filters.
 */
export function sectionSetRequests(db: Db, actor: Actor) {
  return db
    .selectFrom('requests')
    .where('requests.tenant_id', '=', actor.tenantId)
    .where('requests.section_id', 'in', managedSectionIds(db, actor.tenantId, actor.userId));
}

/**
 * The base query of a read that serves both scopes: the section set when the caller's scope is a
 * section (`inSection`, from `findSectionScope`), the visibility builder otherwise. Every
 * oversight figure starts here, so it counts the rows its queue lists.
 */
export function scopedRequests(db: Db, actor: Actor, inSection: boolean) {
  return inSection ? sectionSetRequests(db, actor) : visibleRequests(db, actor);
}
