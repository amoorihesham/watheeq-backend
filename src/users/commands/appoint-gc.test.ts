import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import {
  blockedOrSettled,
  heldOpen,
  waitForLockWaiters,
} from '../../../test/support/lock-waiters.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import { seedSection } from '../../../test/support/sections.ts';
import { addUser, makeTenantWithoutSection } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { createSection } from '../../legal-team/commands/create-section.ts';
import { deleteSection } from '../../legal-team/commands/delete-section.ts';
import { updateSection } from '../../legal-team/commands/update-section.ts';
import { insertSectionIfFree } from '../../legal-team/queries.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import { appointGc } from './appoint-gc.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenantWithoutSection>>;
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
  const tn = await makeTenantWithoutSection(t.deps);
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
    const tn = await makeTenantWithoutSection(t.deps); // has a GC, so a wrong order would say 409
    const other = await makeTenantWithoutSection(t.deps);

    const refusal = await refusalOf(appointGc(t.deps, adminOf(tn), other.handlerOne.id));

    expect(refusal.kind).toBe('not_found');
  });

  it('refuses 409 gc_already_appointed while a GC exists, before the active check', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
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
    const tn = await makeTenantWithoutSection(t.deps); // has a GC: 409
    const sara = await addUser(t.deps, tn, 'Sara', 'handler');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', { handlerIds: [sara.id] });

    await refusalOf(appointGc(t.deps, adminOf(tn), sara.id));

    expect(await membersOf(section)).toEqual([{ user_id: sara.id, is_manager: false }]);
  });
});

/**
 * Hana is a handler with no section, and a section command is stalled after it has read and
 * locked her; appointing her GC races it. The GC is never in a section, so she must end in none.
 * Without the section command's `FOR SHARE` on the user, the appointment finishes first (no member
 * row to delete yet) and the stalled command then adds her.
 */
