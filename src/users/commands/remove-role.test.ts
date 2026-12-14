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
import { updateSection } from '../../legal-team/commands/update-section.ts';
import { insertSectionIfFree } from '../../legal-team/queries.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import { postMessage } from '../../requests/commands/post-message.ts';
import { reassignRequest } from '../../requests/commands/reassign-request.ts';
import { grantRole } from './grant-role.ts';
import { removeRole } from './remove-role.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenantWithoutSection>>;
const gcOf = (tn: Tenant) => testActor(tn.tenantId, tn.gc.id, ['gc']);
const adminOf = (tn: Tenant) => testActor(tn.tenantId, tn.tenantAdmin.id, ['tenant_admin']);

const refusalOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
};

const rolesOf = async (userId: string) =>
  (await t.deps.db.selectFrom('role_grants').select('role').where('user_id', '=', userId).execute())
    .map((r) => r.role)
    .sort();

const eventsOf = (tn: Tenant, userId: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['action', 'actor_id', 'target_type', 'data'])
    .where('tenant_id', '=', tn.tenantId)
    .where('target_id', '=', userId)
    .orderBy('at')
    .orderBy('id')
    .execute();

/** A handler with one open request, in a tenant of its own. */
async function saraWithWork() {
  const tn = await makeTenantWithoutSection(t.deps);
  const sara = await addUser(t.deps, tn, 'Sara', 'handler');
  const { id } = await submitRequest(t.deps, tn, 'Rana');
  await acceptRequest(t.deps, gcOf(tn), id, { handlerId: sara.id });
  return { tn, sara, id };
}

const handlerOf = async (id: string) =>
  (
    await t.deps.db
      .selectFrom('requests')
      .select('handler_id')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).handler_id;

