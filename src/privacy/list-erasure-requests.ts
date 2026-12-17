import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { canDecideErasure } from './core/policies.ts';
import { toErasureDecision } from './erasure-decision-view.ts';
import { findErasureDecisions } from './queries.ts';

/**
 * Every erasure decision of the tenant, newest first and unpaged (FR-8.15), for `privacy.erasure`
 * (the GC). A carried-out decision's subject reads as erased, with no name.
 */
export async function listErasureRequests({ db }: Pick<Deps, 'db'>, actor: Actor) {
  if (!canDecideErasure(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const rows = await findErasureDecisions(db, actor.tenantId);
  return { items: rows.map(toErasureDecision) };
}
