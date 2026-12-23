import type { Deps } from '../../src/deps.ts';
import { suspendTenant } from '../../src/organization/commands/suspend-tenant.ts';
import { replaceCustomerContacts } from '../../src/organization/queries.ts';
import type { Db } from '../../src/platform/db/db.ts';
import { waitForLockWaiters } from './lock-waiters.ts';
import { addActiveOperator } from './operators.ts';

/** The stored facts of a tenant's lifecycle, set directly so a test can start from any of them. */
export async function openSuspensionRow(db: Db, tenantId: string, at: Date) {
  await db
    .insertInto('tenant_suspensions')
    .values({ tenant_id: tenantId, started_at: at })
    .execute();
}

export async function setEndsOn(db: Db, tenantId: string, endsOn: string | null) {
  await db.updateTable('tenants').set({ ends_on: endsOn }).where('id', '=', tenantId).execute();
}

export async function markDeleted(db: Db, tenantId: string, at: Date) {
  await db.updateTable('tenants').set({ deleted_at: at }).where('id', '=', tenantId).execute();
}

export async function suspensionRows(db: Db, tenantId: string) {
  return db
    .selectFrom('tenant_suspensions')
    .select(['started_at', 'ended_at'])
    .where('tenant_id', '=', tenantId)
    .orderBy('id')
    .execute();
}

class RolledBack extends Error {}

/**
 * Starts the real `suspendTenant` and leaves it in flight: it has locked the tenant row and waits
 * on the one-open-suspension index, because another transaction holds an uncommitted open row.
 * `finish()` rolls that transaction back, so the suspend completes and commits. A command that
 * reads the tenant meanwhile sees what a real suspension in flight shows it.
 */
export async function suspendInFlight(deps: Pick<Deps, 'db' | 'config' | 'now'>, tenantId: string) {
  const at = deps.now();
  const billing = await addActiveOperator(deps, { at, role: 'billing' });
  let release!: () => void;
  let held!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const isHeld = new Promise<void>((resolve) => (held = resolve));
  const blocker = deps.db
    .transaction()
    .execute(async (tx) => {
      await openSuspensionRow(tx, tenantId, at);
      held();
      await gate;
      throw new RolledBack();
    })
    .catch((error: unknown) => {
      if (!(error instanceof RolledBack)) throw error;
    });
  await Promise.race([isHeld, blocker]);

  const suspending = suspendTenant(
    deps,
    { operatorId: billing.operatorId, role: 'billing' },
    tenantId,
  );
  await waitForLockWaiters(deps.db, 1);
  return {
    async finish() {
      release();
      await blocker;
      await suspending;
    },
  };
}

/** Gives the tenant one customer contact, the minimum an end date needs. */
export async function addCustomerContact(db: Db, tenantId: string, at: Date) {
  await replaceCustomerContacts(
    db,
    tenantId,
    [{ name: 'Alpha Example', email: 'alpha@customer.example', locale: 'en' }],
    at,
  );
}

export async function endsOnOf(db: Db, tenantId: string) {
  const row = await db
    .selectFrom('tenants')
    .select('ends_on')
    .where('id', '=', tenantId)
    .executeTakeFirstOrThrow();
  return row.ends_on;
}