describe('removeRole', () => {
  it('removes the role, writes role.removed, and answers nothing else for a requester role', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');
    await grantRole(t.deps, gcOf(tn), omar.id, 'section_manager');

    await removeRole(t.deps, gcOf(tn), omar.id, 'section_manager');

    expect(await rolesOf(omar.id)).toEqual(['requester']);
    expect(await eventsOf(tn, omar.id)).toEqual([
      {
        action: 'role.granted',
        actor_id: tn.gc.id,
        target_type: 'user',
        data: { userId: omar.id, role: 'section_manager' },
      },
      {
        action: 'role.removed',
        actor_id: tn.gc.id,
        target_type: 'user',
        data: { userId: omar.id, role: 'section_manager' },
      },
    ]);
  });

  it("moves Sara's open work to the GC when her handler role goes (through the handover)", async () => {
    const { tn, sara, id } = await saraWithWork();

    await removeRole(t.deps, adminOf(tn), sara.id, 'handler');

    expect(await handlerOf(id)).toBe(tn.gc.id);
    const events = await eventsOf(tn, id);
    expect(events.at(-1)).toMatchObject({
      action: 'request.reassigned',
      actor_id: tn.tenantAdmin.id,
    });
  });

  it('keeps the work of a handler who is also a section manager (the request.work trigger)', async () => {
    const { tn, sara, id } = await saraWithWork();
    await grantRole(t.deps, gcOf(tn), sara.id, 'section_manager');

    await removeRole(t.deps, adminOf(tn), sara.id, 'handler');

    expect(await handlerOf(id)).toBe(sara.id);
    expect(await rolesOf(sara.id)).toEqual(['section_manager']);
  });

  it('is a no-op with no event for a role not held', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');

    await removeRole(t.deps, gcOf(tn), omar.id, 'handler');

    expect(await rolesOf(omar.id)).toEqual(['requester']);
    expect(await eventsOf(tn, omar.id)).toEqual([]);
  });

  it('waits for a deactivation in progress, then removes the role of the deactivated user (lockUserForRoleChange)', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');
    await grantRole(t.deps, gcOf(tn), omar.id, 'section_manager');
    // Another transaction is deactivating Omar: it holds his row until `release`.
    const deactivation = await heldOpen(t.deps.db, (tx) =>
      tx
        .updateTable('users')
        .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
        .where('id', '=', omar.id)
        .execute(),
    );

    const removing = Promise.allSettled([removeRole(t.deps, gcOf(tn), omar.id, 'section_manager')]);
    // It must be waiting on Omar's row, not finished: an unlocked read would not wait.
    expect(await blockedOrSettled(t.deps.db, 1, removing)).toBe('blocked');
    deactivation.release();
    await deactivation.done;
    const [removed] = await removing;

    expect(removed?.status).toBe('fulfilled');
    expect(await rolesOf(omar.id)).toEqual(['requester']);
  });

  it('works on a deactivated user', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const omar = await addUser(t.deps, tn, 'Omar', 'handler');
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: new Date(0) })
      .where('id', '=', omar.id)
      .execute();

    await removeRole(t.deps, gcOf(tn), omar.id, 'handler');

    expect(await rolesOf(omar.id)).toEqual([]);
  });

  it('removes a handler role in a tenant with no GC and moves nothing', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const omar = await addUser(t.deps, tn, 'Omar', 'handler');
    await t.deps.db
      .deleteFrom('role_grants')
      .where('tenant_id', '=', tn.tenantId)
      .where('role', '=', 'gc')
      .execute();

    await removeRole(t.deps, adminOf(tn), omar.id, 'handler');

    expect(await rolesOf(omar.id)).toEqual([]);
  });

  it('403 per role from the role alone: the GC cannot remove tenant_admin, a handler nothing (policies.ts)', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const handler = testActor(tn.tenantId, tn.handlerOne.id, ['handler']);

    expect(
      (await refusalOf(removeRole(t.deps, gcOf(tn), tn.tenantAdmin.id, 'tenant_admin'))).kind,
    ).toBe('forbidden');
    expect((await refusalOf(removeRole(t.deps, handler, tn.handlerTwo.id, 'handler'))).kind).toBe(
      'forbidden',
    );
    expect(await rolesOf(tn.tenantAdmin.id)).toEqual(['tenant_admin']);
    expect(await rolesOf(tn.handlerTwo.id)).toEqual(['handler']);
  });

  it("404 for another tenant's user", async () => {
    const mine = await makeTenantWithoutSection(t.deps);
    const theirs = await makeTenantWithoutSection(t.deps);

    const refusal = await refusalOf(
      removeRole(t.deps, gcOf(mine), theirs.handlerOne.id, 'handler'),
    );

    expect(refusal.kind).toBe('not_found');
    expect(await rolesOf(theirs.handlerOne.id)).toEqual(['handler']);
  });
});

describe('removeRole, the last Tenant-Admin', () => {
  it('409 is_last_tenant_admin when removing the only one, even their own', async () => {
    const tn = await makeTenantWithoutSection(t.deps);

    const refusal = await refusalOf(
      removeRole(t.deps, adminOf(tn), tn.tenantAdmin.id, 'tenant_admin'),
    );

    expect(refusal.code).toBe('is_last_tenant_admin');
    expect(await rolesOf(tn.tenantAdmin.id)).toEqual(['tenant_admin']);
  });

  it('lets a Tenant-Admin remove their own role while another remains', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const second = await addUser(t.deps, tn, 'Nora', 'tenant_admin');

    await removeRole(t.deps, adminOf(tn), tn.tenantAdmin.id, 'tenant_admin');

    expect(await rolesOf(tn.tenantAdmin.id)).toEqual([]);
    expect(await rolesOf(second.id)).toEqual(['tenant_admin']);
  });

  it('leaves one of two Tenant-Admins when both are removed at once (FOR UPDATE on the admin grants, remove-role queries)', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const nora = await addUser(t.deps, tn, 'Nora', 'tenant_admin');
    const asAdmin = adminOf(tn);
    const asNora = testActor(tn.tenantId, nora.id, ['tenant_admin']);

    // Hold the first admin's grant row, so the first removal is stuck at it, then start the second.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('role_grants')
        .select('user_id')
        .where('tenant_id', '=', tn.tenantId)
        .where('user_id', '=', tn.tenantAdmin.id)
        .where('role', '=', 'tenant_admin')
        .forUpdate()
        .execute(),
    );
    const first = Promise.allSettled([
      removeRole(t.deps, asNora, tn.tenantAdmin.id, 'tenant_admin'),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    let secondSettled = false;
    const second = Promise.allSettled([
      removeRole(t.deps, asAdmin, nora.id, 'tenant_admin'),
    ]).finally(() => {
      secondSettled = true;
    });
    // With the lock the second waits too; without it, it finishes on its own.
    const deadline = Date.now() + 5_000;
    while (!secondSettled && Date.now() < deadline && (await lockWaiters()) < 2);
    holder.release();
    await holder.done;
    const [[a], [b]] = await Promise.all([first, second]);

    const outcomes = [a?.status, b?.status].sort();
    expect(outcomes).toEqual(['fulfilled', 'rejected']);
    const rejected = [a, b].find((r) => r?.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toMatchObject({
      code: 'is_last_tenant_admin',
    });
    const admins = await t.deps.db
      .selectFrom('role_grants')
      .select('user_id')
      .where('tenant_id', '=', tn.tenantId)
      .where('role', '=', 'tenant_admin')
      .execute();
    expect(admins).toHaveLength(1);
  });
});

