import type { KyselyPlugin, RootOperationNode } from 'kysely';
import type { Deps } from '../../src/deps.ts';
import { setTenantEndDate } from '../../src/organization/commands/set-tenant-end-date.ts';
import { suspendTenant } from '../../src/organization/commands/suspend-tenant.ts';
import { riyadhDate } from '../../src/organization/core/tenant-lifecycle.ts';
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

/**
 * Starts the real `setTenantEndDate(today)` and leaves it in flight: it has locked the tenant row
 * and written the end date, and pauses before its first audit insert until `finish()`, which lets
 * it commit. A command that locks the tenant meanwhile waits on the set's row lock, then sees the
 * tenant read-only. The pause is a Kysely plugin on this one call's connection, not a held
 * transaction, because the set takes its locks before any point a held transaction could block it.
 */
export async function endInFlight(deps: Pick<Deps, 'db' | 'config' | 'now'>, tenantId: string) {
  const at = deps.now();
  const owner = await addActiveOperator(deps, { at, role: 'owner' });
  await addCustomerContact(deps.db, tenantId, at);
  let open!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const atGate = new Promise<void>((resolve) => (reached = resolve));
  const auditInserts = new Set<unknown>();
  const pause: KyselyPlugin = {
    transformQuery({ node, queryId }): RootOperationNode {
      if (node.kind === 'InsertQueryNode' && node.into?.table.identifier.name === 'audit_events') {
        auditInserts.add(queryId);
      }
      return node;
    },
    async transformResult({ queryId, result }) {
      if (auditInserts.has(queryId)) {
        reached();
        await gate;
      }
      return result;
    },
  };
  const ending = setTenantEndDate(
    { db: deps.db.withPlugin(pause), now: deps.now },
    { operatorId: owner.operatorId, role: 'owner' },
    tenantId,
    { endsOn: riyadhDate(at) },
  );
  await Promise.race([atGate, ending]);
  return {
    async finish() {
      open();
      await ending;
    },
  };
}

/**
 * Puts every live tenant's deletion retry time far ahead, so the sweep's deletion step skips it.
 * For the sweep tests of other steps that fix an end date in the past of the real database date
 * (the database's clock calls such a tenant due, ADR 0016) and must not see it deleted.
 */
export async function holdDeletionRetry(ownerDb: Db) {
  await ownerDb
    .updateTable('tenants')
    .set({ deletion_next_at: new Date('2999-01-01T00:00:00Z') })
    .where('deleted_at', 'is', null)
    .execute();
}
