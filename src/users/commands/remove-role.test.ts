import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import { addUser, makeTenant } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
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

async function lockWaiters() {
  const { rows } = await sql<{ waiting: number }>`
    select count(*)::int as waiting from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock'
  `.execute(t.deps.db);
  return rows[0]?.waiting ?? 0;
}