/**
 * Hana, a handler with one open request X, and a removal of her handler role stalled at the
 * grant delete: the removal holds her user row and has not yet reached her requests. `run`
 * starts the command that races it, and `finish` lets the removal go on.
 */
async function removalOfHanaStalledAtTheGrant() {
  const { tn, sara: hana, id } = await saraWithWork();
  const grantRow = await heldOpen(t.deps.db, (tx) =>
    tx
      .selectFrom('role_grants')
      .select('user_id')
      .where('user_id', '=', hana.id)
      .where('role', '=', 'handler')
      .forUpdate()
      .execute(),
  );
  const removal = Promise.allSettled([removeRole(t.deps, adminOf(tn), hana.id, 'handler')]);
  await waitForLockWaiters(t.deps.db, 1);
  return {
    tn,
    hana,
    id,
    removal,
    finish: async () => {
      grantRow.release();
      await grantRow.done;
      return (await removal)[0];
    },
  };
}

/** The Postgres code (such as 40P01) or message of a rejected result, null for a fulfilled one. */
const failureOf = (r: PromiseSettledResult<unknown> | undefined) =>
  r?.status === 'rejected' ? ((r.reason as { code?: string }).code ?? String(r.reason)) : null;

const openWorkOf = (userId: string) =>
  t.deps.db
    .selectFrom('requests')
    .select('id')
    .where('handler_id', '=', userId)
    .where('state', '=', 'open')
    .execute();

describe('removeRole racing commands that write a row pointing at the user (FOR NO KEY UPDATE, users/queries.ts)', () => {
  it("ends without a deadlock when the GC reassigns Hana's request to Carol (the unassigned notice to Hana)", async () => {
    const { tn, hana, id, finish } = await removalOfHanaStalledAtTheGrant();
    const carol = await addUser(t.deps, tn, 'Carol', 'handler');

    // Reassign locks X, then writes Hana's `unassigned` notice: a share of Hana's user row. A
    // `FOR UPDATE` removal holds that row and waits for X in its handover: a circle, 40P01.
    const reassign = Promise.allSettled([
      reassignRequest(t.deps, gcOf(tn), id, { handlerId: carol.id }),
    ]);
    await blockedOrSettled(t.deps.db, 2, reassign);
    const removed = await finish();
    const [reassigned] = await reassign;

    expect(failureOf(reassigned)).toBeNull();
    expect(failureOf(removed)).toBeNull();
    expect(await openWorkOf(hana.id)).toEqual([]);
    expect(await handlerOf(id)).toBe(carol.id);
  });

  it("ends without a deadlock when Hana posts a message on her request (the message's author row)", async () => {
    const { tn, hana, id, finish } = await removalOfHanaStalledAtTheGrant();

    const posting = Promise.allSettled([
      postMessage(t.deps, testActor(tn.tenantId, hana.id, ['handler']), id, {
        kind: 'thread',
        body: 'Working on it',
        answersMessageId: null,
        attachmentIds: [],
      }),
    ]);
    await blockedOrSettled(t.deps.db, 2, posting);
    const removed = await finish();
    const [posted] = await posting;

    expect(failureOf(posted)).toBeNull();
    expect(failureOf(removed)).toBeNull();
    expect(await openWorkOf(hana.id)).toEqual([]);
    expect(await handlerOf(id)).toBe(tn.gc.id);
  });
});

