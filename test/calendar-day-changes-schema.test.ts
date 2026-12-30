import { beforeAll, describe, expect, it } from 'vitest';
import { insertDay } from './support/calendar-days.ts';
import { useTestDeps } from './support/deps.ts';
import { makeTenant } from './support/tenant.ts';

/**
 * The rules of a changed year the database itself enforces (migration 0050, T7), proven against a
 * real Postgres: each must hold even when application code gets it wrong.
 */

const t = useTestDeps();

let tenantId: string;
let dayId: string;
let otherDayId: string;

beforeAll(async () => {
  tenantId = (await makeTenant(t.deps)).tenantId;
  const other = await makeTenant(t.deps);
  dayId = await insertDay(t.deps.db, tenantId, { startDate: '2027-03-09' });
  otherDayId = await insertDay(t.deps.db, other.tenantId, { startDate: '2027-03-09' });
});

type Change = { day?: string; repeatYear: number; startDate?: string; lengthDays?: number };

function addChange({ day, repeatYear, startDate = '2027-03-10', lengthDays = 4 }: Change) {
  return t.deps.db
    .insertInto('calendar_day_changes')
    .values({
      tenant_id: tenantId,
      calendar_day_id: day ?? dayId,
      repeat_year: repeatYear,
      start_date: startDate,
      length_days: lengthDays,
    })
    .execute();
}

const check = (constraint: string) => ({
  code: '23514',
  constraint: `calendar_day_changes_${constraint}`,
});
const NO_ENTRY = { code: '23503', constraint: 'calendar_day_changes_entry' };

describe('calendar_day_changes', () => {
  it('holds one change for each entry and year', async () => {
    await addChange({ repeatYear: 1448 });

    await expect(addChange({ repeatYear: 1448, startDate: '2027-03-11' })).rejects.toMatchObject({
      code: '23505',
      constraint: 'calendar_day_changes_pkey',
    });
  });

  it('refuses a change of no entry of this tenant', async () => {
    const unknown = '01933b71-0000-7000-8000-00000000dead';

    await expect(addChange({ day: unknown, repeatYear: 1449 })).rejects.toMatchObject(NO_ENTRY);
    await expect(addChange({ day: otherDayId, repeatYear: 1449 })).rejects.toMatchObject(NO_ENTRY);
  });

  it.each([
    ['a year of 1388', { repeatYear: 1388 }, 'repeat_year'],
    ['a year of 2201', { repeatYear: 2201 }, 'repeat_year'],
    ['a start on 1969-12-31', { repeatYear: 1450, startDate: '1969-12-31' }, 'start_date'],
    ['a start on 2201-01-01', { repeatYear: 1450, startDate: '2201-01-01' }, 'start_date'],
    ['a length of 0', { repeatYear: 1450, lengthDays: 0 }, 'length'],
    ['a length of 84,372', { repeatYear: 1450, lengthDays: 84_372 }, 'length'],
  ])('refuses %s', async (_name, change, constraint) => {
    await expect(addChange(change)).rejects.toMatchObject(check(constraint));
  });

  it('accepts the first and last value of each range', async () => {
    await addChange({ repeatYear: 1389, startDate: '1970-01-01', lengthDays: 1 });
    await addChange({ repeatYear: 2200, startDate: '2200-12-31', lengthDays: 84_371 });
  });

  it('refuses to delete an entry that still has a change', async () => {
    const changed = await insertDay(t.deps.db, tenantId, { startDate: '2027-05-10' });
    await addChange({ day: changed, repeatYear: 2028, startDate: '2028-05-11' });

    await expect(
      t.deps.db.deleteFrom('calendar_days').where('id', '=', changed).execute(),
    ).rejects.toMatchObject(NO_ENTRY);
  });
});
