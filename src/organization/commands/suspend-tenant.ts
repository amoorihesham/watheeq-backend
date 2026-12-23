import type { OperatorActor } from '../../core/operator-actor.ts';
import type { Deps } from '../../deps.ts';
import { changeTenantSuspension } from './change-tenant-suspension.ts';

/** Suspends a tenant (FR-O5.1); the rules and the locks are in `changeTenantSuspension`. */
export function suspendTenant(
  deps: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  tenantId: string,
): Promise<void> {
  return changeTenantSuspension(deps, actor, tenantId, 'suspend');
}
