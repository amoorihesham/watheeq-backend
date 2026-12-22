import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { addActiveOperator, clearOperators } from '../../test/support/operators.ts';
import { addUser, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { acceptInvite } from '../auth/commands/accept-invite.ts';
import { createTenant } from './commands/create-tenant.ts';
import { getTenantView } from './tenant-view.ts';

const t = useTestDeps();

beforeEach(() => clearOperators(t.ownerUrl));

async function created(name: string, adminEmail: string) {
  const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
  const tenantId = await createTenant(
    t.deps,
    { operatorId: operator.operatorId, role: 'support' },
    { name, adminEmail, adminName: 'Layla Al-Otaibi', domain: null },
  );
  const admin = await t.deps.db
    .selectFrom('users')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .executeTakeFirstOrThrow();
  return { tenantId, adminId: admin.id };
}

const inviteOf = async (tenantId: string) => (await getTenantView(t.deps, tenantId))?.adminInvite;

describe('getTenantView adminInvite', () => {
  it('is null for a tenant made without an operator, whatever Tenant-Admins it has', async () => {
    const seeded = await makeTenant(t.deps);

    expect(await inviteOf(seeded.tenantId)).toBeNull();
  });

  it('is pending for the invited account, accepted after it accepts, and kept when the tenant adds another Tenant-Admin', async () => {
    const { tenantId } = await created('View One', 'admin@view-one.sa');
    expect(await inviteOf(tenantId)).toEqual({ email: 'admin@view-one.sa', state: 'pending' });

    const link = await t.deps.db
      .selectFrom('outbox_emails')
      .select('link_path')
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow();
    const token = new URL(link.link_path ?? '', 'http://x').searchParams.get('token') ?? '';
    await acceptInvite(t.deps, {
      token,
      name: 'Layla Al-Otaibi',
      password: TEST_PASSWORD,
      locale: 'ar',
    });
    expect(await inviteOf(tenantId)).toEqual({ email: 'admin@view-one.sa', state: 'accepted' });

    await addUser(t.deps, { tenantId, domain: 'view-one.sa' }, 'Later', 'tenant_admin');
    expect(await inviteOf(tenantId)).toEqual({ email: 'admin@view-one.sa', state: 'accepted' });
  });

  it('is not replaced by an older Tenant-Admin of the tenant', async () => {
    const { tenantId, adminId } = await created('View Two', 'admin@view-two.sa');
    await t.deps.db
      .updateTable('users')
      .set({ created_at: new Date(DEMO_INSTANT.getTime() + 86_400_000) })
      .where('id', '=', adminId)
      .execute();
    await addUser(t.deps, { tenantId, domain: 'view-two.sa' }, 'Earlier', 'tenant_admin');

    expect(await inviteOf(tenantId)).toEqual({ email: 'admin@view-two.sa', state: 'pending' });
  });

  it('is null once the invited account is erased or deactivated', async () => {
    const erased = await created('View Erased', 'admin@view-erased.sa');
    await t.deps.db
      .updateTable('users')
      .set({ email: null, name: null, password_hash: null, erased_at: DEMO_INSTANT })
      .where('id', '=', erased.adminId)
      .execute();
    expect(await inviteOf(erased.tenantId)).toBeNull();

    const deactivated = await created('View Off', 'admin@view-off.sa');
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
      .where('id', '=', deactivated.adminId)
      .execute();
    expect(await inviteOf(deactivated.tenantId)).toBeNull();
  });
});
