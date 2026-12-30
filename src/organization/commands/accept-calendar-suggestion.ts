import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import type { BuiltInDay } from '../../core/calendar/calendar-day.ts';
import { dateIn } from '../../core/calendar/time-zone.ts';
import { toWeekdays } from '../../core/calendar/working-calendar.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { suggestedEntry } from '../core/built-in-days.ts';
import { leavesNoWork } from '../core/calendar-rules.ts';
import { canManageOrg } from '../core/policies.ts';
import { calendarDayAdded } from '../core/settings-events.ts';
import { findCalendarDays, findWorkingCalendarForUpdate, insertCalendarDay } from '../queries.ts';
import { toCalendarDay } from '../working-calendar.ts';

/**
 * Picks a suggested holiday or Ramadan (FR-1.13): adds the built-in entry with its mark, yearly,
 * from the next date expected today in the tenant's time zone. Every clock reads the calendar
 * live, so deadlines move at once (FR-1.6). Returns the new entry's ID.
 * Refuses 403, then 404 when the tenant already has the entry, which is then no suggestion, then
 * 409 `invalid_transition` when it would leave no work (FR-1.15), since there is no field to name.
 * The calendar row is locked before the entries are read, so of two picks at once the second
 * reads the first and gets 404.
 */
export async function acceptCalendarSuggestion(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  { builtIn }: { builtIn: BuiltInDay },
): Promise<string> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  return db.transaction().execute(async (tx) => {
    const calendar = await findWorkingCalendarForUpdate(tx, actor.tenantId);
    // Every tenant is provisioned with a calendar, so a missing one is a defect, not a refusal.
    if (!calendar) throw new Error(`Tenant ${actor.tenantId} has no working calendar`);
    const rows = await findCalendarDays(tx, actor.tenantId);
    if (rows.some((row) => row.built_in === builtIn)) {
      throw new Refusal('not_found', 'not_found');
    }

    const entry = suggestedEntry(builtIn, dateIn(calendar.time_zone, now()));
    const workDays = toWeekdays(calendar.work_days);
    if (leavesNoWork(workDays, { ...entry, changedYears: [] }, rows.map(toCalendarDay))) {
      throw new Refusal('conflict', 'invalid_transition');
    }
    const id = await insertCalendarDay(tx, actor.tenantId, entry, builtIn);
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...calendarDayAdded({ ...entry, id }),
      },
    );
    return id;
  });
}
