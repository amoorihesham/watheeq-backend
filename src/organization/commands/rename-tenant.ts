import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { lockOperatorCaller } from '../../operators/commands/lock-operator-caller.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import { tenantRenamed } from '../core/tenant-events.ts';
import { findTenantRowForUpdate, updateTenantName } from '../queries.ts';
import { requireTenantNotClosed } from '../tenant-access.ts';

/**
 * Changes a tenant's name for an operator (FR-O2.5). Writes `tenant.renamed` with
 * `{ fromName, toName }` to the tenant's record as Watheeq (no actor, so the tenant never learns
 * which operator) and to the operator record, in one transaction. The same name again writes
 * nothing. Refuses in the order 403, 422, 404, 409 `invalid_transition` (a deleting or deleted tenant).
 * Locks the caller's operator row, then the tenant row `FOR NO KEY UPDATE`, and reads the "from"
 * name on the locked row: two renames at once queue, and each event records the name it replaced.
 */
export async function renameTenant(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  tenantId: string,
  input: { name: string },
): Promise<void> {
  requireOperatorPermission(actor, 'manage_tenants');
  const name = input.name.trim();
  if (name === '') {
    throw new Refusal('invalid', 'validation_failed', {
      errors: [{ field: 'name', code: 'invalid_format' }],
    });
  }

  await db.transaction().execute(async (tx) => {
    await lockOperatorCaller(tx, actor, 'manage_tenants');
    const tenant = await findTenantRowForUpdate(tx, tenantId);
    if (!tenant) throw new Refusal('not_found', 'not_found');
    await requireTenantNotClosed(tx, tenantId, now());
    if (tenant.name === name) return;

    await updateTenantName(tx, tenantId, name);
    const event = tenantRenamed({ id: tenantId, fromName: tenant.name, toName: name });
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
