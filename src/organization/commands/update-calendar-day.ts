import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { toWeekdays } from '../../core/calendar/working-calendar.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import {
  type CalendarDayInput,
  checkCalendarDay,
  leavesNoWork,
  NO_WORK_LEFT,
  splitChangedYears,
  trimNames,
} from '../core/calendar-rules.ts';
import { canManageOrg } from '../core/policies.ts';
import { calendarDayUpdated } from '../core/settings-events.ts';
import {
  deleteChangedYears,
  findCalendarDay,
  findCalendarDays,
  findWorkingCalendarForUpdate,
  updateCalendarDayRow,
} from '../queries.ts';
import { toCalendarDayView } from '../settings.ts';
import { toCalendarDay } from '../working-calendar.ts';

/**
 * Changes a holiday or seasonal hours (FR-1.3) in every year, under the rules of `addCalendarDay`;
 * the entry does not overlap itself, and keeps its built-in mark. A year changed on its own keeps
 * its start date and length, or the edit is refused, also when it would leave that year with another
 * period; one that no longer exists is dropped, and the event names it. Another tenant's ID is
 * `not_found`, like an ID that does not exist.
 * Refuses in the order of codebase.md section 5: 404, 403 (both before any lock), then the field
 * errors (422) after the calendar row lock, so the "before" values and the other entries cannot
 * move; after them, a holiday that would leave no work (FR-1.15).
 */
export async function updateCalendarDay(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: { dayId: string } & CalendarDayInput,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    // A refused caller must not take a lock: look up without one, refuse, then lock and re-read.
    const seen = await findCalendarDay(tx, actor.tenantId, input.dayId);
    if (!seen) throw new Refusal('not_found', 'not_found');
    if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
    const calendar = await findWorkingCalendarForUpdate(tx, actor.tenantId);
    if (!calendar) throw new Error(`Tenant ${actor.tenantId} has no working calendar`);
    const rows = await findCalendarDays(tx, actor.tenantId);
    const row = rows.find((other) => other.id === input.dayId);
    if (!row) throw new Refusal('not_found', 'not_found');

    const day = trimNames(input);
    const others = rows.filter((other) => other.id !== row.id).map(toCalendarDay);
    const stored = toCalendarDay(row);
    const errors = checkCalendarDay(day, row.built_in, others, stored);
    if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });

    const next = { ...day, builtIn: row.built_in, changedYears: stored.changedYears };
    const { kept, dropped } = splitChangedYears(next);
    const workDays = toWeekdays(calendar.work_days);
    if (leavesNoWork(workDays, { ...next, changedYears: kept }, others)) {
      throw new Refusal('invalid', 'validation_failed', { errors: [NO_WORK_LEFT] });
    }
    await updateCalendarDayRow(tx, actor.tenantId, row.id, day);
    if (dropped.length > 0) await deleteChangedYears(tx, actor.tenantId, row.id, dropped);
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...calendarDayUpdated(
          toCalendarDayView(row),
          { ...day, id: row.id, builtIn: row.built_in },
          dropped,
        ),
      },
    );
  });
}