async function lockWaiters() {
  const { rows } = await sql<{ waiting: number }>`
    select count(*)::int as waiting from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock'
  `.execute(t.deps.db);
  return rows[0]?.waiting ?? 0;
}

const membersOf = (sectionId: string) =>
  t.deps.db
    .selectFrom('section_members')
    .select(['user_id', 'is_manager'])
    .where('section_id', '=', sectionId)
    .orderBy('user_id')
    .execute();

const sectionIdOf = async (userId: string) =>
  (
    await t.deps.db
      .selectFrom('section_members')
      .select('section_id')
      .where('user_id', '=', userId)
      .executeTakeFirst()
  )?.section_id ?? null;

describe('removeRole and section membership (Q1 (c))', () => {
  it('takes Sara out of her section when she loses handler, writing only role.removed', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const sara = await addUser(t.deps, tn, 'Sara', 'handler');
    const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', {
      managerId: mona.id,
      handlerIds: [sara.id],
    });

    await removeRole(t.deps, gcOf(tn), sara.id, 'handler');

    expect(await membersOf(section)).toEqual([{ user_id: mona.id, is_manager: true }]);
    expect((await eventsOf(tn, sara.id)).map((e) => e.action)).toEqual(['role.removed']);
    const sectionEvents = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('tenant_id', '=', tn.tenantId)
      .where('action', 'like', 'section.%')
      .execute();
    expect(sectionEvents).toEqual([]);
  });

  it('keeps Mona in the section as a handler when she loses section_manager but keeps handler', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const mona = await addUser(t.deps, tn, 'Mona', 'handler');
    await grantRole(t.deps, gcOf(tn), mona.id, 'section_manager');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', { managerId: mona.id });

    await removeRole(t.deps, gcOf(tn), mona.id, 'section_manager');

    expect(await membersOf(section)).toEqual([{ user_id: mona.id, is_manager: false }]);
    expect(await sectionIdOf(mona.id)).toBe(section);
  });

  it('takes a manager with only section_manager out of the section and hands her work to the GC', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', { managerId: mona.id });
    const { id } = await submitRequest(t.deps, tn, 'Rana');
    await acceptRequest(t.deps, gcOf(tn), id, { handlerId: mona.id });

    await removeRole(t.deps, gcOf(tn), mona.id, 'section_manager');

    expect(await membersOf(section)).toEqual([]);
    expect(await handlerOf(id)).toBe(tn.gc.id);
  });

  // Tech lead, 2026-12-14: a member stays eligible for their position.
  // Guard: the `leaveSectionAsHandler` call for `handler` in remove-role.ts.
  it('takes a handler member out of the section when she loses handler, though section_manager keeps her working', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const sara = await addUser(t.deps, tn, 'Sara', 'handler');
    await grantRole(t.deps, gcOf(tn), sara.id, 'section_manager');
    const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', {
      managerId: mona.id,
      handlerIds: [sara.id],
    });
    const { id } = await submitRequest(t.deps, tn, 'Rana');
    await acceptRequest(t.deps, gcOf(tn), id, { handlerId: sara.id });

    await removeRole(t.deps, gcOf(tn), sara.id, 'handler');

    expect(await membersOf(section)).toEqual([{ user_id: mona.id, is_manager: true }]);
    expect(await sectionIdOf(sara.id)).toBeNull();
    expect(await rolesOf(sara.id)).toEqual(['section_manager']);
    expect(await handlerOf(id)).toBe(sara.id);
  });

  // Guard: the `is_manager = false` filter of `deleteHandlerMembershipOf` (legal-team/queries.ts).
  it('keeps a manager in her section when she loses handler but keeps section_manager', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const mona = await addUser(t.deps, tn, 'Mona', 'handler');
    await grantRole(t.deps, gcOf(tn), mona.id, 'section_manager');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', { managerId: mona.id });

    await removeRole(t.deps, gcOf(tn), mona.id, 'handler');

    expect(await membersOf(section)).toEqual([{ user_id: mona.id, is_manager: true }]);
  });

  // Guard: the `handler` check before `stepDownAsSectionManager` in remove-role.ts. A manager with
  // another work role but no handler role cannot sit in the section as a handler member.
  it('takes a manager out of the section when she loses section_manager and holds no handler role', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
    // One GC per tenant: the seeded one steps aside so Mona can hold the role.
    await t.deps.db
      .deleteFrom('role_grants')
      .where('tenant_id', '=', tn.tenantId)
      .where('role', '=', 'gc')
      .execute();
    await t.deps.db
      .insertInto('role_grants')
      .values({ tenant_id: tn.tenantId, user_id: mona.id, role: 'gc', granted_at: t.deps.now() })
      .execute();
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', { managerId: mona.id });

    await removeRole(t.deps, gcOf(tn), mona.id, 'section_manager');

    expect(await membersOf(section)).toEqual([]);
    expect(await rolesOf(mona.id)).toEqual(['gc']);
  });

  it('leaves a section alone when a role other than section_manager goes and work remains', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
    await grantRole(t.deps, gcOf(tn), mona.id, 'requester');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', { managerId: mona.id });

    await removeRole(t.deps, gcOf(tn), mona.id, 'requester');

    expect(await membersOf(section)).toEqual([{ user_id: mona.id, is_manager: true }]);
  });

  it('is a no-op for a role not held: membership stays', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const sara = await addUser(t.deps, tn, 'Sara', 'handler');
    const section = await seedSection(t.deps, tn.tenantId, 'Commercial', { handlerIds: [sara.id] });

    await removeRole(t.deps, gcOf(tn), sara.id, 'section_manager');

    expect(await membersOf(section)).toEqual([{ user_id: sara.id, is_manager: false }]);
  });
});

