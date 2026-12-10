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
import { addUser, makeTenant } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import { postMessage } from '../../requests/commands/post-message.ts';
import { reassignRequest } from '../../requests/commands/reassign-request.ts';
import { grantRole } from './grant-role.ts';
import { removeRole } from './remove-role.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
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
  const tn = await makeTenant(t.deps);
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
    const tn = await makeTenant(t.deps);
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
    const tn = await makeTenant(t.deps);
    const omar = await addUser(t.deps, tn, 'Omar', 'requester');

    await removeRole(t.deps, gcOf(tn), omar.id, 'handler');

    expect(await rolesOf(omar.id)).toEqual(['requester']);
    expect(await eventsOf(tn, omar.id)).toEqual([]);
  });

  it('waits for a deactivation in progress, then removes the role of the deactivated user (lockUserForRoleChange)', async () => {
    const tn = await makeTenant(t.deps);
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
    const tn = await makeTenant(t.deps);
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
    const tn = await makeTenant(t.deps);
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
    const tn = await makeTenant(t.deps);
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
    const mine = await makeTenant(t.deps);
    const theirs = await makeTenant(t.deps);

    const refusal = await refusalOf(
      removeRole(t.deps, gcOf(mine), theirs.handlerOne.id, 'handler'),
    );

    expect(refusal.kind).toBe('not_found');
    expect(await rolesOf(theirs.handlerOne.id)).toEqual(['handler']);
  });
});

describe('removeRole, the last Tenant-Admin', () => {
  it('409 is_last_tenant_admin when removing the only one, even their own', async () => {
    const tn = await makeTenant(t.deps);

    const refusal = await refusalOf(
      removeRole(t.deps, adminOf(tn), tn.tenantAdmin.id, 'tenant_admin'),
    );

    expect(refusal.code).toBe('is_last_tenant_admin');
    expect(await rolesOf(tn.tenantAdmin.id)).toEqual(['tenant_admin']);
  });

  it('lets a Tenant-Admin remove their own role while another remains', async () => {
    const tn = await makeTenant(t.deps);
    const second = await addUser(t.deps, tn, 'Nora', 'tenant_admin');

    await removeRole(t.deps, adminOf(tn), tn.tenantAdmin.id, 'tenant_admin');

    expect(await rolesOf(tn.tenantAdmin.id)).toEqual([]);
    expect(await rolesOf(second.id)).toEqual(['tenant_admin']);
  });

  it('leaves one of two Tenant-Admins when both are removed at once (FOR UPDATE on the admin grants, remove-role queries)', async () => {
    const tn = await makeTenant(t.deps);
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
