import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../test/support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { seedSection } from '../../test/support/sections.ts';
import { addRequester, addUser, makeTenantWithoutSection } from '../../test/support/tenant.ts';
import { getUser } from './get-user.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let sara: Awaited<ReturnType<typeof addRequester>>;

beforeAll(async () => {
  tenant = await makeTenantWithoutSection(t.deps, {
    name: 'Acme',
    domain: `get-user-${randomUUID()}.sa`,
  });
  sara = await addRequester(t.deps, tenant, 'Sara');
  await t.deps.db
    .updateTable('role_grants')
    .set({ granted_by: tenant.gc.id })
    .where('user_id', '=', sara.id)
    .execute();
});

describe('getUser', () => {
  it.each([
    ['the GC', () => testActor(tenant.tenantId, tenant.gc.id, ['gc'])],
    ['an IT-Admin', () => testActor(tenant.tenantId, tenant.gc.id, ['it_admin'])],
    ['a Tenant-Admin', () => testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin'])],
  ])('lets %s read a user with the roles and who granted them', async (_who, actor) => {
    const user = await getUser(t.deps, actor(), sara.id);

    expect(user).toMatchObject({ id: sara.id, name: 'Sara', erased: false, status: 'active' });
    expect(user.roles.map((r) => r.role)).toEqual(['requester']);
    expect(user.roles[0]?.grantedBy).toMatchObject({ id: tenant.gc.id, erased: false });
  });

  it("gives a member's section in sectionId, and null to one in no section", async () => {
    const actor = testActor(tenant.tenantId, tenant.gc.id, ['gc']);
    const sectionId = await seedSection(t.deps, tenant.tenantId, 'Commercial', {
      handlerIds: [tenant.handlerOne.id],
    });

    expect((await getUser(t.deps, actor, tenant.handlerOne.id)).sectionId).toBe(sectionId);
    expect((await getUser(t.deps, actor, sara.id)).sectionId).toBeNull();
  });

  it('shows deactivatedAt on a deactivated user, and null on an active one', async () => {
    const actor = testActor(tenant.tenantId, tenant.gc.id, ['gc']);
    const gone = await addUser(t.deps, tenant, 'Deactivated', 'handler');
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
      .where('id', '=', gone.id)
      .execute();

    expect(await getUser(t.deps, actor, gone.id)).toMatchObject({
      status: 'deactivated',
      deactivatedAt: DEMO_INSTANT.toISOString(),
    });
    expect((await getUser(t.deps, actor, sara.id)).deactivatedAt).toBeNull();
  });

  it('gives 404 to a handler', async () => {
    const actor = testActor(tenant.tenantId, tenant.handlerOne.id, ['handler']);

    await expect(getUser(t.deps, actor, sara.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('gives 404 for an unknown ID', async () => {
    const actor = testActor(tenant.tenantId, tenant.gc.id, ['gc']);

    await expect(getUser(t.deps, actor, randomUUID())).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('shows an erased user with null name and email and erased true', async () => {
    const gone = await addRequester(t.deps, tenant, 'Gone');
    await t.deps.db
      .updateTable('users')
      .set({ name: null, email: null, password_hash: null, erased_at: DEMO_INSTANT })
      .where('id', '=', gone.id)
      .execute();

    const user = await getUser(t.deps, testActor(tenant.tenantId, tenant.gc.id, ['gc']), gone.id);

    expect(user).toMatchObject({ id: gone.id, name: null, email: null, erased: true });
  });
});