/**
 * Hana is a handler with no section, and a section command is stalled after it has read and
 * locked her; the removal of her handler role races it. The end state must have no member who
 * lacks the role. Without the section command's `FOR SHARE` on the user, the removal finishes
 * first (no member row to delete yet) and the stalled command then adds her.
 */
async function hanaRaceSetup() {
  const tn = await makeTenantWithoutSection(t.deps);
  const hana = await addUser(t.deps, tn, 'Hana', 'handler');
  const mona = await addUser(t.deps, tn, 'Mona', 'section_manager');
  return { tn, hana, mona };
}

async function expectNoMemberWithoutRole(hanaId: string) {
  expect(await rolesOf(hanaId)).toEqual([]);
  expect(await sectionIdOf(hanaId)).toBeNull();
}

describe('removeRole racing a section command (FOR SHARE on the user, legal-team/queries.ts)', () => {
  // Guard: the `.forShare()` of `lockSectionCandidates`, as reached from update-section.ts.
  it('ends with no member lacking the role when updateSection adds her at the same time', async () => {
    const { tn, hana, mona } = await hanaRaceSetup();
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
      updateSection(t.deps, gcOf(tn), section, {
        name: 'Race update',
        managerId: mona.id,
        handlerIds: [hana.id],
      }),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    const removing = Promise.allSettled([removeRole(t.deps, adminOf(tn), hana.id, 'handler')]);
    expect(await blockedOrSettled(t.deps.db, 2, removing)).toBe('blocked');
    holder.release();
    await holder.done;
    await Promise.all([updating, removing]);

    await expectNoMemberWithoutRole(hana.id);
  });

  // Guard: the same `.forShare()`, as reached from create-section.ts.
  it('ends with no member lacking the role when createSection adds her at the same time', async () => {
    const { tn, hana, mona } = await hanaRaceSetup();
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
      createSection(t.deps, gcOf(tn), { name, managerId: mona.id, handlerIds: [hana.id] }),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    const removing = Promise.allSettled([removeRole(t.deps, adminOf(tn), hana.id, 'handler')]);
    expect(await blockedOrSettled(t.deps.db, 2, removing)).toBe('blocked');
    release();
    await holder;
    await Promise.all([creating, removing]);

    await expectNoMemberWithoutRole(hana.id);
  });
});

