import type { KyselyPlugin } from 'kysely';
import { describe, expect, it } from 'vitest';
import { testActor } from '../../test/support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { addActiveOperator } from '../../test/support/operators.ts';
import {
  addUser,
  makeBareTenant,
  makeTenant,
  makeTenantWithoutGc,
} from '../../test/support/tenant.ts';
import { makeInvitedTenant } from '../../test/support/tenant-admin-invite.ts';
import { Refusal } from '../core/refusal.ts';
import { fixedNow } from '../platform/time/now.ts';
import { appointGc } from '../users/commands/appoint-gc.ts';
import { createTenant } from './commands/create-tenant.ts';
import { listTenants } from './list-tenants.ts';
import { insertEmailDomain } from './queries.ts';
import { getTenantView } from './tenant-view.ts';

const t = useTestDeps();
const DAY_MS = 24 * 3_600_000;
const at = (days: number) => new Date(DEMO_INSTANT.getTime() + days * DAY_MS);
const clockAt = (days: number) => ({ ...t.deps, now: fixedNow(at(days)) });

describe('the tenant view', () => {
  it('shows a tenant without a GC as setting up with its age, and ready once it has a domain and a GC', async () => {
    const tenant = await makeBareTenant(clockAt(0), { name: 'Age Tenant' });

    expect(await getTenantView(clockAt(3), tenant.tenantId)).toMatchObject({
      name: 'Age Tenant',
      state: 'setting_up',
      setupDays: 3,
      domains: [],
      createdAt: DEMO_INSTANT.toISOString(),
      userCounts: { prepared: 0, invited: 0, pendingVerification: 0, active: 1, deactivated: 0 },
      adminInvite: null,
    });

    await insertEmailDomain(t.deps.db, tenant.tenantId, 'age-tenant.sa', DEMO_INSTANT);
    expect(await getTenantView(clockAt(3), tenant.tenantId)).toMatchObject({
      state: 'setting_up',
      setupDays: 3,
      domains: ['age-tenant.sa'],
    });

    const gc = await addUser(
      t.deps,
      { tenantId: tenant.tenantId, domain: 'age-tenant.sa' },
      'Gina',
      'requester',
    );
    await appointGc(
      t.deps,
      testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']),
      gc.id,
    );

    expect(await getTenantView(clockAt(3), tenant.tenantId)).toMatchObject({
      state: 'ready',
      setupDays: null,
      userCounts: { active: 2 },
    });
  });

  it('shows the Tenant-Admin invite as pending while invited, with the address and no names', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const tenantId = await createTenant(
      t.deps,
      { operatorId: operator.operatorId, role: 'support' },
      {
        name: 'Invite View',
        adminEmail: 'admin@invite-view.sa',
        adminName: 'Layla Al-Otaibi',
        domain: 'invite-view.sa',
      },
    );

    const view = await getTenantView(t.deps, tenantId);

    expect(view).toMatchObject({
      domains: ['invite-view.sa'],
      userCounts: { invited: 1, active: 0 },
      adminInvite: { email: 'admin@invite-view.sa', state: 'pending' },
    });
    expect(JSON.stringify(view)).not.toContain('Layla');
  });

  it('is null for a tenant that does not exist', async () => {
    expect(await getTenantView(t.deps, '00000000-0000-7000-8000-000000000000')).toBeNull();
  });
});

