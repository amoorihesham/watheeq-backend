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
import { makeApprovalFixture } from '../../../test/support/section-approval.ts';
import { seedSection } from '../../../test/support/sections.ts';
import { addUser, makeTenantWithoutSection } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { createSection } from '../../legal-team/commands/create-section.ts';
import { deleteSection } from '../../legal-team/commands/delete-section.ts';
import { updateSection } from '../../legal-team/commands/update-section.ts';
import { insertSectionIfFree } from '../../legal-team/queries.ts';
import { renderEmail } from '../../notifications/core/email-templates.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import {
  fireEscalations,
  listEscalationCandidates,
} from '../../requests/commands/fire-escalations.ts';
import { moveRequestStage } from '../../requests/commands/move-request-stage.ts';
import { deleteRoleGrant, insertGcGrant, insertOutgoingGcGrant } from '../queries.ts';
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

const outgoingGrants = (tn: Tenant) =>
  t.deps.db
    .selectFrom('role_grants')
    .select(['user_id', 'granted_by', 'ends_at'])
    .where('tenant_id', '=', tn.tenantId)
    .where('role', '=', 'outgoing_gc')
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
        data: { userId: omar.id, previousGcId: null },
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

  it('refuses 409 gc_already_appointed for the sitting GC and writes nothing', async () => {
    const tn = await makeTenantWithoutSection(t.deps);

    const refusal = await refusalOf(appointGc(t.deps, adminOf(tn), tn.gc.id));

    expect(refusal.code).toBe('gc_already_appointed');
    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([tn.gc.id]);
    expect(await eventsOf(tn)).toEqual([]);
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

  it('refuses a second appointment of the same user', async () => {
    const tn = await tenantWithoutGc();
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');
    await appointGc(t.deps, adminOf(tn), omar.id);

    const again = await refusalOf(appointGc(t.deps, adminOf(tn), omar.id));

    expect(again.code).toBe('gc_already_appointed');
    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([omar.id]);
    expect((await eventsOf(tn)).map((e) => e.action)).toEqual(['gc.appointed']);
  });

  // Guard: the retry when `insertGcGrant` meets the one-GC index (appoint-gc.ts). Two first
  // appointments at once: the later one finds the first's GC and becomes a handover.
  it('ends two first appointments at once with the later one handing over from the first', async () => {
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

    expect([a?.status, b?.status]).toEqual(['fulfilled', 'fulfilled']);
    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([sara.id]);
    expect((await outgoingGrants(tn)).map((g) => g.user_id)).toEqual([omar.id]);
    expect((await eventsOf(tn)).map((e) => e.action)).toEqual(['gc.appointed', 'gc.appointed']);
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
    const tn = await tenantWithoutGc();
    const sara = await addUser(t.deps, tn, 'Sara', 'handler');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', { handlerIds: [sara.id] });
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: new Date(0) })
      .where('id', '=', sara.id)
      .execute(); // 409 user_not_active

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

/**
 * The handover (FR-8.9): Huda is GC, Tenant-Admin, handler, section manager, and requester (the
 * `MeGc` example of the contract); the Tenant-Admin appoints Khalid.
 */
describe('appointGc handover', () => {
  const MONTH_LATER = new Date('2026-12-08T07:00:00Z'); // DEMO_INSTANT is 2026-11-08T07:00:00Z

  async function hudaTenant() {
    const tn = await makeTenantWithoutSection(t.deps);
    const huda = tn.gc;
    await t.deps.db
      .insertInto('role_grants')
      .values(
        (['tenant_admin', 'handler', 'section_manager', 'requester'] as const).map((role) => ({
          tenant_id: tn.tenantId,
          user_id: huda.id,
          role,
          granted_at: DEMO_INSTANT,
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .execute();
    const khalid = await addUser(t.deps, tn, 'Khalid', 'requester');
    const ali = await addUser(t.deps, tn, 'Ali', 'requester');
    return { tn, huda, khalid, ali };
  }

  const rolesOf = async (userId: string) =>
    (
      await t.deps.db
        .selectFrom('role_grants')
        .select('role')
        .where('user_id', '=', userId)
        .execute()
    )
      .map((r) => r.role)
      .sort();

  const hudaActor = (tn: Tenant, id: string) => testActor(tn.tenantId, id, ['tenant_admin']);

  const noticesOf = (tn: Tenant, userId: string, kind: string) =>
    t.deps.db
      .selectFrom('notifications')
      .select(['kind', 'request_id'])
      .where('tenant_id', '=', tn.tenantId)
      .where('user_id', '=', userId)
      .where('kind', '=', kind as 'gc_replaced')
      .execute();

  it('makes Khalid GC and Huda the outgoing GC for one calendar month, keeping her admin roles (Q2)', async () => {
    const { tn, huda, khalid } = await hudaTenant();

    await appointGc(t.deps, adminOf(tn), khalid.id);

    expect(await rolesOf(huda.id)).toEqual(['outgoing_gc', 'requester', 'tenant_admin']);
    expect(await rolesOf(khalid.id)).toEqual(['gc', 'requester']);
    expect(await outgoingGrants(tn)).toEqual([
      { user_id: huda.id, granted_by: tn.tenantAdmin.id, ends_at: MONTH_LATER },
    ]);
    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([khalid.id]);
    const events = (await eventsOf(tn)).filter((e) => !e.action.startsWith('request.'));
    expect(events).toEqual([
      {
        action: 'gc.appointed',
        actor_id: tn.tenantAdmin.id,
        target_type: 'user',
        target_id: khalid.id,
        data: { userId: khalid.id, previousGcId: huda.id },
      },
    ]);
  });

  it('moves her open requests to Khalid with the SLA unchanged, and tells her (FR-8.11)', async () => {
    const { tn, huda, khalid } = await hudaTenant();
    const gc = testActor(tn.tenantId, huda.id, ['gc']);
    const { id: mine } = await submitRequest(t.deps, tn, 'HandoverReq1');
    const { id: theirs } = await submitRequest(t.deps, tn, 'HandoverReq2');
    await acceptRequest(t.deps, gc, mine, { handlerId: huda.id });
    await acceptRequest(t.deps, gc, theirs, { handlerId: tn.handlerOne.id });
    // Her own request waits in Approval: its approver, the GC, is Khalid from now on.
    await t.deps.db
      .updateTable('requests')
      .set({ stage_key: 'approval' })
      .where('tenant_id', '=', tn.tenantId)
      .where('id', '=', mine)
      .execute();
    const before = await t.deps.db
      .selectFrom('requests')
      .select(['id', 'handler_id', 'accepted_at', 'sla_minutes'])
      .where('tenant_id', '=', tn.tenantId)
      .where('id', 'in', [mine, theirs])
      .orderBy('id')
      .execute();

    await appointGc(t.deps, adminOf(tn), khalid.id);

    const after = await t.deps.db
      .selectFrom('requests')
      .select(['id', 'handler_id', 'accepted_at', 'sla_minutes'])
      .where('tenant_id', '=', tn.tenantId)
      .where('id', 'in', [mine, theirs])
      .orderBy('id')
      .execute();
    expect(after.map((r) => [r.id, r.handler_id])).toEqual(
      before.map((r) => [r.id, r.id === mine ? khalid.id : tn.handlerOne.id]),
    );
    expect(after.map((r) => [r.accepted_at, r.sla_minutes])).toEqual(
      before.map((r) => [r.accepted_at, r.sla_minutes]),
    );
    // Huda: one gc_replaced in-app and one email, naming no request.
    expect(await noticesOf(tn, huda.id, 'gc_replaced')).toEqual([
      { kind: 'gc_replaced', request_id: null },
    ]);
    expect(
      await t.deps.db
        .selectFrom('outbox_emails')
        .select(['user_id', 'template', 'link_path', 'request_id', 'status'])
        .where('tenant_id', '=', tn.tenantId)
        .where('template', '=', 'gc_replaced')
        .execute(),
    ).toEqual([
      {
        user_id: huda.id,
        template: 'gc_replaced',
        link_path: '/requests',
        request_id: null,
        status: 'pending',
      },
    ]);
    expect(await noticesOf(tn, khalid.id, 'gc_replaced')).toEqual([]);
    expect(await noticesOf(tn, khalid.id, 'work_reassigned_to_gc')).toHaveLength(1);
    // Her own request in Approval is the one inherited approval: Khalid gets `approval_inherited`
    // for it, never `approval_requested`, and nobody else is told of an approval.
    const approvalNotices = await t.deps.db
      .selectFrom('notifications')
      .select(['kind', 'user_id', 'request_id'])
      .where('tenant_id', '=', tn.tenantId)
      .where('kind', 'in', ['approval_requested', 'approval_inherited'])
      .execute();
    expect(approvalNotices).toEqual([
      { kind: 'approval_inherited', user_id: khalid.id, request_id: mine },
    ]);
  });

  it('tells Khalid once per approval he inherits, in-app and by email, naming no one (Q3, Q6)', async () => {
    const { tn, huda, khalid } = await hudaTenant();
    const gc = testActor(tn.tenantId, huda.id, ['gc']);
    // Two approvals Huda is told of as GC (no section): one she handles, one Omar handles.
    const mine = (await submitRequest(t.deps, tn, 'InheritMine')).id;
    const omars = (await submitRequest(t.deps, tn, 'InheritOmar')).id;
    const hanas = (await submitRequest(t.deps, tn, 'InheritHana')).id;
    // One that waits for a section manager, not for her; one outside Approval.
    const managed = (await submitRequest(t.deps, tn, 'InheritManaged')).id;
    const elsewhere = (await submitRequest(t.deps, tn, 'InheritOpen')).id;
    const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
    await seedSection(t.deps, tn.tenantId, 'Commercial', {
      managerId: mona.id,
      handlerIds: [tn.handlerTwo.id],
    });
    await acceptRequest(t.deps, gc, mine, { handlerId: huda.id });
    await acceptRequest(t.deps, gc, omars, { handlerId: tn.handlerOne.id });
    await acceptRequest(t.deps, gc, hanas, { handlerId: tn.handlerOne.id });
    await acceptRequest(t.deps, gc, managed, { handlerId: tn.handlerTwo.id });
    await acceptRequest(t.deps, gc, elsewhere, { handlerId: tn.handlerOne.id });
    await t.deps.db
      .updateTable('requests')
      .set({ stage_key: 'approval' })
      .where('tenant_id', '=', tn.tenantId)
      .where('id', 'in', [mine, omars, hanas, managed])
      .execute();

    await appointGc(t.deps, adminOf(tn), khalid.id);

    const inherited = [mine, omars, hanas].sort();
    const notices = await t.deps.db
      .selectFrom('notifications')
      .select(['kind', 'user_id', 'request_id'])
      .where('tenant_id', '=', tn.tenantId)
      .where('kind', 'in', ['approval_requested', 'approval_inherited'])
      .orderBy('request_id')
      .execute();
    expect(notices).toEqual([
      ...inherited.map((id) => ({
        kind: 'approval_inherited',
        user_id: khalid.id,
        request_id: id,
      })),
    ]);
    const emails = await t.deps.db
      .selectFrom('outbox_emails')
      .innerJoin('requests', 'requests.id', 'outbox_emails.request_id')
      .select([
        'outbox_emails.user_id',
        'outbox_emails.template',
        'outbox_emails.request_id',
        'outbox_emails.link_path',
        'requests.reference',
      ])
      .where('outbox_emails.tenant_id', '=', tn.tenantId)
      .where('outbox_emails.template', 'in', ['approval_requested', 'approval_inherited'])
      .orderBy('outbox_emails.request_id')
      .execute();
    expect(emails.map(({ reference: _, ...email }) => email)).toEqual(
      inherited.map((id) => ({
        user_id: khalid.id,
        template: 'approval_inherited',
        request_id: id,
        link_path: `/requests/${id}`,
      })),
    );
    // The outbox stores IDs, so the body is the template and the reference; none names a person.
    for (const { reference } of emails) {
      if (reference === null) throw new Error('A submitted request has a reference');
      for (const locale of ['en', 'ar'] as const) {
        const { subject, text } = renderEmail(locale, {
          template: 'approval_inherited',
          link: 'https://app.example/requests/x',
          reference,
        });
        expect(`${subject}\n${text}`).not.toMatch(/Huda|Khalid|Mona|Omar/);
      }
    }
    // Huda is told nothing new about approvals, and nothing about the other two requests.
    expect(
      await t.deps.db
        .selectFrom('notifications')
        .select('kind')
        .where('tenant_id', '=', tn.tenantId)
        .where('user_id', '=', huda.id)
        .where('kind', 'in', ['approval_requested', 'approval_inherited'])
        .execute(),
    ).toEqual([]);
  });

  it('leaves an approval another command holds unannounced instead of waiting for it (SKIP LOCKED)', async () => {
    const { tn, huda, khalid } = await hudaTenant();
    const gc = testActor(tn.tenantId, huda.id, ['gc']);
    const held = (await submitRequest(t.deps, tn, 'InheritHeld')).id;
    const free = (await submitRequest(t.deps, tn, 'InheritFree')).id;
    for (const id of [held, free]) {
      await acceptRequest(t.deps, gc, id, { handlerId: tn.handlerOne.id });
      await t.deps.db
        .updateTable('requests')
        .set({ stage_key: 'approval' })
        .where('tenant_id', '=', tn.tenantId)
        .where('id', '=', id)
        .execute();
    }
    // Another command holds the request, as a reassign or a stage move would.
    const holder = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from requests where id = ${held} for update`.execute(tx),
    );

    const run = appointGc(t.deps, adminOf(tn), khalid.id);
    const outcome = await blockedOrSettled(t.deps.db, 1, run);
    holder.release();
    await holder.done;
    await run;

    expect(outcome).toBe('settled');
    expect((await noticesOf(tn, khalid.id, 'approval_inherited')).map((n) => n.request_id)).toEqual(
      [free],
    );
  });

  // Guard: the approver re-read after the claim in `tellInheritedApprovals`. The list of inherited
  // approvals is read before the grants change; an earlier outgoing GC's grant row is held, so the
  // handover stops after that read, and a section gaining a manager commits in the gap.
  it('tells Khalid nothing of an approval whose section gained a manager after the list was read', async () => {
    const { tn, huda, khalid } = await hudaTenant();
    const gc = testActor(tn.tenantId, huda.id, ['gc']);
    const zed = await addUser(t.deps, tn, 'Zed', 'requester');
    expect(huda.id < zed.id).toBe(true);
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: tn.tenantId,
        user_id: zed.id,
        role: 'outgoing_gc',
        granted_at: DEMO_INSTANT,
        ends_at: MONTH_LATER,
      })
      .execute();
    const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
    const section = await seedSection(t.deps, tn.tenantId, 'Gains a manager', {
      handlerIds: [tn.handlerOne.id],
    });
    const id = (await submitRequest(t.deps, tn, 'InheritGained')).id;
    await acceptRequest(t.deps, gc, id, { handlerId: tn.handlerOne.id });
    await t.deps.db
      .updateTable('requests')
      .set({ stage_key: 'approval' })
      .where('tenant_id', '=', tn.tenantId)
      .where('id', '=', id)
      .execute();
    const holder = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from role_grants where user_id = ${zed.id} and role = 'outgoing_gc' for update`.execute(
        tx,
      ),
    );
    const appointing = Promise.allSettled([appointGc(t.deps, adminOf(tn), khalid.id)]);
    await waitForLockWaiters(t.deps.db, 1);

    await updateSection(t.deps, adminOf(tn), section, {
      name: 'Gains a manager',
      managerId: mona.id,
      handlerIds: [tn.handlerOne.id],
    });
    holder.release();
    await holder.done;
    expect((await appointing)[0]?.status).toBe('fulfilled');

    expect(await noticesOf(tn, khalid.id, 'approval_inherited')).toEqual([]);
    expect((await noticesOf(tn, mona.id, 'approval_requested')).map((n) => n.request_id)).toEqual([
      id,
    ]);
  });

  it('sends triage alerts and breach escalations to Khalid from the moment of appointment (FR-8.9)', async () => {
    const { tn, huda, khalid } = await hudaTenant();
    const gc = testActor(tn.tenantId, huda.id, ['gc']);
    const { id: open } = await submitRequest(t.deps, tn, 'EscalateOpen');
    await acceptRequest(t.deps, gc, open, { handlerId: tn.handlerOne.id });
    await appointGc(t.deps, adminOf(tn), khalid.id);
    const { id: triage } = await submitRequest(t.deps, tn, 'EscalateTriage');

    const later = fixedNow(new Date(DEMO_INSTANT.getTime() + 60 * 24 * 3_600_000));
    const deps = { ...t.deps, now: later };
    const candidates = await listEscalationCandidates(deps, { error: () => {} });
    for (const id of [open, triage]) {
      const candidate = candidates.find((c) => c.id === id);
      if (!candidate) throw new Error(`Request ${id} is not listed`);
      await fireEscalations(deps, candidate);
    }

    const sent = await t.deps.db
      .selectFrom('notifications')
      .select(['request_id', 'user_id', 'kind'])
      .where('tenant_id', '=', tn.tenantId)
      .where('request_id', 'in', [open, triage])
      .where('kind', 'in', ['notice_at_risk', 'notice_breached', 'sla_breached'])
      .execute();
    expect(sent.length).toBeGreaterThanOrEqual(3);
    expect(new Set(sent.map((n) => n.kind))).toEqual(
      new Set(['notice_at_risk', 'notice_breached', 'sla_breached']),
    );
    expect(sent.every((n) => n.user_id === khalid.id)).toBe(true);
  });

  it('sends the approval of an investigation to Khalid, not to Huda', async () => {
    const f = await makeApprovalFixture(t.deps);
    const khalid = await addUser(
      t.deps,
      { tenantId: f.tenantId, domain: f.domain },
      'Khalid',
      'requester',
    );
    const id = await f.openAt('investigation', 'report', f.omar);
    await appointGc(t.deps, f.admin, khalid.id);

    await moveRequestStage(t.deps, f.omar, id, { toStageKey: 'approval' });

    const told = await t.deps.db
      .selectFrom('notifications')
      .select('user_id')
      .where('tenant_id', '=', f.tenantId)
      .where('request_id', '=', id)
      .where('kind', '=', 'approval_requested')
      .execute();
    expect(told).toEqual([{ user_id: khalid.id }]);
  });

  // Guard: the user locks in ID order (`toLock.sort()` in appoint-gc.ts). The appointee, created
  // after the GC, has the higher ID; with his row held, the appointment must already hold the
  // lower one (the GC's), which a second session proves by being refused it without waiting.
  it('holds the lower user row while it waits for the higher one', async () => {
    const { tn, huda, khalid } = await hudaTenant();
    expect(huda.id < khalid.id).toBe(true);
    const holder = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from users where id = ${khalid.id} for no key update`.execute(tx),
    );
    const appointing = Promise.allSettled([appointGc(t.deps, adminOf(tn), khalid.id)]);
    await waitForLockWaiters(t.deps.db, 1);

    const probe = t.deps.db
      .transaction()
      .execute((tx) =>
        sql`select 1 from users where id = ${huda.id} for no key update nowait`.execute(tx),
      );
    await expect(probe).rejects.toThrow(/could not obtain lock/);
    holder.release();
    await holder.done;
    expect((await appointing)[0]?.status).toBe('fulfilled');
  });

  // Guard: `lockGcGrants` in appoint-gc.ts, taken before any grant is deleted. An earlier outgoing
  // GC's row is held, so the handover waits there; it must already hold the old GC's grant row,
  // which a second session proves by being refused a share of it without waiting.
  it('locks the old GC grant row before it deletes any grant', async () => {
    const { tn, huda, khalid } = await hudaTenant();
    const zed = await addUser(t.deps, tn, 'Zed', 'requester');
    expect(huda.id < zed.id).toBe(true);
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: tn.tenantId,
        user_id: zed.id,
        role: 'outgoing_gc',
        granted_at: DEMO_INSTANT,
        ends_at: MONTH_LATER,
      })
      .execute();
    const holder = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from role_grants where user_id = ${zed.id} and role = 'outgoing_gc' for update`.execute(
        tx,
      ),
    );
    const appointing = Promise.allSettled([appointGc(t.deps, adminOf(tn), khalid.id)]);
    await waitForLockWaiters(t.deps.db, 1);

    const probe = t.deps.db
      .transaction()
      .execute((tx) =>
        sql`select 1 from role_grants where user_id = ${huda.id} and role = 'gc' for key share nowait`.execute(
          tx,
        ),
      );
    await expect(probe).rejects.toThrow(/could not obtain lock/);
    holder.release();
    await holder.done;
    expect((await appointing)[0]?.status).toBe('fulfilled');
    expect((await outgoingGrants(tn)).map((g) => g.user_id)).toEqual([huda.id]);
  });

  it('ends two handovers at once with one GC and one outgoing GC', async () => {
    const { tn, huda, khalid, ali } = await hudaTenant();
    const tia = await addUser(t.deps, tn, 'Tia', 'tenant_admin');
    // Both calls read Huda as the GC and queue on her row; the second then finds Khalid or Ali
    // the GC and starts over against them.
    const holder = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from users where id = ${huda.id} for no key update`.execute(tx),
    );
    const first = Promise.allSettled([appointGc(t.deps, adminOf(tn), khalid.id)]);
    const second = Promise.allSettled([
      appointGc(t.deps, testActor(tn.tenantId, tia.id, ['tenant_admin']), ali.id),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    holder.release();
    await holder.done;
    const [[a], [b]] = await Promise.all([first, second]);

    expect([a?.status, b?.status]).toEqual(['fulfilled', 'fulfilled']);
    const events = (await eventsOf(tn)).filter((e) => e.action === 'gc.appointed');
    const [one, two] = events.map((e) => e.data as { userId: string; previousGcId: string });
    expect(one?.previousGcId).toBe(huda.id);
    expect(two?.previousGcId).toBe(one?.userId);
    expect(new Set([one?.userId, two?.userId])).toEqual(new Set([khalid.id, ali.id]));
    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([two?.userId]);
    expect((await outgoingGrants(tn)).map((g) => g.user_id)).toEqual([one?.userId]);
  });

  // Guard: the caller's outgoing-grant check after the user locks (appoint-gc.ts).
  it('refuses 403 a GC whose own handover to Khalid committed while she waited, and appoints no one', async () => {
    const { tn, huda, khalid, ali } = await hudaTenant();
    // Another Tenant-Admin's handover, as it leaves the rows once it commits, held on Huda's row.
    const handover = await heldOpen(t.deps.db, async (tx) => {
      await sql`select 1 from users where id = ${huda.id} for no key update`.execute(tx);
      await deleteRoleGrant(tx, tn.tenantId, huda.id, 'gc');
      await insertOutgoingGcGrant(tx, {
        tenantId: tn.tenantId,
        userId: huda.id,
        grantedBy: tn.tenantAdmin.id,
        at: DEMO_INSTANT,
      });
      await insertGcGrant(tx, {
        tenantId: tn.tenantId,
        userId: khalid.id,
        grantedBy: tn.tenantAdmin.id,
        at: DEMO_INSTANT,
      });
    });
    const asGc = testActor(tn.tenantId, huda.id, ['gc', 'tenant_admin']);
    const appointing = refusalOf(appointGc(t.deps, asGc, ali.id));
    await waitForLockWaiters(t.deps.db, 1);
    handover.release();
    await handover.done;

    expect((await appointing).kind).toBe('forbidden');
    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([khalid.id]);
    expect(await eventsOf(tn)).toEqual([]);
  });

  // Guard: the appointee's user lock at this call site (`lockUserForRoleChange` in appoint-gc.ts).
  it('waits for a deactivation of the appointee and then refuses 409 user_not_active', async () => {
    const { tn, huda, khalid } = await hudaTenant();
    const deactivation = await heldOpen(t.deps.db, (tx) =>
      tx
        .updateTable('users')
        .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
        .where('id', '=', khalid.id)
        .execute(),
    );
    const appointing = refusalOf(appointGc(t.deps, adminOf(tn), khalid.id));
    expect(await blockedOrSettled(t.deps.db, 1, appointing)).toBe('blocked');
    deactivation.release();
    await deactivation.done;

    expect((await appointing).code).toBe('user_not_active');
    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([huda.id]);
    expect(await outgoingGrants(tn)).toEqual([]);
  });

  it('removes the first outgoing GC when a third handover comes within the month', async () => {
    const { tn, huda, khalid, ali } = await hudaTenant();
    await appointGc(t.deps, adminOf(tn), khalid.id);

    await appointGc(t.deps, adminOf(tn), ali.id);

    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([ali.id]);
    expect((await outgoingGrants(tn)).map((g) => g.user_id)).toEqual([khalid.id]);
    expect(await rolesOf(huda.id)).toEqual(['requester', 'tenant_admin']);
  });

  it('removes an expired outgoing GC too', async () => {
    const { tn, huda, khalid, ali } = await hudaTenant();
    await appointGc(t.deps, adminOf(tn), khalid.id);
    const afterMonth = { ...t.deps, now: fixedNow(new Date(MONTH_LATER.getTime() + 1000)) };

    await appointGc(afterMonth, adminOf(tn), ali.id);

    expect((await outgoingGrants(tn)).map((g) => g.user_id)).toEqual([khalid.id]);
    expect(await rolesOf(huda.id)).toEqual(['requester', 'tenant_admin']);
  });

  // Guard: the outgoing-GC check in appoint-gc.ts (Q8, Q10).
  it.each(['herself', 'a third person'] as const)(
    'refuses 403 the outgoing GC appointing %s and writes nothing',
    async (whom) => {
      const { tn, huda, khalid, ali } = await hudaTenant();
      await appointGc(t.deps, adminOf(tn), khalid.id);
      const eventsBefore = await eventsOf(tn);
      const noticesBefore = await t.deps.db
        .selectFrom('notifications')
        .select('id')
        .where('tenant_id', '=', tn.tenantId)
        .execute();

      const refusal = await refusalOf(
        appointGc(t.deps, hudaActor(tn, huda.id), whom === 'herself' ? huda.id : ali.id),
      );

      expect(refusal.kind).toBe('forbidden');
      expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([khalid.id]);
      expect((await outgoingGrants(tn)).map((g) => g.user_id)).toEqual([huda.id]);
      expect(await eventsOf(tn)).toEqual(eventsBefore);
      expect(
        await t.deps.db
          .selectFrom('notifications')
          .select('id')
          .where('tenant_id', '=', tn.tenantId)
          .execute(),
      ).toEqual(noticesBefore);
    },
  );

  it('lets another Tenant-Admin appoint the outgoing GC back, which removes her outgoing grant', async () => {
    const { tn, huda, khalid } = await hudaTenant();
    await appointGc(t.deps, adminOf(tn), khalid.id);

    await appointGc(t.deps, adminOf(tn), huda.id);

    expect((await gcGrants(tn)).map((g) => g.user_id)).toEqual([huda.id]);
    expect((await outgoingGrants(tn)).map((g) => g.user_id)).toEqual([khalid.id]);
    expect(await rolesOf(huda.id)).toEqual(['gc', 'requester', 'tenant_admin']);
  });
});
