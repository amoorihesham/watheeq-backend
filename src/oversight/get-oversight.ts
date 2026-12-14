import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { type LiveOpenRequest, readLiveRequests } from '../requests/live-requests.ts';
import { findSectionScope } from '../requests/section-set.ts';
import { canViewOversight } from './core/policies.ts';
import {
  type Bucket,
  countClosedInPeriod,
  countLoggedOnBehalfInPeriod,
  findDefaultPeriod,
  findTimeToAcceptBuckets,
} from './queries.ts';

/** The period of the figures that follow one: calendar dates in the tenant's zone, both inclusive. */
export type OversightPeriod = { from?: string; to?: string; bucket?: Bucket };

/** Two years of 365 days and a leap day, both ends counted. */
const MAX_PERIOD_DAYS = 731;

const DAY_MS = 86_400_000;

/** Days from `from` to `to` counting both ends; the dates are `YYYY-MM-DD`, read as UTC days. */
function daysInclusive({ from, to }: { from: string; to: string }) {
  return (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
}

/**
 * The oversight view for `GET /oversight`: the GC's view of the tenant, or a section manager's view
 * of the section they manage now (phase 8), counting the stamped set (`section-set.ts`).
 *
 * The live figures (everything but the period ones) are counted from the visible open and triage
 * sets, whose clock statuses come from the same classifier the `GET /requests` queues use, so each
 * count equals the length of the list that opens it. The period figures (closed, time to accept,
 * logged on behalf) are plain SQL over stored facts, in `queries.ts`, built on the visibility
 * builder like every request read, or on the section set for a section manager.
 * A caller who may not see the view is refused before the period is judged.
 */
export async function getOversight(
  deps: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  { from, to, bucket = 'week' }: OversightPeriod = {},
) {
  const sectionId = await findSectionScope(deps.db, actor);
  if (!canViewOversight(actor.permissions, sectionId)) throw new Refusal('forbidden', 'forbidden');
  const inSection = sectionId !== null;

  const period =
    from !== undefined && to !== undefined
      ? { from, to }
      : await findDefaultPeriod(deps.db, {
          tenantId: actor.tenantId,
          at: deps.now(),
          to: to ?? null,
        });
  const range = { tenantId: actor.tenantId, from: from ?? period.from, to: period.to };
  // Dates are `YYYY-MM-DD`, so comparing the text is comparing the days.
  if (range.from > range.to || daysInclusive(range) > MAX_PERIOD_DAYS) {
    throw new Refusal('invalid', 'validation_failed', {
      errors: [{ field: 'from', code: 'invalid_value' }],
    });
  }

  const [{ open, triage }, closed, buckets, logged] = await Promise.all([
    readLiveRequests(deps, actor, inSection),
    countClosedInPeriod(deps.db, actor, range, inSection),
    findTimeToAcceptBuckets(deps.db, actor, range, bucket, inSection),
    countLoggedOnBehalfInPeriod(deps.db, actor, range, inSection),
  ]);
  const countOpen = (keep: (request: LiveOpenRequest) => boolean) => open.filter(keep).length;

  return {
    scope: inSection ? ('section' as const) : ('tenant' as const),
    sectionId,
    counts: {
      waitingTriage: triage.length,
      triageOverdue: triage.filter((request) => request.status === 'overdue').length,
      open: open.length,
      atRisk: countOpen((request) => request.status === 'at_risk'),
      overdue: countOpen((request) => request.status === 'overdue'),
      pausedOnRequester: countOpen((request) => request.pausedOn === 'requester'),
      pausedOnCourt: countOpen((request) => request.pausedOn === 'court'),
      closedCompleted: closed.completed,
      closedWithdrawn: closed.withdrawn,
    },
    workload: workloadOf(open),
    timeToAccept: buckets.map((row) => ({
      periodStart: row.period_start,
      medianMinutes: row.median_minutes,
      count: row.count,
    })),
    loggedOnBehalf: { total: logged.total, fromActiveAccounts: logged.from_active_accounts },
  };
}

/**
 * One row per handler with at least one open request, ordered by name then ID; an erased handler
 * has no name and goes last. Grouped from the open set itself, so the rows always add up to `open`.
 */
function workloadOf(open: readonly LiveOpenRequest[]) {
  const rows = new Map<
    string,
    {
      handler: { id: string; name: string | null; erased: boolean };
      openNormal: number;
      openUrgent: number;
      atRisk: number;
      overdue: number;
    }
  >();
  for (const request of open) {
    // An open request always has a handler: acceptance sets it and the table checks the pairing.
    if (request.handlerId === null) throw new Error(`Open request ${request.id} has no handler`);
    const row = rows.get(request.handlerId) ?? {
      handler: {
        id: request.handlerId,
        name: request.handlerErased ? null : request.handlerName,
        erased: request.handlerErased,
      },
      openNormal: 0,
      openUrgent: 0,
      atRisk: 0,
      overdue: 0,
    };
    if (request.priority === 'urgent') row.openUrgent += 1;
    else row.openNormal += 1;
    if (request.status === 'at_risk') row.atRisk += 1;
    if (request.status === 'overdue') row.overdue += 1;
    rows.set(request.handlerId, row);
  }
  return [...rows.values()].sort(
    (a, b) =>
      Number(a.handler.name === null) - Number(b.handler.name === null) ||
      compareText(a.handler.name ?? '', b.handler.name ?? '') ||
      compareText(a.handler.id, b.handler.id),
  );
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
