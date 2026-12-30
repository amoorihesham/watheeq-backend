import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import {
  type HoursRange,
  hasWorkLeft,
  toWeekdays,
  type Weekday,
} from '../../core/calendar/working-calendar.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { checkCalendar } from '../core/calendar-rules.ts';
import { canManageOrg } from '../core/policies.ts';
import { calendarUpdated } from '../core/settings-events.ts';
import {
  findCalendarDays,
  findWorkingCalendarForUpdate,
  updateWorkingCalendar,
} from '../queries.ts';
import { toCalendarDay } from '../working-calendar.ts';

/**
 * Changes the tenant's time zone, work days, and working hours (FR-1.2). Every running clock
 * reads the calendar live, so deadlines and the next escalation check move at once (FR-1.6);
 * nothing is notified.
 * Refuses in the order of codebase.md section 5: 403, then the field errors (422), then writes;
 * taking a work day away is also refused when it would leave no work beside the holidays (FR-1.15),
 * judged on the entries read after the lock.
 * The calendar row is locked `FOR NO KEY UPDATE` before its "before" values are read, so two updates at
 * once write two events that chain: the second one's before equals the first one's after.
 */
export async function updateCalendar(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: { timezone: string; workDays: Weekday[]; workingHours: HoursRange },
): Promise<void> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  const after = {
    timeZone: input.timezone,
    workDays: input.workDays,
    workingHours: input.workingHours,
  };
  const errors = checkCalendar(after);
  if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });

  await db.transaction().execute(async (tx) => {
    const row = await findWorkingCalendarForUpdate(tx, actor.tenantId);
    // Every tenant is provisioned with a calendar, so a missing one is a defect, not a refusal.
    if (!row) throw new Error(`Tenant ${actor.tenantId} has no working calendar`);
    const before = {
      timeZone: row.time_zone,
      workDays: toWeekdays(row.work_days),
      workingHours: { start: row.working_start, end: row.working_end },
    };
    if (before.workDays.some((day) => !after.workDays.includes(day))) {
      const days = (await findCalendarDays(tx, actor.tenantId)).map(toCalendarDay);
      if (!hasWorkLeft({ workDays: after.workDays, days })) {
        throw new Refusal('invalid', 'validation_failed', {
          errors: [{ field: 'workDays', code: 'invalid_value' }],
        });
      }
    }
    await updateWorkingCalendar(tx, actor.tenantId, after, now());
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...calendarUpdated(actor.tenantId, before, after),
      },
    );
  });
}
