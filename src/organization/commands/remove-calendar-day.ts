import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { canManageOrg } from '../core/policies.ts';
import { calendarDayRemoved } from '../core/settings-events.ts';
import { deleteCalendarDay, findCalendarDay, findWorkingCalendarForUpdate } from '../queries.ts';
import { toCalendarDayView } from '../settings.ts';

/**
 * Removes a holiday or seasonal hours, a past one too (FR-1.3); every clock recomputes and an
 * alert already sent stays sent. Another tenant's ID is `not_found` (404 before 403, codebase.md
 * section 5). Only an allowed caller locks the calendar row, like every calendar write, and reads
 * the day again under it, so the event holds the values that were really removed.
 */
export async function removeCalendarDay(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: { dayId: string },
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
    await deleteCalendarDay(tx, actor.tenantId, row.id);
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        ...calendarDayRemoved(toCalendarDayView(row)),
      },
    );
  });
}
