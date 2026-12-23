import type { OperatorActor } from '../../core/operator-actor.ts';
import type { Deps } from '../../deps.ts';
import { changeTenantSuspension } from './change-tenant-suspension.ts';

/** Resumes a suspended tenant (FR-O5.3); the rules and the locks are in `changeTenantSuspension`. */
export function resumeTenant(
  deps: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  tenantId: string,
): Promise<void> {
  return changeTenantSuspension(deps, actor, tenantId, 'resume');
}
