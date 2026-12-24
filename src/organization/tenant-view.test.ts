import type { KyselyPlugin } from 'kysely';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { addActiveOperator, clearOperators } from '../../test/support/operators.ts';
import { addUser, makeBareTenant, makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import {
  dateOfDay,
  deletionDay,
  endDateOnDay,
  lastReadOnlyDay,
  setEndsOn,
} from '../../test/support/tenant-lifecycle.ts';
import { acceptInvite } from '../auth/commands/accept-invite.ts';
import { fixedNow } from '../platform/time/now.ts';
import { createTenant } from './commands/create-tenant.ts';
import type { DeletionFacts } from './core/deletion-summary.ts';
import { listTenants } from './list-tenants.ts';
import { openSuspension } from './queries.ts';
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

describe('the tenant view lifecycle', () => {
  const TODAY = '2026-11-08';
  const daysFromToday = (days: number) =>
    new Date(Date.parse(TODAY) + days * 86_400_000).toISOString().slice(0, 10);
  const lifecycleOf = async (tenantId: string) => {
    const view = await getTenantView(t.deps, tenantId);
    return (
      view && {
        state: view.state,
        suspendedSince: view.suspendedSince,
        endsOn: view.endsOn,
        readOnlyUntil: view.readOnlyUntil,
        deletesOn: view.deletesOn,
        deletedOn: view.deletedOn,
        backupsExpireOn: view.backupsExpireOn,
      }
    );
  };
  const none = {
    suspendedSince: null,
    endsOn: null,
    readOnlyUntil: null,
    deletesOn: null,
    deletedOn: null,
    backupsExpireOn: null,
  };

  it('shows setting_up and ready with no lifecycle dates', async () => {
    const bare = await makeBareTenant(t.deps, { name: 'Setting Up' });
    const ready = await makeTenant(t.deps);

    expect(await lifecycleOf(bare.tenantId)).toEqual({ state: 'setting_up', ...none });
    expect(await lifecycleOf(ready.tenantId)).toEqual({ state: 'ready', ...none });
  });

  it('shows suspended with the instant the open suspension began, and ready again once it closes', async () => {
    const { tenantId } = await makeTenant(t.deps);
    await openSuspension(t.deps.db, tenantId, DEMO_INSTANT);

    expect(await lifecycleOf(tenantId)).toEqual({
      state: 'suspended',
      ...none,
      suspendedSince: DEMO_INSTANT.toISOString(),
    });

    await t.deps.db
      .updateTable('tenant_suspensions')
      .set({ ended_at: DEMO_INSTANT })
      .where('tenant_id', '=', tenantId)
      .execute();
    expect(await lifecycleOf(tenantId)).toEqual({ state: 'ready', ...none });
  });

  it('shows an end date not yet started as ready, with the dates it will have', async () => {
    const { tenantId } = await makeTenant(t.deps);
    await setEndsOn(t.ownerDb, tenantId, daysFromToday(1));

    expect(await lifecycleOf(tenantId)).toEqual({
      state: 'ready',
      ...none,
      endsOn: daysFromToday(1),
      readOnlyUntil: dateOfDay(daysFromToday(1), lastReadOnlyDay),
      deletesOn: dateOfDay(daysFromToday(1), deletionDay),
    });
  });

  it('shows read_only on day 1 and the last read-only day, and a suspension that is also owed as read_only', async () => {
    const first = await makeTenant(t.deps);
    await setEndsOn(t.ownerDb, first.tenantId, TODAY);
    const last = await makeTenant(t.deps);
    await setEndsOn(t.ownerDb, last.tenantId, endDateOnDay(TODAY, lastReadOnlyDay));
    const both = await makeTenant(t.deps);
    await setEndsOn(t.ownerDb, both.tenantId, TODAY);
    await openSuspension(t.deps.db, both.tenantId, DEMO_INSTANT);

    expect(await lifecycleOf(first.tenantId)).toMatchObject({
      state: 'read_only',
      endsOn: TODAY,
      readOnlyUntil: dateOfDay(TODAY, lastReadOnlyDay),
      deletesOn: dateOfDay(TODAY, deletionDay),
    });
    expect(await lifecycleOf(last.tenantId)).toMatchObject({
      state: 'read_only',
      readOnlyUntil: TODAY,
    });
    expect(await lifecycleOf(both.tenantId)).toMatchObject({
      state: 'read_only',
      suspendedSince: DEMO_INSTANT.toISOString(),
    });
  });

  it('shows deleting from the deletion day, and a tenant ended but not set up as read_only, not setting_up', async () => {
    const due = await makeTenant(t.deps);
    await setEndsOn(t.ownerDb, due.tenantId, endDateOnDay(TODAY, deletionDay));
    const bare = await makeBareTenant(t.deps, { name: 'Ended Bare' });
    await setEndsOn(t.ownerDb, bare.tenantId, TODAY);

    expect(await lifecycleOf(due.tenantId)).toMatchObject({
      state: 'deleting',
      deletesOn: TODAY,
    });
    expect(await getTenantView(t.deps, bare.tenantId)).toMatchObject({
      state: 'read_only',
      setupDays: null,
    });
  });

  it('shows a deleted tombstone as deleted with its dates, whatever else its rows say', async () => {
    const { tenantId } = await makeTenant(t.deps);
    const endsOn = endDateOnDay(TODAY, deletionDay + 1);
    await setEndsOn(t.ownerDb, tenantId, endsOn);
    await openSuspension(t.deps.db, tenantId, DEMO_INSTANT);
    await t.deps.db
      .updateTable('tenants')
      .set({
        deleted_at: new Date('2026-11-07T21:30:00Z'),
        backups_expire_on: daysFromToday(24),
      })
      .where('id', '=', tenantId)
      .execute();

    expect(await lifecycleOf(tenantId)).toEqual({
      state: 'deleted',
      suspendedSince: DEMO_INSTANT.toISOString(),
      endsOn,
      readOnlyUntil: dateOfDay(endsOn, lastReadOnlyDay),
      deletesOn: dateOfDay(endsOn, deletionDay),
      deletedOn: TODAY,
      backupsExpireOn: daysFromToday(24),
    });
  });

  describe('the deletion summary', () => {
    // The contract's examples: an end on 2027-03-01, read on 2 April.
    const ENDS_ON = '2027-03-01';
    const at = (iso: string) => new Date(iso);
    const RETRYING = {
      deletion_attempts: 3,
      deletion_failed_at: at('2027-04-01T21:00:04Z'),
      deletion_next_at: at('2027-04-02T21:00:00Z'),
    };
    const retrying = {
      result: 'failed',
      attempts: 3,
      lastRunAt: '2027-04-01T21:00:04.000Z',
      nextRunAt: '2027-04-02T21:00:00.000Z',
      stopped: false,
    };
    // A stop leaves the retry time of its failure on the row.
    const STOPPED = {
      deletion_attempts: 6,
      deletion_failed_at: at('2027-04-04T21:00:04Z'),
      deletion_next_at: at('2027-04-05T21:00:00Z'),
      deletion_stopped_at: at('2027-04-04T21:00:04Z'),
    };

    async function viewWith(facts: Partial<DeletionFacts>, readAt = '2027-04-02T09:00:00Z') {
      const { tenantId } = await makeTenant(t.deps);
      await setEndsOn(t.ownerDb, tenantId, ENDS_ON);
      await t.ownerDb.updateTable('tenants').set(facts).where('id', '=', tenantId).execute();
      return getTenantView({ ...t.deps, now: fixedNow(at(readAt)) }, tenantId);
    }

    it('is null before any run and while the first run is open', async () => {
      expect((await viewWith({ deletion_attempts: 0 }))?.deletion).toBeNull();
      expect((await viewWith({ deletion_attempts: 1 }))?.deletion).toBeNull();
      // The retry time a failure that could not be recorded leaves behind.
      const unrecorded = { deletion_attempts: 1, deletion_next_at: at('2027-03-31T21:00:00Z') };
      expect((await viewWith(unrecorded))?.deletion).toBeNull();
    });

    it('shows a tenant between retries, and the next run in the past while that retry works', async () => {
      expect(await viewWith(RETRYING)).toMatchObject({ state: 'deleting', deletion: retrying });

      const working = await viewWith({ ...RETRYING, deletion_attempts: 4 }, '2027-04-02T21:00:30Z');
      expect(working?.deletion).toEqual({ ...retrying, attempts: 4 });
    });

    it('shows a stopped deletion with no next run', async () => {
      expect(await viewWith(STOPPED, '2027-04-06T09:00:00Z')).toMatchObject({
        state: 'deleting',
        deletion: {
          result: 'failed',
          attempts: 6,
          lastRunAt: '2027-04-04T21:00:04.000Z',
          nextRunAt: null,
          stopped: true,
        },
      });
    });

    it('shows no next run and no stop once an engineer has cleared the stop', async () => {
      const cleared = { ...STOPPED, deletion_stopped_at: null, deletion_next_at: null };

      expect((await viewWith(cleared))?.deletion).toMatchObject({
        attempts: 6,
        nextRunAt: null,
        stopped: false,
      });
    });

    it('shows a deleted tenant as succeeded, with no next run even from a retry time left on its row', async () => {
      const view = await viewWith({
        deletion_attempts: 2,
        deletion_failed_at: at('2027-03-30T21:00:04Z'),
        deletion_next_at: at('2027-03-31T21:00:00Z'),
        deleted_at: at('2027-03-31T21:00:06Z'),
      });

      expect(view).toMatchObject({
        state: 'deleted',
        deletion: {
          result: 'succeeded',
          attempts: 2,
          lastRunAt: '2027-03-31T21:00:06.000Z',
          nextRunAt: null,
          stopped: false,
        },
      });
    });

    it('is null when no run was counted, whatever failure time the row holds', async () => {
      const uncounted = { deletion_failed_at: at('2027-03-30T21:00:04Z') };

      expect((await viewWith(uncounted))?.deletion).toBeNull();
    });

    it('shows a tenant that failed under the old hourly retry, which has no run records', async () => {
      const view = await viewWith({
        deletion_attempts: 9,
        deletion_failed_at: at('2027-03-31T05:00:00Z'),
        deletion_next_at: at('2027-03-31T06:00:00Z'),
      });

      expect(view?.deletion).toEqual({
        result: 'failed',
        attempts: 9,
        lastRunAt: '2027-03-31T05:00:00.000Z',
        nextRunAt: '2027-03-31T06:00:00.000Z',
        stopped: false,
      });
    });
  });

  it('builds a page in the same number of queries however many tenants it holds', async () => {
    const counted = { queries: 0 };
    // `transformResult` runs once for every query that was executed, not once per compiled query.
    const counter: KyselyPlugin = {
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        counted.queries += 1;
        return result;
      },
    };
    const deps = { ...t.deps, db: t.deps.db.withPlugin(counter) };
    const page = async (limit: number) => {
      counted.queries = 0;
      const { items } = await listTenants(deps, { limit });
      return { queries: counted.queries, tenants: items.length };
    };

    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push((await makeTenant(t.deps)).tenantId);
    await setEndsOn(t.ownerDb, ids[0] ?? '', TODAY);
    await openSuspension(t.deps.db, ids[1] ?? '', DEMO_INSTANT);
    const one = await page(1);
    const five = await page(5);

    expect(one.tenants).toBe(1);
    expect(five.tenants).toBe(5);
    expect(five.queries).toBe(one.queries);
    expect(five.queries).toBe(7);
  });
});
