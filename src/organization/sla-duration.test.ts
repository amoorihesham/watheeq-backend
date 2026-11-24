import { describe, expect, it } from 'vitest';
import { useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { slaMinutesFor } from './sla-duration.ts';

const t = useTestDeps();

describe('slaMinutesFor', () => {
  it('converts the policy days at the normal day length of 08:00 to 17:00', async () => {
    const acme = await makeTenant(t.deps);
    const db = t.deps.db;
    // FR-1.4 defaults: contract_review is 5 days normal and 2 urgent; a day is 540 minutes.
    expect(await slaMinutesFor(db, acme.tenantId, 'contract_review', 'normal')).toBe(2700);
    expect(await slaMinutesFor(db, acme.tenantId, 'contract_review', 'urgent')).toBe(1080);
  });

  it("follows the tenant's own policy row and working hours", async () => {
    const acme = await makeTenant(t.deps);
    const db = t.deps.db;
    await db
      .updateTable('sla_policies')
      .set({ sla_working_days: 3 })
      .where('tenant_id', '=', acme.tenantId)
      .where('service_type', '=', 'investigation')
      .where('priority', '=', 'urgent')
      .execute();
    await db
      .updateTable('working_calendars')
      .set({ working_start: '08:00', working_end: '16:00' })
      .where('tenant_id', '=', acme.tenantId)
      .execute();

    expect(await slaMinutesFor(db, acme.tenantId, 'investigation', 'urgent')).toBe(3 * 480);
  });
});
