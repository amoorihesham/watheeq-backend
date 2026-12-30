import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../test/support/actors.ts';
import { insertDay } from '../../test/support/calendar-days.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { fixedNow } from '../platform/time/now.ts';
import { addEmailDomain } from './commands/add-email-domain.ts';
import { updateSlaPolicy } from './commands/update-sla-policy.ts';
import { listCalendarDays, listEmailDomains, listSlaPolicies } from './settings.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let other: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `list-domains-${randomUUID()}.sa` });
  other = await makeTenant(t.deps, { domain: `list-domains-other-${randomUUID()}.sa` });
});

describe('listEmailDomains', () => {
  it("lists the tenant's domains, oldest first, and never another tenant's", async () => {
    const admin = testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
    const second = `second-${randomUUID()}.sa`;
    const id = await addEmailDomain(t.deps, admin, { domain: second });

    const { items } = await listEmailDomains(t.deps, admin);

    expect(items.map((item) => item.domain)).toEqual([tenant.domain, second]);
    expect(items[1]).toEqual({ id, domain: second, createdAt: t.deps.now().toISOString() });
    expect(items.map((item) => item.domain)).not.toContain(other.domain);
  });

  it('lists for the IT-Admin and refuses a GC and a handler', async () => {
    const itAdmin = testActor(tenant.tenantId, tenant.tenantAdmin.id, ['it_admin']);
    expect((await listEmailDomains(t.deps, itAdmin)).items.length).toBeGreaterThan(0);

    for (const [role, userId] of [
      ['gc', tenant.gc.id],
      ['handler', tenant.handlerOne.id],
    ] as const) {
      await expect(
        listEmailDomains(t.deps, testActor(tenant.tenantId, userId, [role])),
      ).rejects.toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    }
  });
});

describe('listSlaPolicies', () => {
  it("shows the tenant's own durations, not another tenant's", async () => {
    const gc = testActor(tenant.tenantId, tenant.gc.id, ['gc']);
    await updateSlaPolicy(t.deps, gc, {
      serviceType: 'litigation_case',
      priority: 'urgent',
      slaWorkingDays: 11,
      noticeWorkingHours: 3,
    });

    const own = (await listSlaPolicies(t.deps, gc)).items.at(-1);
    const theirs = (
      await listSlaPolicies(t.deps, testActor(other.tenantId, other.gc.id, ['gc']))
    ).items.at(-1);

    expect(own).toEqual({
      serviceType: 'litigation_case',
      priority: 'urgent',
      slaWorkingDays: 11,
      noticeWorkingHours: 3,
      updatedAt: t.deps.now().toISOString(),
    });
    expect(theirs).toMatchObject({ slaWorkingDays: 5, noticeWorkingHours: 2 });
  });
});

describe('listCalendarDays', () => {
  // Guard: the tenant's time zone behind the default year, in settings.ts. 22:00 UTC on
  // 31 December 2026 is already 2027 in Riyadh and still 2026 in London.
  it.each([
    ['Asia/Riyadh', '2027-03-01'],
    ['Europe/London', '2026-03-01'],
  ])(
    "lists the current year of the tenant's zone, %s, when no year is asked",
    async (zone, start) => {
      const own = await makeTenant(t.deps);
      await t.deps.db
        .updateTable('working_calendars')
        .set({ time_zone: zone })
        .where('tenant_id', '=', own.tenantId)
        .execute();
      await insertDay(t.deps.db, own.tenantId, { startDate: '2026-03-01' });
      await insertDay(t.deps.db, own.tenantId, { startDate: '2027-03-01' });
      const deps = { ...t.deps, now: fixedNow(new Date('2026-12-31T22:00:00Z')) };
      const admin = testActor(own.tenantId, own.tenantAdmin.id, ['tenant_admin']);

      const { items } = await listCalendarDays(deps, admin, {});

      expect(items.map((item) => item.startDate)).toEqual([start]);
    },
  );
});
