import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { seedSection } from '../../../test/support/sections.ts';
import { addUser, makeTenant } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { appointGc } from './appoint-gc.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const adminOf = (tn: Tenant) => testActor(tn.tenantId, tn.tenantAdmin.id, ['tenant_admin']);

const refusalOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
};

/** A tenant with no GC, as a new one is before its first appointment (FR-1.10). */
async function tenantWithoutGc() {
  const tn = await makeTenant(t.deps);
  await t.deps.db
    .deleteFrom('role_grants')
    .where('tenant_id', '=', tn.tenantId)
    .where('role', '=', 'gc')
    .execute();
  return tn;
}

const gcGrants = (tn: Tenant) =>
  t.deps.db
    .selectFrom('role_grants')
    .select(['user_id', 'granted_by'])
    .where('tenant_id', '=', tn.tenantId)
    .where('role', '=', 'gc')
    .execute();

const eventsOf = (tn: Tenant) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['action', 'actor_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tn.tenantId)
    .orderBy('at')
    .orderBy('id')
    .execute();

describe('appointGc', () => {
  it('gives the GC grant and writes gc.appointed alone', async () => {
    const tn = await tenantWithoutGc();
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');

    await appointGc(t.deps, adminOf(tn), omar.id);

    expect(await gcGrants(tn)).toEqual([{ user_id: omar.id, granted_by: tn.tenantAdmin.id }]);
    expect(await eventsOf(tn)).toEqual([
      {
        action: 'gc.appointed',
        actor_id: tn.tenantAdmin.id,
        target_type: 'user',
        target_id: omar.id,
        data: { userId: omar.id },
      },
    ]);
  });

  it('refuses 403 to everyone without roles.manage_admin, before any read', async () => {
    const tn = await tenantWithoutGc();
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');
    const itAdmin = await addUser(t.deps, tn, 'Ita', 'it_admin');

    // The IT-Admin and the (former) GC are refused even for an ID that does not exist: no read.
    const unknown = '00000000-0000-7000-8000-000000000000';
    const asItAdmin = testActor(tn.tenantId, itAdmin.id, ['it_admin']);
    const asGc = testActor(tn.tenantId, tn.gc.id, ['gc']);
    const refusals = [
      await refusalOf(appointGc(t.deps, asItAdmin, omar.id)),
      await refusalOf(appointGc(t.deps, asGc, unknown)),
    ];

    expect(refusals.map((r) => r.kind)).toEqual(['forbidden', 'forbidden']);
    expect(await gcGrants(tn)).toEqual([]);
    expect(await eventsOf(tn)).toEqual([]);
  });

  it("refuses 404 for another tenant's user, before the GC check", async () => {
    const tn = await makeTenant(t.deps); // has a GC, so a wrong order would say 409
    const other = await makeTenant(t.deps);

    const refusal = await refusalOf(appointGc(t.deps, adminOf(tn), other.handlerOne.id));

    expect(refusal.kind).toBe('not_found');
  });

  it('refuses 409 gc_already_appointed while a GC exists, before the active check', async () => {
    const tn = await makeTenant(t.deps);
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: new Date(0) })
      .where('id', '=', omar.id)
      .execute();

    // Omar is not active either, and the GC refusal still comes first.
    const refusal = await refusalOf(appointGc(t.deps, adminOf(tn), omar.id));

    expect(refusal.code).toBe('gc_already_appointed');
    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([tn.gc.id]);
  });

  it.each(['invited', 'prepared', 'pending_verification', 'deactivated'] as const)(
    'refuses 409 user_not_active for a %s user and writes nothing',
    async (status) => {
      const tn = await tenantWithoutGc();
      const omar = await addUser(t.deps, tn, 'Omar', 'requester');
      await t.deps.db
        .updateTable('users')
        .set({
          status,
          deactivated_at: status === 'deactivated' ? new Date(0) : null,
          ...(status === 'pending_verification' ? { password_hash: null } : {}),
        })
        .where('id', '=', omar.id)
        .execute();

      const refusal = await refusalOf(appointGc(t.deps, adminOf(tn), omar.id));

      expect(refusal.code).toBe('user_not_active');
      expect(await gcGrants(tn)).toEqual([]);
      expect(await eventsOf(tn)).toEqual([]);
    },
  );

  it('refuses 409 user_not_active for an erased user', async () => {
    const tn = await tenantWithoutGc();
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');
    await t.deps.db
      .updateTable('users')
      .set({ erased_at: new Date(0), email: null, name: null, password_hash: null })
      .where('id', '=', omar.id)
      .execute();

    const refusal = await refusalOf(appointGc(t.deps, adminOf(tn), omar.id));

    expect(refusal.code).toBe('user_not_active');
  });

  it('refuses a second appointment of the same or another user', async () => {
    const tn = await tenantWithoutGc();
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');
    const sara = await addUser(t.deps, tn, 'Sara', 'requester');
    await appointGc(t.deps, adminOf(tn), omar.id);

    const again = await refusalOf(appointGc(t.deps, adminOf(tn), omar.id));
    const other = await refusalOf(appointGc(t.deps, adminOf(tn), sara.id));

    expect([again.code, other.code]).toEqual(['gc_already_appointed', 'gc_already_appointed']);
    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([omar.id]);
  });

  it('ends two appointments at once with one GC, one success, and one 409', async () => {
    const tn = await tenantWithoutGc();
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');
    const sara = await addUser(t.deps, tn, 'Sara', 'requester');
    // Holds the Tenant-Admin's user row, which the first appointment's grant needs a share of
    // (its `granted_by` key). So the first has inserted its grant, uncommitted, and waits there;
    // the second, which saw no GC, then meets the one-GC index and waits for the first.
    const holder = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from users where id = ${tn.tenantAdmin.id} for update`.execute(tx),
    );
    const first = Promise.allSettled([appointGc(t.deps, adminOf(tn), omar.id)]);
    await waitForLockWaiters(t.deps.db, 1);
    const second = Promise.allSettled([appointGc(t.deps, adminOf(tn), sara.id)]);
    await waitForLockWaiters(t.deps.db, 2);
    holder.release();
    await holder.done;
    const [[a], [b]] = await Promise.all([first, second]);

    expect([a?.status, b?.status]).toEqual(['fulfilled', 'rejected']);
    expect(b?.status === 'rejected' && b.reason).toMatchObject({ code: 'gc_already_appointed' });
    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([omar.id]);
    expect((await eventsOf(tn)).map((e) => e.action)).toEqual(['gc.appointed']);
  });

  it('waits for a deactivation in progress and then refuses 409 user_not_active (lockUserForRoleChange)', async () => {
    const tn = await tenantWithoutGc();
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');
    // Another transaction is deactivating Omar: it holds his row until `release`.
    const deactivation = await heldOpen(t.deps.db, (tx) =>
      tx
        .updateTable('users')
        .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
        .where('id', '=', omar.id)
        .execute(),
    );

    const appointing = refusalOf(appointGc(t.deps, adminOf(tn), omar.id));
    // It must be waiting on Omar's row, not finished: an unlocked read would answer at once.
    await waitForLockWaiters(t.deps.db, 1);
    deactivation.release();
    await deactivation.done;

    expect((await appointing).code).toBe('user_not_active');
    expect(await gcGrants(tn)).toEqual([]);
  });
});

describe('appointGc and section membership', () => {
  const membersOf = (sectionId: string) =>
    t.deps.db
      .selectFrom('section_members')
      .select(['user_id', 'is_manager'])
      .where('section_id', '=', sectionId)
      .orderBy('user_id')
      .execute();

  it("removes a section manager's membership and leaves the section without a manager", async () => {
    const tn = await tenantWithoutGc();
    const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
    const sara = await addUser(t.deps, tn, 'Sara', 'handler');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', {
      managerId: mona.id,
      handlerIds: [sara.id],
    });

    await appointGc(t.deps, adminOf(tn), mona.id);

    expect(await membersOf(section)).toEqual([{ user_id: sara.id, is_manager: false }]);
    expect((await eventsOf(tn)).map((e) => e.action)).toEqual(['gc.appointed']);
  });

  it('removes the membership of a handler who is appointed', async () => {
    const tn = await tenantWithoutGc();
    const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
    const sara = await addUser(t.deps, tn, 'Sara', 'handler');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', {
      managerId: mona.id,
      handlerIds: [sara.id],
    });

    await appointGc(t.deps, adminOf(tn), sara.id);

    expect(await membersOf(section)).toEqual([{ user_id: mona.id, is_manager: true }]);
  });

  it('leaves the membership alone when the appointment is refused', async () => {
    const tn = await makeTenant(t.deps); // has a GC: 409
    const sara = await addUser(t.deps, tn, 'Sara', 'handler');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', { handlerIds: [sara.id] });

    await refusalOf(appointGc(t.deps, adminOf(tn), sara.id));

    expect(await membersOf(section)).toEqual([{ user_id: sara.id, is_manager: false }]);
  });
});
