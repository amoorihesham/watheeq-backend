import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { defaultCalendar } from './core/default-calendar.ts';
import { getWorkingCalendar } from './working-calendar.ts';

const t = useTestDeps();

describe('getWorkingCalendar', () => {
  it('reads back the calendar a tenant was provisioned with', async () => {
    const tenant = await makeTenant(t.deps);
    const provisioned = defaultCalendar(DEMO_INSTANT);

    const calendar = await getWorkingCalendar(t.deps.db, tenant.tenantId);

    expect(calendar).toEqual({
      ...provisioned,
      days: provisioned.days.map(({ label: _label, ...day }) => day),
    });
  });

  it('reads only its own tenant', async () => {
    const tenant = await makeTenant(t.deps);
    await makeTenant(t.deps);

    const calendar = await getWorkingCalendar(t.deps.db, tenant.tenantId);

    expect(calendar.days).toHaveLength(defaultCalendar(DEMO_INSTANT).days.length);
  });
});
