import { lastDayOf } from '../../src/core/calendar/calendar-day.ts';
import type { Db } from '../../src/platform/db/db.ts';

/*
 * Days for tests that only need "some day off", so only this file names the shape of a day.
 */

/** A one-time company holiday, as `POST /calendar/days` and the commands take it. */
export function companyHoliday(startDate: string, lengthDays = 1) {
  return {
    kind: 'holiday' as const,
    label: 'company_day',
    startDate,
    endDate: lastDayOf(startDate, lengthDays),
    hours: null,
  };
}

/** Writes an entry straight to the table, with no command and no event, and returns its ID. */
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
      kind: hours ? 'ramadan' : 'holiday',
      label: hours ? 'ramadan' : 'company_day',
      start_date: startDate,
      end_date: lastDayOf(startDate, lengthDays),
      hours_start: hours?.start ?? null,
      hours_end: hours?.end ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}
