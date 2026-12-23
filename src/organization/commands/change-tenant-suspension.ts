import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { lockOperatorCaller } from '../../operators/commands/lock-operator-caller.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import { tenantResumed, tenantSuspended } from '../core/tenant-events.ts';
import { closeSuspension, findTenantRowForUpdate, openSuspension } from '../queries.ts';
import { findTenantAccess } from '../tenant-access.ts';

/**
 * Suspends a tenant for an operator (FR-O5.1), or resumes it (FR-O5.3), for `suspendTenant` and
 * `resumeTenant`: while suspended the tenant refuses every change and is quiet (ADR 0017). Writes `tenant.suspended` or `tenant.resumed` to
 * the tenant's record as Watheeq (no actor, so the tenant never learns which operator) and to the
 * operator record, in one transaction. A suspend of a suspended tenant, or a resume of one that is
 * not suspended, changes and writes nothing. An ended tenant (read-only, deleting, or deleted) is
 * 409 `invalid_transition` for both. Refuses in the order 403, 404, 409.
 * Locks the caller's operator row, then the tenant row `FOR NO KEY UPDATE`, and judges the state
 * on the locked row: two suspends at once queue, and the second finds the first and writes nothing.
 */
export async function changeTenantSuspension(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  tenantId: string,
  change: 'suspend' | 'resume',
): Promise<void> {
  requireOperatorPermission(actor, 'manage_tenant_account');

  await db.transaction().execute(async (tx) => {
    await lockOperatorCaller(tx, actor, 'manage_tenant_account');
    if (!(await findTenantRowForUpdate(tx, tenantId))) throw new Refusal('not_found', 'not_found');

    const at = now();
    // A separate statement after the lock, so it sees a suspension the lock waited for.
    const access = await findTenantAccess(tx, tenantId, at);
    if (access === 'read_only' || access === 'closed') {
      throw new Refusal('conflict', 'invalid_transition');
    }
    const suspended = access === 'suspended';
    if (suspended === (change === 'suspend')) return;

    if (change === 'suspend') await openSuspension(tx, tenantId, at);
    else await closeSuspension(tx, tenantId, at);
    const event =
      change === 'suspend' ? tenantSuspended({ id: tenantId }) : tenantResumed({ id: tenantId });
    await recordAuditEvent(
      { db: tx, now },
      { tenantId, actorId: null, actorKind: 'watheeq', ...event },
    );
    await recordOperatorEvent(
      { db: tx, now },
      { operatorId: actor.operatorId, tenantId, ...event },
    );
  });
}
