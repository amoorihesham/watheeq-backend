import type { Actor } from '../core/actor.ts';
import type { WorkingCalendar } from '../core/calendar/working-calendar.ts';
import type { ClockStatus } from '../core/clock-engine/clock.ts';
import type { Deps } from '../deps.ts';
import { getWorkingCalendar } from '../organization/working-calendar.ts';
import type { Priority } from '../platform/db/schema.ts';
import { clockStatusOf } from './core/request-clock.ts';
import { findPausesByRequest } from './queries.ts';
import { scopedRequests } from './section-set.ts';

/** One visible open request, reduced to what the oversight figures count. */
export type LiveOpenRequest = {
  id: string;
  handlerId: string | null;
  handlerName: string | null;
  handlerErased: boolean;
  priority: Priority;
  status: ClockStatus | null;
  /** The kind of the open pause, or null when the request is running. */
  pausedOn: 'requester' | 'court' | null;
};

/** One visible waiting-triage request: only its notice clock matters to a figure. */
export type LiveTriageRequest = { id: string; status: ClockStatus | null };

/**
 * The requests of the caller's oversight scope that are still live (the visibility builder, or the
 * section set for a section manager), each with its clock status derived by `clockStatusOf`, the
 * same function `GET /requests` filters the `at_risk`, `overdue`, and `triage` lists with. The
 * figures of `GET /oversight` count this set, so a figure and the list behind it read the same
 * rows through the same base query and cannot drift.
 *
 * `inSection` reads the section set instead (the caller manages a section, `findSectionScope`);
 * a request waiting for triage is never stamped, so `triage` is then empty.
 *
 * The caller must hold the permissions to see deadlines; oversight checks `oversight.tenant`
 * first, and the GC holds it. A status is null only when the request itself has no clock.
 */
export async function readLiveRequests(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  inSection = false,
): Promise<{ open: LiveOpenRequest[]; triage: LiveTriageRequest[] }> {
  const calendar = await getWorkingCalendar(db, actor.tenantId);
  const at = now();

  const rows = await scopedRequests(db, actor, inSection)
    .leftJoin('users as handler', (join) =>
      join
        .onRef('handler.tenant_id', '=', 'requests.tenant_id')
        .onRef('handler.id', '=', 'requests.handler_id'),
    )
    .select([
      'requests.id',
      'requests.state',
      'requests.confirmed_priority',
      'requests.handler_id',
      'requests.submitted_at',
      'requests.notice_minutes',
      'requests.accepted_at',
      'requests.sla_minutes',
      'handler.name as handler_name',
      'handler.erased_at as handler_erased_at',
    ])
    .where('requests.state', 'in', ['open', 'waiting_triage'])
    .execute();

  // The notice clock never pauses, so only open requests have pauses to load.
  const openIds = rows.filter((row) => row.state === 'open').map((row) => row.id);
  const pauses = await findPausesByRequest(db, actor.tenantId, openIds);

  const statusOf = (row: (typeof rows)[number], calendar: WorkingCalendar) =>
    clockStatusOf(
      {
        state: row.state,
        submittedAt: row.submitted_at,
        noticeMinutes: row.notice_minutes,
        acceptedAt: row.accepted_at,
        slaMinutes: row.sla_minutes,
        pauses: pauses.get(row.id) ?? [],
      },
      calendar,
      at,
    );

  const open: LiveOpenRequest[] = [];
  const triage: LiveTriageRequest[] = [];
  for (const row of rows) {
    const status = statusOf(row, calendar);
    if (row.state === 'waiting_triage') {
      triage.push({ id: row.id, status });
      continue;
    }
    open.push({
      id: row.id,
      handlerId: row.handler_id,
      handlerName: row.handler_name,
      handlerErased: row.handler_erased_at !== null,
      priority: row.confirmed_priority,
      status,
      // The same rule as the `EXISTS` on `clock_pauses` in list-requests.ts (the paused queues);
      // both rely on there being at most one open pause per request.
      pausedOn: (pauses.get(row.id) ?? []).find((pause) => pause.endedAt === null)?.kind ?? null,
    });
  }
  return { open, triage };
}
