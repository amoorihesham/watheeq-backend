import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { lastDayOf, lengthInDays, periodInYear } from '../../core/calendar/calendar-day.ts';
import { toWeekdays } from '../../core/calendar/working-calendar.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import {
  checkChangedYear,
  leavesNoWork,
  NO_WORK_LEFT,
  yearExists,
} from '../core/calendar-rules.ts';
import { canManageOrg } from '../core/policies.ts';
import { calendarDayYearChanged } from '../core/settings-events.ts';
import {
  findCalendarDay,
  findCalendarDays,
  findWorkingCalendarForUpdate,
  upsertChangedYear,
} from '../queries.ts';
import { toCalendarDayView } from '../settings.ts';
import { toCalendarDay } from '../working-calendar.ts';

/**
 * Gives one year of a yearly entry its own start date and length (FR-1.11), replacing what the
 * year had; every other year stays. Another tenant's ID is `not_found`, like an entry without
 * that year. Refuses in the order of codebase.md section 5: 404, 403 (both before any lock), then
 * the field errors (422) after the calendar row lock, so the neighbouring years and the other
 * entries cannot move; after them, a holiday that would leave no work (FR-1.15).
 */
export async function changeCalendarDayYear(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: { dayId: string; repeatYear: number; startDate: string; lengthDays: number },
): Promise<void> {
  const { dayId, repeatYear, startDate, lengthDays } = input;
  await db.transaction().execute(async (tx) => {
    // A refused caller must not take a lock: look up without one, refuse, then lock and re-read.
    const seen = await findCalendarDay(tx, actor.tenantId, dayId);
    if (!seen || !yearExists(toCalendarDay(seen), repeatYear)) {
      throw new Refusal('not_found', 'not_found');
    }
    if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
    const calendar = await findWorkingCalendarForUpdate(tx, actor.tenantId);
    if (!calendar) throw new Error(`Tenant ${actor.tenantId} has no working calendar`);
    const rows = await findCalendarDays(tx, actor.tenantId);
    const row = rows.find((other) => other.id === dayId);
    if (!row) throw new Refusal('not_found', 'not_found');
    const day = toCalendarDay(row);
    const before = yearExists(day, repeatYear) ? periodInYear(day, repeatYear) : null;
    if (!before) throw new Refusal('not_found', 'not_found');

    const period = {
      repeatYear,
      startDate,
      endDate: lastDayOf(startDate, lengthDays),
      changed: true,
    };
    const others = rows.filter((other) => other.id !== row.id).map(toCalendarDay);
    const errors = checkChangedYear(day, period, others);
    if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });
    const changedYears = [
      ...day.changedYears.filter((other) => other.repeatYear !== repeatYear),
      { repeatYear, startDate, lengthDays },
    ];
    if (leavesNoWork(toWeekdays(calendar.work_days), { ...day, changedYears }, others)) {
      throw new Refusal('invalid', 'validation_failed', { errors: [NO_WORK_LEFT] });
    }

    await upsertChangedYear(tx, actor.tenantId, row.id, { repeatYear, startDate, lengthDays });
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...calendarDayYearChanged(
          toCalendarDayView(row),
          repeatYear,
          {
            startDate: before.startDate,
            lengthDays: lengthInDays(before.startDate, before.endDate),
          },
          { startDate, lengthDays },
        ),
      },
    );
  });
}
