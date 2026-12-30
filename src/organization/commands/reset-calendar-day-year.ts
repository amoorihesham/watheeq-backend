import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { expectedPeriod } from '../../core/calendar/calendar-day.ts';
import { toWeekdays, type Weekday } from '../../core/calendar/working-calendar.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import type { Db } from '../../platform/db/db.ts';
import { leavesNoWork, yearCollides, yearExists } from '../core/calendar-rules.ts';
import { canManageOrg } from '../core/policies.ts';
import { calendarDayYearReset } from '../core/settings-events.ts';
import {
  deleteChangedYears,
  findCalendarDays,
  findWorkingCalendar,
  findWorkingCalendarForUpdate,
} from '../queries.ts';
import { toCalendarDayView } from '../settings.ts';
import { toCalendarDay } from '../working-calendar.ts';

/**
 * Puts one year of a yearly entry back on the entry's rule (FR-1.11). A year that is not changed
 * is left alone, with no event. Refuses in the order of codebase.md section 5: 404, then 409
 * `invalid_transition` when the expected dates were taken meanwhile or would leave no work
 * (FR-1.15), then 403, all before any lock; an allowed caller locks the calendar row and has 404
 * and 409 judged again under it.
 */
export async function resetCalendarDayYear(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: { dayId: string; repeatYear: number },
): Promise<void> {
  const { dayId, repeatYear } = input;
  await db.transaction().execute(async (tx) => {
    const seen = await findWorkingCalendar(tx, actor.tenantId);
    if (!seen) throw new Error(`Tenant ${actor.tenantId} has no working calendar`);
    await judgeReset(tx, actor.tenantId, toWeekdays(seen.work_days), dayId, repeatYear);
    if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
    const calendar = await findWorkingCalendarForUpdate(tx, actor.tenantId);
    if (!calendar) throw new Error(`Tenant ${actor.tenantId} has no working calendar`);
    const workDays = toWeekdays(calendar.work_days);
    const judged = await judgeReset(tx, actor.tenantId, workDays, dayId, repeatYear);
    const { row, change, expected } = judged;
    if (!change) return;
    await deleteChangedYears(tx, actor.tenantId, row.id, [repeatYear]);
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...calendarDayYearReset(toCalendarDayView(row), repeatYear, change, {
          startDate: expected.startDate,
          lengthDays: row.length_days,
        }),
      },
    );
  });
}

/** The entry, the year's change if it has one, and the period the rule gives, or the refusal. */
async function judgeReset(
  tx: Db,
  tenantId: string,
  workDays: readonly Weekday[],
  dayId: string,
  repeatYear: number,
) {
  const rows = await findCalendarDays(tx, tenantId);
  const row = rows.find((other) => other.id === dayId);
  if (!row) throw new Refusal('not_found', 'not_found');
  const day = toCalendarDay(row);
  if (!yearExists(day, repeatYear)) throw new Refusal('not_found', 'not_found');
  const change = day.changedYears.find((other) => other.repeatYear === repeatYear);
  const expected = expectedPeriod(day, repeatYear);
  const others = rows.filter((other) => other.id !== row.id).map(toCalendarDay);
  const back = { ...day, changedYears: day.changedYears.filter((other) => other !== change) };
  if (change && (yearCollides(day, expected, others) || leavesNoWork(workDays, back, others))) {
    throw new Refusal('conflict', 'invalid_transition');
  }
  return { row, change, expected };
}
