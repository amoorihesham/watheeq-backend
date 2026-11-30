import type { Actor } from '../core/actor.ts';
import type { Deps } from '../deps.ts';
import { findRequestReference } from './queries.ts';

/**
 * The 201 body of `POST /requests`: the new request's ID and reference, and nothing more.
 *
 * It skips the visibility builder on purpose. The ID comes from the command that has just
 * created the request in this tenant, and the body holds only what the caller's own act made,
 * so it grants no read. A handler who logs a request they will not be assigned gets this and
 * a 404 from `GET /requests/{id}`, which is the point of the shape (contract v0.13.0).
 */
export async function getRequestCreated({ db }: Pick<Deps, 'db'>, actor: Actor, id: string) {
  return { id, reference: await findRequestReference(db, actor.tenantId, id) };
}
