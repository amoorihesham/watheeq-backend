import type { Deps } from '../../src/deps.ts';
import { removeCalendarDay } from '../../src/organization/commands/remove-calendar-day.ts';
import type { Db } from '../../src/platform/db/db.ts';
import { testActor } from './actors.ts';

/*
 * Days for tests that only need "some day off", so only this file names the shape of a day.
 */

/** A one-time company holiday, as `POST /calendar/days` and the commands take it. */
export function companyHoliday(startDate: string, lengthDays = 1) {
  return {
    kind: 'holiday' as const,
    nameAr: 'إجازة الشركة',
    nameEn: 'Company holiday',
    startDate,
    lengthDays,
    repeats: 'once' as const,
    hours: null,
  };
}

/**
 * Writes a one-time entry of the company's own straight to the table, with no command and no event,
 * and returns its ID. With `hours` it is seasonal hours.
 */
export async function insertDay(
  db: Db,
  tenantId: string,
  day: { startDate: string; lengthDays?: number; hours?: { start: string; end: string } },
): Promise<string> {
  const { startDate, lengthDays = 1, hours } = day;
  const row = await db
    .insertInto('calendar_days')
    .values({
      tenant_id: tenantId,
      kind: hours ? 'seasonal_hours' : 'holiday',
      built_in: null,
      name_ar: hours ? 'ساعات عمل موسمية' : 'إجازة الشركة',
      name_en: hours ? 'Seasonal hours' : 'Company holiday',
      start_date: startDate,
      length_days: lengthDays,
      repeats: 'once',
      hours_start: hours?.start ?? null,
      hours_end: hours?.end ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

/** The ID of the tenant's stored entry with that built-in mark. */
export async function builtInDay(
  db: Db,
  tenantId: string,
  builtIn: 'ramadan' | 'eid_al_fitr' | 'eid_al_adha' | 'founding_day' | 'national_day',
): Promise<string> {
  const row = await db
    .selectFrom('calendar_days')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('built_in', '=', builtIn)
    .executeTakeFirstOrThrow();
  return row.id;
}

/** Removes every built-in entry as the Tenant-Admin, so that all five are suggestions. */
export async function removeBuiltIns(
  deps: Pick<Deps, 'db' | 'now'>,
  tenant: { tenantId: string; tenantAdmin: { id: string } },
): Promise<void> {
  const actor = testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
  const rows = await deps.db
    .selectFrom('calendar_days')
    .select('id')
    .where('tenant_id', '=', tenant.tenantId)
    .where('built_in', 'is not', null)
    .orderBy('id')
    .execute();
  for (const { id } of rows) await removeCalendarDay(deps, actor, { dayId: id });
}
