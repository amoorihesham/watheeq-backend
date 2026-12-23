import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { lockOperatorCaller } from '../../operators/commands/lock-operator-caller.ts';
import { recordOperatorEvent } from '../../operators/commands/record-operator-event.ts';
import { tenantEndSet } from '../core/tenant-events.ts';
import { riyadhDate } from '../core/tenant-lifecycle.ts';
import {
  findCustomerContactsOf,
  findTenantRow,
  findTenantRowForUpdate,
  setTenantEndsOn,
} from '../queries.ts';
import { findTenantAccess, requireDeletionNotStarted } from '../tenant-access.ts';

/** The `SetTenantEndDateInput` body: the contract's schema has already checked its shape. */
export type SetTenantEndDateInput = { endsOn: string };

const MAX_YEARS_AHEAD = 2;

/** The same calendar date `years` later, as `YYYY-MM-DD` (29 February moves to 1 March). */
function addYears(date: string, years: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString().slice(0, 10);
}

/**
 * Ends a tenant's subscription on a date (FR-O6.1): from `endsOn` (day 1) the tenant is read-only,
 * and the day rules live in `tenant-lifecycle.ts`. `endsOn` is today (Riyadh) or later and at most
 * 2 years ahead, else 422 `invalid_value` on `endsOn`. Needs a customer contact first, else 409
 * `no_customer_contact`. A tenant deleting or deleted is 409
 * `invalid_transition`; the same date again writes nothing, even when read-only; a different date on
 * a read-only tenant is 409 `invalid_transition` (cancel first); an end date that has not started
 * may be moved. Writes `tenant.end_set` to the tenant's record as Watheeq and to the
 * operator record. Refuses in the order 403, 422, 404, 409.
 * Locks the caller's operator row, then the tenant row `FOR NO KEY UPDATE`, and judges the state
 * on the locked row; "today" and the state both come from the one instant read at the start.
 * Like cancel, it is 409 `invalid_transition` once the deletion run has begun or the database's
 * own date says day 29 has come (`requireDeletionNotStarted`). The database's own trigger backs
 * both checks (a date before its today is 422, a change after day 29 is 409) when the clocks differ.
 */
export async function setTenantEndDate(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  tenantId: string,
  input: SetTenantEndDateInput,
): Promise<void> {
  requireOperatorPermission(actor, 'manage_tenant_end');
  const at = now();
  const today = riyadhDate(at);
  if (input.endsOn < today || input.endsOn > addYears(today, MAX_YEARS_AHEAD)) {
    throw new Refusal('invalid', 'validation_failed', {
      errors: [{ field: 'endsOn', code: 'invalid_value' }],
    });
  }

  await db.transaction().execute(async (tx) => {
    await lockOperatorCaller(tx, actor, 'manage_tenant_end');
    if (!(await findTenantRowForUpdate(tx, tenantId))) throw new Refusal('not_found', 'not_found');
    const access = await findTenantAccess(tx, tenantId, at);
    if (access === 'closed') throw new Refusal('conflict', 'invalid_transition');
    await requireDeletionNotStarted(tx, tenantId);
    const row = await findTenantRow(tx, tenantId);
    if (row?.ends_on === input.endsOn) return;
    if (access === 'read_only') throw new Refusal('conflict', 'invalid_transition');
    if ((await findCustomerContactsOf(tx, [tenantId])).length === 0) {
      throw new Refusal('conflict', 'no_customer_contact');
    }

    const written = await setTenantEndsOn(tx, tenantId, input.endsOn);
    if (written === 'in_past') {
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'endsOn', code: 'invalid_value' }],
      });
    }
    if (written === 'due') throw new Refusal('conflict', 'invalid_transition');
    const event = tenantEndSet({ id: tenantId, endsOn: input.endsOn });
    const clock = { db: tx, now: () => at };
    await recordAuditEvent(clock, { tenantId, actorId: null, actorKind: 'watheeq', ...event });
    await recordOperatorEvent(clock, { operatorId: actor.operatorId, tenantId, ...event });
  });
}