/**
 * The approver snapshot of T12b claims Approval requests with SKIP LOCKED, never waiting. These tests hold a
 * removal at its grant delete (it owns the user row and has not yet reached any request), start
 * the command that races it, and let the removal go on. Guard: `claimApprovalRequests`
 * (requests/queries.ts) skips locked rows, and `updateSection` snapshots after its section and user
 * locks. Waiting for a request in either, the other side holds the request and waits for the user
 * row, the removal holds the user row and waits for the request: 40P01.
 */
describe('removeRole racing the approver snapshot (SKIP LOCKED claim, requests/queries.ts)', () => {
  async function stalledRemoval(
    f: Awaited<ReturnType<typeof makeApprovalFixture>>,
    userId: string,
    role: 'handler' | 'section_manager',
  ) {
    const grantRow = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('role_grants')
        .select('user_id')
        .where('user_id', '=', userId)
        .where('role', '=', role)
        .forUpdate()
        .execute(),
    );
    const removal = Promise.allSettled([removeRole(t.deps, f.admin, userId, role)]);
    await waitForLockWaiters(t.deps.db, 1);
    return async (racing: Promise<PromiseSettledResult<unknown>[]>) => {
      await blockedOrSettled(t.deps.db, 2, racing);
      grantRow.release();
      await grantRow.done;
      return { removed: (await removal)[0], raced: (await racing)[0] };
    };
  }

  const commercialId = async (tenantId: string) =>
    (
      await t.deps.db
        .selectFrom('sections')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('name', '=', 'Commercial')
        .executeTakeFirstOrThrow()
    ).id;

  it('ends without a deadlock when updateSection races the removal of a handler with a request in Approval', async () => {
    const f = await makeApprovalFixture(t.deps);
    await f.openAt('contract_review', 'approval', f.omar);
    const section = await commercialId(f.tenantId);
    const finish = await stalledRemoval(f, f.omar.userId, 'handler');

    const { removed, raced } = await finish(
      Promise.allSettled([
        updateSection(t.deps, f.gc, section, {
          name: 'Commercial',
          managerId: f.mona.userId,
          handlerIds: [f.omar.userId],
        }),
      ]),
    );

    expect(failureOf(removed)).toBeNull();
    // The removal went first, so the update names someone who no longer works requests: refused.
    expect(raced?.status).toBe('rejected');
    expect((raced as PromiseRejectedResult).reason).toBeInstanceOf(Refusal);
    expect(await openWorkOf(f.omar.userId)).toEqual([]);
  });

  it('ends without a deadlock when a reassign to the manager races the removal of that manager', async () => {
    const f = await makeApprovalFixture(t.deps);
    const id = await f.openAt('contract_review', 'approval', f.omar);
    const finish = await stalledRemoval(f, f.mona.userId, 'section_manager');

    const { removed, raced } = await finish(
      Promise.allSettled([reassignRequest(t.deps, f.gc, id, { handlerId: f.mona.userId })]),
    );

    expect(failureOf(removed)).toBeNull();
    expect(raced?.status).toBe('rejected');
    expect((raced as PromiseRejectedResult).reason).toBeInstanceOf(Refusal);
    expect(await handlerOf(id)).toBe(f.omar.userId);
  });
});