describe('listTenants', () => {
  it('pages newest first without dropping or repeating a tenant, each with its own counts', async () => {
    const first = await makeBareTenant(clockAt(10), { name: 'Page A' });
    const second = await makeBareTenant(clockAt(11), { name: 'Page B' });
    const third = await makeBareTenant(clockAt(12), { name: 'Page C' });
    await insertEmailDomain(t.deps.db, second.tenantId, 'page-b.sa', DEMO_INSTANT);

    const seen: { id: string; name: string; domains: string[] }[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listTenants(clockAt(12), { limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items);
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor && pages < 100);

    const ids = seen.map((tenant) => tenant.id);
    expect(new Set(ids).size).toBe(ids.length);
    const ours = seen.filter((tenant) => tenant.name.startsWith('Page '));
    expect(ours.map((tenant) => tenant.name)).toEqual(['Page C', 'Page B', 'Page A']);
    expect(ours.map((tenant) => tenant.id)).toEqual([
      third.tenantId,
      second.tenantId,
      first.tenantId,
    ]);
    expect(ours.map((tenant) => tenant.domains)).toEqual([[], ['page-b.sa'], []]);
    expect(pages).toBeGreaterThan(1);
  });

  it('gives each tenant of a page its own user counts, state, and Tenant-Admin invite', async () => {
    const ready = await makeTenant(clockAt(30), { name: 'Mix Ready' });
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
      .where('id', '=', ready.commercialHandler.id)
      .execute();
    const settingUp = await makeTenantWithoutGc(clockAt(31), { name: 'Mix Setting Up' });
    const invited = await makeInvitedTenant(clockAt(32));

    const page = await listTenants(clockAt(32), { limit: 3 });

    expect(page.items.map((tenant) => tenant.id)).toEqual([
      invited.tenantId,
      settingUp.tenantId,
      ready.tenantId,
    ]);
    const [invitedView, settingUpView, readyView] = page.items;
    expect(readyView).toMatchObject({
      state: 'ready',
      userCounts: { prepared: 0, invited: 0, pendingVerification: 0, active: 6, deactivated: 1 },
      adminInvite: null,
    });
    expect(settingUpView).toMatchObject({
      state: 'setting_up',
      userCounts: { prepared: 0, invited: 0, pendingVerification: 0, active: 4, deactivated: 0 },
      adminInvite: null,
    });
    expect(invitedView).toMatchObject({
      state: 'setting_up',
      userCounts: { prepared: 0, invited: 1, pendingVerification: 0, active: 0, deactivated: 0 },
      adminInvite: { email: invited.adminEmail, state: 'pending' },
    });
  });

  it('gives each row of a page its own deletion summary, in the same number of queries', async () => {
    const same = clockAt(35);
    const untouched = await makeBareTenant(same, { name: 'Summary None' });
    const failed = await makeBareTenant(same, { name: 'Summary Failed' });
    const stopped = await makeBareTenant(same, { name: 'Summary Stopped' });
    const failure = {
      ends_on: '2020-01-01',
      deletion_failed_at: at(1),
      deletion_next_at: at(2),
    };
    await t.ownerDb
      .updateTable('tenants')
      .set({ ...failure, deletion_attempts: 2 })
      .where('id', '=', failed.tenantId)
      .execute();
    await t.ownerDb
      .updateTable('tenants')
      .set({ ...failure, deletion_attempts: 6, deletion_stopped_at: at(1) })
      .where('id', '=', stopped.tenantId)
      .execute();
    let queries = 0;
    const counter: KyselyPlugin = {
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        queries += 1;
        return result;
      },
    };

    const page = await listTenants({ ...same, db: same.db.withPlugin(counter) }, { limit: 100 });

    expect(queries).toBe(7);
    const summaryOf = (id: string) => page.items.find((tenant) => tenant.id === id)?.deletion;
    expect(summaryOf(untouched.tenantId)).toBeNull();
    const summary = { result: 'failed', lastRunAt: at(1).toISOString() };
    expect(summaryOf(failed.tenantId)).toEqual({
      ...summary,
      attempts: 2,
      nextRunAt: at(2).toISOString(),
      stopped: false,
    });
    expect(summaryOf(stopped.tenantId)).toEqual({
      ...summary,
      attempts: 6,
      nextRunAt: null,
      stopped: true,
    });
  });

  it('pages tenants created at one instant once each, in descending ID order (guard: the ID in the cursor of findTenantRowsPage)', async () => {
    const same = clockAt(40);
    const made = [
      await makeBareTenant(same, { name: 'Tie A' }),
      await makeBareTenant(same, { name: 'Tie B' }),
      await makeBareTenant(same, { name: 'Tie C' }),
    ];

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const result = await listTenants(same, { limit: 1, ...(cursor ? { cursor } : {}) });
      seen.push(...result.items.map((tenant) => tenant.id));
      cursor = result.nextCursor ?? undefined;
    }

    expect(seen).toEqual(made.map((tenant) => tenant.tenantId).sort((a, b) => b.localeCompare(a)));
  });

  it('refuses a cursor from another list with 422', async () => {
    const error = await listTenants(t.deps, { cursor: 'bm90LWEtY3Vyc29y' }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Refusal);
    expect(error).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
  });
});
