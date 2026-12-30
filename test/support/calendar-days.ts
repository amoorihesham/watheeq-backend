import type { Deps } from '../../src/deps.ts';
import { acceptCalendarSuggestion } from '../../src/organization/commands/accept-calendar-suggestion.ts';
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

/** Writes one changed year of a yearly entry straight to the table, with no command and no event. */
export async function insertChangedYear(
  db: Db,
  tenantId: string,
  dayId: string,
  change: { repeatYear: number; startDate: string; lengthDays: number },
): Promise<void> {
  await db
    .insertInto('calendar_day_changes')
    .values({
      tenant_id: tenantId,
      calendar_day_id: dayId,
      repeat_year: change.repeatYear,
      start_date: change.startDate,
      length_days: change.lengthDays,
    })
    .execute();
}

type BuiltIn = 'ramadan' | 'eid_al_fitr' | 'eid_al_adha' | 'founding_day' | 'national_day';
type Tenant = { tenantId: string; tenantAdmin: { id: string } };

/**
 * Picks the built-in entry as the Tenant-Admin and returns its ID. The clock of `deps` decides
 * the date it starts on.
 */
export function builtInDay(
  deps: Pick<Deps, 'db' | 'now'>,
  tenant: Tenant,
  builtIn: BuiltIn,
): Promise<string> {
  const actor = testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
  return acceptCalendarSuggestion(deps, actor, { builtIn });
}

/** Picks all five built-in entries, for a test that needs a calendar with every one of them. */
export async function pickBuiltIns(deps: Pick<Deps, 'db' | 'now'>, tenant: Tenant): Promise<void> {
  for (const builtIn of [
    'ramadan',
    'founding_day',
    'eid_al_fitr',
    'eid_al_adha',
    'national_day',
  ] as const) {
    await builtInDay(deps, tenant, builtIn);
  }
}
