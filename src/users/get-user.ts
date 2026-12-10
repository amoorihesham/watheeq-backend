import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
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
  const row = await findUserById(db, actor.tenantId, id);
  if (!row) throw new Refusal('not_found', 'not_found');
  const grants = await findLiveGrants(db, actor.tenantId, [row.id], now());
  return toUser(row, grants);
}
