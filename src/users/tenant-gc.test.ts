import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../test/support/deps.ts';
import { heldOpen, withoutWaiting } from '../../test/support/lock-waiters.ts';
import { addUser, makeTenant, makeTenantWithoutGc } from '../../test/support/tenant.ts';
import { findTenantGcId, lockLiveGcGrant } from './tenant-gc.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let a: Tenant;
let b: Tenant;
beforeAll(async () => {
  a = await makeTenant(t.deps);
  b = await makeTenant(t.deps);
});

const grant = (tenantId: string, userId: string, role: 'gc' | 'outgoing_gc', endsAt: Date | null) =>
  t.deps.db
    .insertInto('role_grants')
    .values({
      tenant_id: tenantId,
      user_id: userId,
      role,
      granted_at: new Date(t.deps.now().getTime() - 2 * 86_400_000),
      ends_at: endsAt,
    })
    .execute();

describe('findTenantGcId', () => {
  it('returns the GC of the tenant asked about and no one else', async () => {
    expect(await findTenantGcId(t.deps.db, a.tenantId, t.deps.now())).toBe(a.gc.id);
    expect(await findTenantGcId(t.deps.db, b.tenantId, t.deps.now())).toBe(b.gc.id);
    expect(await findTenantGcId(t.deps.db, crypto.randomUUID(), t.deps.now())).toBeNull();
  });

  it('never returns an outgoing GC', async () => {
    const own = await makeTenantWithoutGc(t.deps);
    const huda = await addUser(t.deps, own, 'Huda', 'handler');
    await grant(
      own.tenantId,
      huda.id,
      'outgoing_gc',
      new Date(t.deps.now().getTime() + 86_400_000),
    );
    expect(await findTenantGcId(t.deps.db, own.tenantId, t.deps.now())).toBeNull();
  });

  // The table check (`role = 'outgoing_gc'` iff `ends_at` is set) means only an outgoing grant can
  // expire, so an expired grant is an outgoing one whose month is over.
  it('never returns a grant whose end has passed', async () => {
    const own = await makeTenantWithoutGc(t.deps);
    const huda = await addUser(t.deps, own, 'Huda', 'handler');
    await grant(own.tenantId, huda.id, 'outgoing_gc', new Date(t.deps.now().getTime() - 1_000));
    expect(await findTenantGcId(t.deps.db, own.tenantId, t.deps.now())).toBeNull();
  });
});

describe('lockLiveGcGrant', () => {
  it('needs a transaction', async () => {
    await expect(lockLiveGcGrant(t.deps.db, a.tenantId, t.deps.now())).rejects.toThrow(
      /needs a transaction/,
    );
  });

  it('returns the same GC as findTenantGcId, never another tenant, never an outgoing one', async () => {
    const own = await makeTenantWithoutGc(t.deps);
    const huda = await addUser(t.deps, own, 'Huda', 'handler');
    await grant(
      own.tenantId,
      huda.id,
      'outgoing_gc',
      new Date(t.deps.now().getTime() + 86_400_000),
    );
    await t.deps.db.transaction().execute(async (tx) => {
      expect(await lockLiveGcGrant(tx, own.tenantId, t.deps.now())).toBeNull();
      expect(await lockLiveGcGrant(tx, a.tenantId, t.deps.now())).toBe(a.gc.id);
      expect(await lockLiveGcGrant(tx, b.tenantId, t.deps.now())).toBe(b.gc.id);
    });
  });

  it('holds the grant: a delete of it waits for the reader', async () => {
    const held = await heldOpen(t.deps.db, async (tx) => {
      await lockLiveGcGrant(tx, a.tenantId, t.deps.now());
    });
    const deleting = withoutWaiting(t.deps.db, (tx) =>
      tx
        .deleteFrom('role_grants')
        .where('tenant_id', '=', a.tenantId)
        .where('role', '=', 'gc')
        .execute(),
    );
    await expect(deleting).rejects.toThrow(/lock timeout/);
    held.release();
    await held.done;
  });
});