describe('appointGc racing a section command (FOR SHARE on the user, legal-team/queries.ts)', () => {
  const sectionOf = async (userId: string) =>
    (
      await t.deps.db
        .selectFrom('section_members')
        .select('section_id')
        .where('user_id', '=', userId)
        .executeTakeFirst()
    )?.section_id ?? null;

  // Guard: the `.forShare()` of `lockSectionCandidates`, as reached from update-section.ts.
  it('ends with the appointee in no section when updateSection adds her at the same time', async () => {
    const tn = await tenantWithoutGc();
    const hana = await addUser(t.deps, tn, 'Hana', 'handler');
    const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
    const zed = await addUser(t.deps, tn, 'Zed', 'handler');
    const section = await seedSection(t.deps, tn.tenantId, 'Race update', {
      managerId: mona.id,
      handlerIds: [zed.id],
    });
    // Zed's member row is held, so the update stalls at deleting the members, after its locks.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('section_members')
        .select('user_id')
        .where('user_id', '=', zed.id)
        .forUpdate()
        .execute(),
    );
    const updating = Promise.allSettled([
      updateSection(t.deps, adminOf(tn), section, {
        name: 'Race update',
        managerId: mona.id,
        handlerIds: [hana.id],
      }),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    const appointing = Promise.allSettled([appointGc(t.deps, adminOf(tn), hana.id)]);
    expect(await blockedOrSettled(t.deps.db, 2, appointing)).toBe('blocked');
    holder.release();
    await holder.done;
    await Promise.all([updating, appointing]);

    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([hana.id]);
    expect(await sectionOf(hana.id)).toBeNull();
  });

  // Guard: the same `.forShare()`, as reached from create-section.ts.
  it('ends with the appointee in no section when createSection adds her at the same time', async () => {
    const tn = await tenantWithoutGc();
    const hana = await addUser(t.deps, tn, 'Hana', 'handler');
    const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
    const name = `Race create ${tn.tenantId}`;
    // Another transaction has inserted the name and not yet rolled back, so the create stalls at
    // its section insert, after it has locked its people.
    let release!: () => void;
    let held!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const holder = t.deps.db
      .transaction()
      .execute(async (tx) => {
        await insertSectionIfFree(tx, tn.tenantId, name, DEMO_INSTANT);
        held();
        await released;
        throw new Error('rollback');
      })
      .catch(() => undefined);
    await isHeld;
    const creating = Promise.allSettled([
      createSection(t.deps, adminOf(tn), { name, managerId: mona.id, handlerIds: [hana.id] }),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    const appointing = Promise.allSettled([appointGc(t.deps, adminOf(tn), hana.id)]);
    expect(await blockedOrSettled(t.deps.db, 2, appointing)).toBe('blocked');
    release();
    await holder;
    await Promise.all([creating, appointing]);

    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([hana.id]);
    expect(await sectionOf(hana.id)).toBeNull();
  });
});

describe('appointGc and the request stamp (Q3)', () => {
  it('clears the stamp of the appointee open requests and leaves other requests alone', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const omar = await addUser(t.deps, tn, 'StampGcOmar', 'handler');
    const other = await addUser(t.deps, tn, 'StampGcOther', 'handler');
    const section = await seedSection(t.deps, tn.tenantId, 'Appointee section', {
      handlerIds: [omar.id, other.id],
    });
    const { id: mine } = await submitRequest(t.deps, tn, 'GcStampReq1x');
    const { id: theirs } = await submitRequest(t.deps, tn, 'GcStampReq2x');
    const gc = testActor(tn.tenantId, tn.gc.id, ['gc']);
    await acceptRequest(t.deps, gc, mine, { handlerId: omar.id });
    await acceptRequest(t.deps, gc, theirs, { handlerId: other.id });
    expect(
      await t.deps.db
        .selectFrom('requests')
        .select('section_id')
        .where('tenant_id', '=', tn.tenantId)
        .where('id', 'in', [mine, theirs])
        .execute(),
    ).toEqual([{ section_id: section }, { section_id: section }]);
    // The tenant now has no GC, as before a first appointment.
    await t.deps.db
      .deleteFrom('role_grants')
      .where('tenant_id', '=', tn.tenantId)
      .where('role', '=', 'gc')
      .execute();

    await appointGc(t.deps, adminOf(tn), omar.id);

    const stamps = await t.deps.db
      .selectFrom('requests')
      .select(['id', 'section_id'])
      .where('tenant_id', '=', tn.tenantId)
      .where('id', 'in', [mine, theirs])
      .orderBy('id')
      .execute();
    expect(Object.fromEntries(stamps.map((r) => [r.id, r.section_id]))).toEqual({
      [mine]: null,
      [theirs]: section,
    });
  });
});

describe('appointGc racing deleteSection (requests before membership rows, appoint-gc.ts)', () => {
  // Guard: `clearStampsOfOpenWork` runs before `leaveSection`. `deleteSection` holds the request
  // and waits for the member row; the appointment, queued first on that row, would then take it
  // and wait for the request: a circle (40P01) if the membership were deleted first.
  it('ends without a deadlock when the section of the appointee is deleted at the same time', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const omar = await addUser(t.deps, tn, 'RaceDelOmar', 'handler');
    const section = await seedSection(t.deps, tn.tenantId, 'Race delete', {
      handlerIds: [omar.id],
    });
    const { id } = await submitRequest(t.deps, tn, 'RaceDelReq1');
    const gc = testActor(tn.tenantId, tn.gc.id, ['gc']);
    await acceptRequest(t.deps, gc, id, { handlerId: omar.id });
    await t.deps.db
      .deleteFrom('role_grants')
      .where('tenant_id', '=', tn.tenantId)
      .where('role', '=', 'gc')
      .execute();
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('section_members')
        .select('user_id')
        .where('user_id', '=', omar.id)
        .forUpdate()
        .execute(),
    );
    const appointing = Promise.allSettled([appointGc(t.deps, adminOf(tn), omar.id)]);
    await waitForLockWaiters(t.deps.db, 1);
    const deleting = Promise.allSettled([deleteSection(t.deps, gc, section)]);
    await waitForLockWaiters(t.deps.db, 2);
    holder.release();
    await holder.done;
    const settled = [...(await appointing), ...(await deleting)];

    expect(settled.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([omar.id]);
    expect(
      await t.deps.db
        .selectFrom('section_members')
        .select('user_id')
        .where('user_id', '=', omar.id)
        .execute(),
    ).toEqual([]);
    expect(
      await t.deps.db
        .selectFrom('sections')
        .select('id')
        .where('tenant_id', '=', tn.tenantId)
        .where('id', '=', section)
        .execute(),
    ).toEqual([]);
    expect(
      (
        await t.deps.db
          .selectFrom('requests')
          .select('section_id')
          .where('tenant_id', '=', tn.tenantId)
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).section_id,
    ).toBeNull();
  });
});
