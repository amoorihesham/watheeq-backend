import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { findSectionIdsOf } from '../legal-team/section-membership.ts';
import { canListUsers } from './core/policies.ts';
import { findLiveGrants, findUserById } from './queries.ts';
import { toUser } from './user-view.ts';

/**
 * One user of the tenant, for `GET /users/{id}`. A caller who may not list users, an unknown ID,
 * and another tenant's ID all get the same 404, so the answer never says whether the ID exists
 * (the contract lists no 403 here).
 */
export async function getUser({ db, now }: Pick<Deps, 'db' | 'now'>, actor: Actor, id: string) {
  if (!canListUsers(actor.permissions)) throw new Refusal('not_found', 'not_found');
  return readUser({ db, now }, actor.tenantId, id);
}

/**
 * The `User` of one of the tenant's users, with no policy: the commands that just changed or made
 * the user answer with it, for a caller already allowed to do so. A 404 for any other ID.
 */
export async function readUser(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  tenantId: string,
  id: string,
) {
  const row = await findUserById(db, tenantId, id);
  if (!row) throw new Refusal('not_found', 'not_found');
  const grants = await findLiveGrants(db, tenantId, [row.id], now());
  const sectionIds = await findSectionIdsOf(db, tenantId, [row.id]);
  return toUser(row, grants, sectionIds);
}
