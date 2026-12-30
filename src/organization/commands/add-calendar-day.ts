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
  trimNames,
} from '../core/calendar-rules.ts';
import { canManageOrg } from '../core/policies.ts';
import { calendarDayAdded } from '../core/settings-events.ts';
import { findCalendarDays, findWorkingCalendarForUpdate, insertCalendarDay } from '../queries.ts';
import { toCalendarDay } from '../working-calendar.ts';

/**
 * Adds a holiday or seasonal hours (FR-1.3), any date, past ones included (Q5): every clock
 * reads the calendar live, so deadlines and the next escalation check move at once (FR-1.6), and
 * an alert already sent stays sent. Returns the new entry's ID.
 * Refuses in the order of codebase.md section 5: 403, then the field errors (422), and after them
 * a holiday that would leave no work (FR-1.15).
 * The calendar row is locked before the entries are read, so two seasons that share a day, added
 * at once, cannot both pass the overlap rule: the second one reads the first and gets 422.
 */
export async function addCalendarDay(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: CalendarDayInput,
): Promise<string> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const day = trimNames(input);

  return db.transaction().execute(async (tx) => {
    const calendar = await findWorkingCalendarForUpdate(tx, actor.tenantId);
    // Every tenant is provisioned with a calendar, so a missing one is a defect, not a refusal.
    if (!calendar) throw new Error(`Tenant ${actor.tenantId} has no working calendar`);
    const others = (await findCalendarDays(tx, actor.tenantId)).map(toCalendarDay);
    const errors = checkCalendarDay(day, null, others);
    if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });
    const next = { ...day, builtIn: null, changedYears: [] };
    if (leavesNoWork(toWeekdays(calendar.work_days), next, others)) {
      throw new Refusal('invalid', 'validation_failed', { errors: [NO_WORK_LEFT] });
    }

    const id = await insertCalendarDay(tx, actor.tenantId, day, null);
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...calendarDayAdded({ ...day, id, builtIn: null }),
      },
    );
    return id;
  });
}
