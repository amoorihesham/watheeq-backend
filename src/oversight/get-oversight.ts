import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { type LiveOpenRequest, readLiveRequests } from '../requests/live-requests.ts';
import { canViewTenantOversight } from './core/policies.ts';

/**
 * The GC's view of the tenant, for `GET /oversight`, GC scope only for now (phase 6).
 *
 * The live figures (everything but the period ones) are counted from the visible open and triage
 * sets, whose clock statuses come from the same classifier the `GET /requests` queues use, so each
 * count equals the length of the list that opens it. The period figures are the SQL half, T10.
 */
export async function getOversight(deps: Pick<Deps, 'db' | 'now'>, actor: Actor) {
  if (!canViewTenantOversight(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  const { open, triage } = await readLiveRequests(deps, actor);
  const countOpen = (keep: (request: LiveOpenRequest) => boolean) => open.filter(keep).length;

  return {
    scope: 'tenant' as const,
    sectionId: null,
    counts: {
      waitingTriage: triage.length,
      triageOverdue: triage.filter((request) => request.status === 'overdue').length,
      open: open.length,
      atRisk: countOpen((request) => request.status === 'at_risk'),
      overdue: countOpen((request) => request.status === 'overdue'),
      pausedOnRequester: countOpen((request) => request.pausedOn === 'requester'),
      pausedOnCourt: countOpen((request) => request.pausedOn === 'court'),
      // TODO(T10): period figure, by closing date; T10 replaces this placeholder with the SQL count.
      closedCompleted: 0,
      // TODO(T10): period figure, by closing date; T10 replaces this placeholder with the SQL count.
      closedWithdrawn: 0,
    },
    workload: workloadOf(open),
    // TODO(T10): period figure; T10 replaces this placeholder with one item per bucket.
    timeToAccept: [],
    // TODO(T10): period figure; T10 replaces this placeholder with the SQL counts.
    loggedOnBehalf: { total: 0, fromActiveAccounts: 0 },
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
