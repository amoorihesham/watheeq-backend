import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import { makeApprovalFixture } from '../../../test/support/section-approval.ts';
import { addUser, makeTenantWithoutSection, TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { login } from '../../auth/commands/login.ts';
import { Refusal } from '../../core/refusal.ts';
import { clearUserRow, lockUserForStatusChange } from '../queries.ts';
import { deactivateUser } from './deactivate-user.ts';
import { inviteUser } from './invite-user.ts';
import { reactivateUser } from './reactivate-user.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenantWithoutSection>>;
const gcOf = (tn: Tenant) => testActor(tn.tenantId, tn.gc.id, ['gc']);
const itAdminOf = (tn: Tenant) => testActor(tn.tenantId, tn.itAdmin.id, ['it_admin']);
const adminOf = (tn: Tenant) => testActor(tn.tenantId, tn.tenantAdmin.id, ['tenant_admin']);
const handlerOf = (tn: Tenant) => testActor(tn.tenantId, tn.handlerOne.id, ['handler']);

const refusalOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
};

const userRow = (id: string) =>
  t.deps.db
    .selectFrom('users')
    .select(['status', 'name', 'email', 'deactivated_at', 'erased_at'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const eventsOf = (userId: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['action', 'actor_id', 'target_type', 'data'])
    .where('target_id', '=', userId)
    .where('action', '=', 'user.reactivated')
    .execute();

const rolesOf = async (userId: string) =>
  (await t.deps.db.selectFrom('role_grants').select('role').where('user_id', '=', userId).execute())
    .map((r) => r.role)
    .sort();

describe('reactivateUser', () => {
  it('lets the user log in again with the same roles, and records who reactivated them', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const sara = await addUser(t.deps, tn, `Sara${randomUUID().slice(0, 6)}`, 'handler');
    await deactivateUser(t.deps, itAdminOf(tn), sara.id);
    const loginAs = () =>
      login(t.deps, { email: sara.email, password: TEST_PASSWORD, ip: '10.0.0.1' });
    expect((await refusalOf(loginAs())).code).toBe('invalid_credentials');

    await reactivateUser(t.deps, adminOf(tn), sara.id);

    expect(await userRow(sara.id)).toMatchObject({
      status: 'active',
      deactivated_at: null,
      erased_at: null,
      email: sara.email,
    });
    expect(await rolesOf(sara.id)).toEqual(['handler']);
    expect((await loginAs()).userId).toBe(sara.id);
    expect(await eventsOf(sara.id)).toEqual([
      {
        action: 'user.reactivated',
        actor_id: tn.tenantAdmin.id,
        target_type: 'user',
        data: { userId: sara.id },
      },
    ]);
  });

  it('gives back no section and no requests', async () => {
    const f = await makeApprovalFixture(t.deps);
    const waiting = await f.openAt('contract_review', 'approval', f.omar);
    await deactivateUser(t.deps, f.admin, f.omar.userId);
    await deactivateUser(t.deps, f.admin, f.mona.userId);

    await reactivateUser(t.deps, f.admin, f.omar.userId);
    await reactivateUser(t.deps, f.admin, f.mona.userId);

    const members = await t.deps.db
      .selectFrom('section_members')
      .select('user_id')
      .where('user_id', 'in', [f.omar.userId, f.mona.userId])
      .execute();
    expect(members).toEqual([]);
    expect((await f.requestRow(waiting)).handler_id).toBe(f.gc.userId);
  });

  it('is a no-op for a user who is not deactivated: nothing changed, no event', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const omar = await addUser(t.deps, tn, `Omar${randomUUID().slice(0, 6)}`, 'handler');
    const before = await userRow(omar.id);

    await reactivateUser(t.deps, itAdminOf(tn), omar.id);

    expect(await userRow(omar.id)).toEqual(before);
    expect(await eventsOf(omar.id)).toEqual([]);
  });

  it('may be done by an IT-Admin', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const lama = await addUser(t.deps, tn, `Lama${randomUUID().slice(0, 6)}`, 'requester');
    await deactivateUser(t.deps, adminOf(tn), lama.id);

    await reactivateUser(t.deps, itAdminOf(tn), lama.id);

    expect((await userRow(lama.id)).status).toBe('active');
    expect((await eventsOf(lama.id))[0]?.actor_id).toBe(tn.itAdmin.id);
  });

  it('answers 403 for a handler and for the GC, before anything is read', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const lama = await addUser(t.deps, tn, `Lama${randomUUID().slice(0, 6)}`, 'requester');
    await deactivateUser(t.deps, adminOf(tn), lama.id);

    const asHandler = await refusalOf(reactivateUser(t.deps, handlerOf(tn), lama.id));
    const asGc = await refusalOf(reactivateUser(t.deps, gcOf(tn), randomUUID()));

    expect([asHandler.kind, asHandler.code]).toEqual(['forbidden', 'forbidden']);
    expect(asGc.code).toBe('forbidden');
    expect((await userRow(lama.id)).status).toBe('deactivated');
  });

  it('answers 404 for another tenant, and for an unknown user', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const other = await makeTenantWithoutSection(t.deps);
    const lama = await addUser(t.deps, other, `Lama${randomUUID().slice(0, 6)}`, 'requester');
    await deactivateUser(t.deps, adminOf(other), lama.id);

    const theirs = await refusalOf(reactivateUser(t.deps, itAdminOf(tn), lama.id));
    const unknown = await refusalOf(reactivateUser(t.deps, itAdminOf(tn), randomUUID()));

    expect([theirs.code, unknown.code]).toEqual(['not_found', 'not_found']);
    expect((await userRow(lama.id)).status).toBe('deactivated');
  });

  it('answers 409 invalid_transition for a user cleared at deactivation', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const email = `invited-${randomUUID()}@${tn.domain}`;
    const id = await inviteUser(t.deps, gcOf(tn), {
      email,
      name: 'Lina Invited',
      roles: ['handler'],
    });
    await deactivateUser(t.deps, itAdminOf(tn), id);

    const refusal = await refusalOf(reactivateUser(t.deps, itAdminOf(tn), id));

    expect([refusal.kind, refusal.code]).toEqual(['conflict', 'invalid_transition']);
    expect(await userRow(id)).toMatchObject({ status: 'deactivated', email: null });
    expect(await eventsOf(id)).toEqual([]);
  });

  it('a reactivation that waited for an erasure finds the user erased and refuses (reactivate-user.ts lockUserForStatusChange)', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const lama = await addUser(t.deps, tn, `Lama${randomUUID().slice(0, 6)}`, 'requester');
    await deactivateUser(t.deps, adminOf(tn), lama.id);

    // The erasure holds the user row and has cleared it, not yet committed.
    const held = await heldOpen(t.deps.db, async (tx) => {
      await lockUserForStatusChange(tx, tn.tenantId, lama.id);
      await clearUserRow(tx, tn.tenantId, lama.id, t.deps.now());
    });
    const racing = reactivateUser(t.deps, itAdminOf(tn), lama.id).then(
      () => null,
      (e: unknown) => e,
    );
    const where = await blockedOrSettled(t.deps.db, 1, racing);
    held.release();
    await held.done;
    const outcome = await racing;

    expect(where).toBe('blocked');
    expect((outcome as Refusal).code).toBe('invalid_transition');
    expect(await userRow(lama.id)).toMatchObject({ status: 'deactivated', email: null });
  });
});
