import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { type CalendarDayInput, checkCalendarDay } from '../core/calendar-rules.ts';
import { canManageOrg } from '../core/policies.ts';
import { calendarDayUpdated } from '../core/settings-events.ts';
import {
  findCalendarDay,
  findOtherRamadanRanges,
  findWorkingCalendarForUpdate,
  updateCalendarDayRow,
} from '../queries.ts';
import { toCalendarDayView } from '../settings.ts';

/**
 * Changes a holiday or Ramadan range (FR-1.3) under the rules of `addCalendarDay`; the day does
 * not overlap itself. Another tenant's ID is `not_found`, like an ID that does not exist.
 * Refuses in the order of codebase.md section 5: 404, 403 (both before any lock), then the field
 * errors (422) after the calendar row lock, so the "before" values and the other ranges cannot move.
 */
export async function updateCalendarDay(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: { dayId: string } & CalendarDayInput & { label: string },
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    // A refused caller must not take a lock: look up without one, refuse, then lock and re-read.
    const seen = await findCalendarDay(tx, actor.tenantId, input.dayId);
    if (!seen) throw new Refusal('not_found', 'not_found');
    if (!canManageOrg(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
    const calendar = await findWorkingCalendarForUpdate(tx, actor.tenantId);
    if (!calendar) throw new Error(`Tenant ${actor.tenantId} has no working calendar`);
    const row = await findCalendarDay(tx, actor.tenantId, input.dayId);
    if (!row) throw new Refusal('not_found', 'not_found');

    const others = (await findOtherRamadanRanges(tx, actor.tenantId, row.id)).map((other) => ({
      startDate: other.start_date,
      endDate: other.end_date,
    }));
    const errors = checkCalendarDay(input, others);
    if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });

    const after = {
      id: row.id,
      kind: input.kind,
      label: input.label,
      startDate: input.startDate,
      endDate: input.endDate,
      hours: input.hours,
    };
    await updateCalendarDayRow(tx, actor.tenantId, row.id, after);
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...calendarDayUpdated(toCalendarDayView(row), after),
      },
    );
  });
}
