import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { type CalendarDayInput, checkCalendarDay } from '../core/calendar-rules.ts';
import { canManageOrg } from '../core/policies.ts';
import { calendarDayAdded } from '../core/settings-events.ts';
import {
  findOtherRamadanRanges,
  findWorkingCalendarForUpdate,
  insertCalendarDay,
} from '../queries.ts';

/**
 * Adds a holiday or a Ramadan range (FR-1.3), any date, past ones included (Q5): every clock
 * reads the calendar live, so deadlines and the next escalation check move at once (FR-1.6), and
 * an alert already sent stays sent. Returns the new day's ID.
 * Refuses in the order of codebase.md section 5: 403, then the field errors (422).
 * The calendar row is locked before the Ramadan ranges are read, so two overlapping ranges added
 * at once cannot both pass the overlap rule: the second one reads the first and gets 422.
 */
export async function addCalendarDay(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: CalendarDayInput & { label: string },
): Promise<string> {
  if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  return db.transaction().execute(async (tx) => {
    const calendar = await findWorkingCalendarForUpdate(tx, actor.tenantId);
    // Every tenant is provisioned with a calendar, so a missing one is a defect, not a refusal.
    if (!calendar) throw new Error(`Tenant ${actor.tenantId} has no working calendar`);
    const others = (await findOtherRamadanRanges(tx, actor.tenantId, null)).map((row) => ({
      startDate: row.start_date,
      endDate: row.end_date,
    }));
    const errors = checkCalendarDay(input, others);
    if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });

    const day = {
      kind: input.kind,
      label: input.label,
      startDate: input.startDate,
      endDate: input.endDate,
      hours: input.hours,
    };
    const id = await insertCalendarDay(tx, actor.tenantId, day);
    await recordAuditEvent(
      { db: tx, now },
      { tenantId: actor.tenantId, actorId: actor.userId, ...calendarDayAdded({ id, ...day }) },
    );
    return id;
  });
}
