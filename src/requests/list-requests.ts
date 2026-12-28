import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { findManagerOfStamp } from '../legal-team/section-membership.ts';
import { getWorkingCalendar } from '../organization/working-calendar.ts';
import type { ServiceType } from '../platform/db/schema.ts';
import { decodeTimeCursor, encodeTimeCursor } from '../platform/http/cursor.ts';
import { type OpenQuestion, openQuestionOf } from './core/open-question.ts';
import { canApprove, seesDeadlines } from './core/policies.ts';
import { defaultQueue, mayUseQueue, type RequestQueue } from './core/queues.ts';
import { clockStatusOf, requestClock, type StoredPause } from './core/request-clock.ts';
import { findPausesByRequest } from './queries.ts';
import { clockReply, openQuestionReply } from './request-detail.ts';
import { findSectionScope, sectionSetRequests } from './section-set.ts';
import { visibleRequests } from './visibility.ts';

export type ListRequestsQuery = {
  queue?: RequestQueue;
  serviceType?: ServiceType;
  handlerId?: string;
  limit?: number;
  cursor?: string;
};

const DEFAULT_LIMIT = 25;

/**
 * One page of the requests the caller may see, for `GET /requests`. Every list reads through
 * the visibility builder, so a filter can only narrow what the caller may already see.
 *
 * Paging is keyset, not offset: the cursor holds the sort key of the last item shown, and the
 * next page starts strictly after that key. New requests arriving between two pages therefore
 * never push an item onto the next page twice, as `OFFSET 25` would.
 *
 * Two orders, because the deadline is derived, never stored (design.md):
 * - `triage` is ordered by notice deadline, soonest first. The deadline exists only once the
 *   clock engine has run over the live calendar, so the whole visible triage queue is read and
 *   sorted here, and the cursor is `(deadline, id)`. The queue holds only requests nobody has
 *   triaged yet, so it stays small; if it ever reaches thousands, storing the deadline is the
 *   next step, and it needs an ADR.
 * - every other queue is ordered newest first by `(submitted_at, id)`, paged in SQL.
 *
 * - `at_risk` and `overdue` are newest first too, but the status is derived like the deadline, so
 *   the database cannot filter it: the visible open set is read once, `clockStatusOf` classifies
 *   each request, and the app pages what is left with the same `(submitted_at, id)` cursor. If the
 *   open set ever reaches thousands, storing the status is the next step, and it needs an ADR.
 * - the paused queues are a SQL filter on the open pause's kind, a stored fact.
 * - `awaiting_my_approval` is newest first and app-paged too: the database narrows to open requests
 *   in Approval, and `canApprove` keeps the rows, so the list cannot differ from `allowedActions`.
 */
export async function listRequests(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  query: ListRequestsQuery,
) {
  const queue = query.queue ?? defaultQueue(actor.permissions);
  if (queue && !mayUseQueue(actor.permissions, queue)) throw new Refusal('forbidden', 'forbidden');

  // One instant for the filter and for every item's clock, so a request crossing a threshold
  // mid-call cannot be listed as `at_risk` while its item says overdue.
  const at = now();
  const limit = query.limit ?? DEFAULT_LIMIT;
  const order = queue === 'triage' ? 'deadline' : 'newest';
  const after = query.cursor === undefined ? null : decodeTimeCursor(query.cursor, order);

  // A section manager's figure queues hold the section set, which is what their figures count;
  // every other queue, and every other caller, reads what the caller may see (FR-R11, FR-7.2).
  const inSectionSet =
    queue !== null && FIGURE_QUEUES.has(queue) && (await findSectionScope(db, actor)) !== null;
  let rows = summaryRows(inSectionSet ? sectionSetRequests(db, actor) : visibleRequests(db, actor));

  const state = queue ? QUEUE_STATES[queue] : undefined;
  if (state) rows = rows.where('requests.state', '=', state);
  if (queue && DERIVED_QUEUE_STATUSES[queue]) rows = rows.where('requests.state', '=', 'open');
  const pauseKind = queue ? PAUSE_QUEUE_KINDS[queue] : undefined;
  if (pauseKind) {
    // The stored fact, so SQL can filter and page it: an open pause of this kind on an open
    // request. How late the request is does not matter here (Q1): an overdue one stays listed.
    // The same rule is in JS in live-requests.ts (`pausedOn`); both rely on the constraint that a
    // request has at most one open pause.
    rows = rows
      .where('requests.state', '=', 'open')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('clock_pauses')
            .select('clock_pauses.id')
            .whereRef('clock_pauses.tenant_id', '=', 'requests.tenant_id')
            .whereRef('clock_pauses.request_id', '=', 'requests.id')
            .where('clock_pauses.kind', '=', pauseKind)
            .where('clock_pauses.ended_at', 'is', null),
        ),
      );
  }
  if (queue === 'awaiting_my_approval') rows = rows.where('requests.stage_key', '=', 'approval');
  if (queue === 'mine') rows = rows.where('requests.requester_id', '=', actor.userId);
  if (queue === 'assigned_to_me') rows = rows.where('requests.handler_id', '=', actor.userId);
  if (query.serviceType) rows = rows.where('requests.service_type', '=', query.serviceType);
  if (query.handlerId) rows = rows.where('requests.handler_id', '=', query.handlerId);

  const calendar = seesDeadlines(actor.permissions)
    ? await getWorkingCalendar(db, actor.tenantId)
    : null;
  // Filled once per page, below, for the queues that can hold a paused request. Both the clock
  // and `openQuestion` read them.
  let pauses = new Map<string, StoredPause[]>();
  const clockOf = (
    row: Pick<
      Row,
      'id' | 'state' | 'submitted_at' | 'notice_minutes' | 'accepted_at' | 'sla_minutes'
    >,
  ) =>
    calendar &&
    requestClock(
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

  if (order === 'deadline') {
    // The triage queue holds only waiting requests: the notice clock never pauses, and a request
    // that is not open has no open question, so no pauses are loaded here.
    const all = (await rows.execute()).map((row) => {
      const clock = clockOf(row);
      // Only legal users reach triage, and a notice clock has no pause, so it always has a deadline.
      if (!clock?.deadlineAt) throw new Error(`Request ${row.id} in triage has no notice deadline`);
      return { row, clock, openQuestion: null, key: { at: clock.deadlineAt, id: row.id } };
    });
    all.sort((a, b) => compareKeys(a.key, b.key));
    const rest = after ? all.filter((item) => compareKeys(item.key, after) > 0) : all;
    return pageOf(rest, limit, order);
  }

  // The queues the app filters: each says which rows to keep, and all of them share the read,
  // sort, and paging below. The database cannot filter by the derived clock status; the approval
  // queue's rule stays in `canApprove` so it has one copy.
  let filterInApp: ((all: Row[]) => Row[] | Promise<Row[]>) | undefined;
  const status = queue ? DERIVED_QUEUE_STATUSES[queue] : undefined;
  if (status) {
    // Only legal users may ask for these queues, so they see deadlines and have a calendar.
    if (!calendar) throw new Error(`Queue ${queue} was read without a calendar`);
    filterInApp = (all) =>
      all.filter(
        (row) =>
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
          ) === status,
      );
  }
  if (queue === 'awaiting_my_approval') {
    filterInApp = async (all) => {
      // One lookup for each section among the rows, not one for each row.
      const managers = new Map<string | null, string | null>();
      for (const { section_id } of all) {
        if (!managers.has(section_id)) {
          managers.set(section_id, await findManagerOfStamp(db, actor.tenantId, section_id));
        }
      }
      return all.filter((row) =>
        canApprove(actor, {
          requesterId: row.requester_id,
          handlerId: row.handler_id,
          sectionManagerId: managers.get(row.section_id) ?? null,
          state: row.state,
          stageKey: row.stage_key,
        }),
      );
    };
  }
  if (filterInApp) {
    const all = await rows.execute();
    pauses = await findPausesByRequest(
      db,
      actor.tenantId,
      all.map((row) => row.id),
    );
    const matching = (await filterInApp(all)).map((row) => ({
      row,
      clock: clockOf(row),
      openQuestion: openQuestionOf(row.state, pauses.get(row.id) ?? []),
      key: { at: row.submitted_at, id: row.id },
    }));
    matching.sort((a, b) => compareKeys(b.key, a.key));
    return pageOf(
      after ? matching.filter((item) => compareKeys(item.key, after) < 0) : matching,
      limit,
      order,
    );
  }

  if (after) {
    rows = rows.where((eb) =>
      eb(eb.refTuple('requests.submitted_at', 'requests.id'), '<', eb.tuple(after.at, after.id)),
    );
  }
  const newest = await rows
    .orderBy('requests.submitted_at', 'desc')
    .orderBy('requests.id', 'desc')
    .limit(limit + 1)
    .execute();
  // One query for the whole page, not one per row: 20 paused requests must not cost 20 reads.
  // Every caller needs it, the requester included: they see no clock, but their `mine` list is
  // where they learn which requests legal is waiting on them for (`openQuestion`, NFR-10).
  pauses = await findPausesByRequest(
    db,
    actor.tenantId,
    newest.map((row) => row.id),
  );
  return pageOf(
    newest.map((row) => ({
      row,
      clock: clockOf(row),
      openQuestion: openQuestionOf(row.state, pauses.get(row.id) ?? []),
      key: { at: row.submitted_at, id: row.id },
    })),
    limit,
    order,
  );
}

/** The columns a `RequestSummary` is built from, with the people's names joined in. */
function summaryRows(base: ReturnType<typeof visibleRequests>) {
  return base
    .innerJoin('users as requester', (join) =>
      join
        .onRef('requester.tenant_id', '=', 'requests.tenant_id')
        .onRef('requester.id', '=', 'requests.requester_id'),
    )
    .leftJoin('users as handler', (join) =>
      join
        .onRef('handler.tenant_id', '=', 'requests.tenant_id')
        .onRef('handler.id', '=', 'requests.handler_id'),
    )
    .select([
      'requests.id',
      'requests.reference',
      'requests.service_type',
      'requests.stage_key',
      'requests.state',
      'requests.confirmed_priority',
      'requests.confirmed_subject',
      'requests.requester_id',
      'requests.handler_id',
      'requests.section_id',
      'requests.submitted_at',
      'requests.notice_minutes',
      'requests.accepted_at',
      'requests.sla_minutes',
      'requester.name as requester_name',
      'requester.erased_at as requester_erased_at',
      'handler.name as handler_name',
      'handler.erased_at as handler_erased_at',
    ]);
}

type Row = Awaited<ReturnType<ReturnType<typeof summaryRows>['execute']>>[number];

type Key = { at: Date; id: string };
type Order = 'deadline' | 'newest';

/** The queues a figure of `GET /oversight` counts; for a section scope they hold the section set. */
const FIGURE_QUEUES: ReadonlySet<RequestQueue> = new Set([
  'triage',
  'open',
  'at_risk',
  'overdue',
  'paused_requester',
  'paused_court',
  'closed',
]);

/** The queues that are a plain state filter. */
const QUEUE_STATES: Partial<Record<RequestQueue, Row['state']>> = {
  triage: 'waiting_triage',
  open: 'open',
  closed: 'closed',
  rejected: 'rejected',
  awaiting_my_approval: 'open',
};

/** The queues that are an open pause of one kind, a stored fact the database can filter. */
const PAUSE_QUEUE_KINDS: Partial<Record<RequestQueue, 'requester' | 'court'>> = {
  paused_requester: 'requester',
  paused_court: 'court',
};

/** The queues that are a clock status, derived at read time, so the app filters and pages them. */
const DERIVED_QUEUE_STATUSES: Partial<Record<RequestQueue, 'at_risk' | 'overdue'>> = {
  at_risk: 'at_risk',
  overdue: 'overdue',
};

/** Ascending by instant, then by ID, so two requests with the same instant still have one order. */
function compareKeys(a: Key, b: Key): number {
  return a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** `rest` holds every item after the cursor in order, or at least `limit + 1` of them. */
function pageOf(
  rest: {
    row: Row;
    clock: ReturnType<typeof requestClock> | null;
    openQuestion: OpenQuestion | null;
    key: Key;
  }[],
  limit: number,
  order: Order,
) {
  const page = rest.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(({ row, clock, openQuestion }) => summaryOf(row, clock, openQuestion)),
    nextCursor: rest.length > limit && last ? encodeTimeCursor(order, last.key) : null,
  };
}

/** The contract's `RequestSummary`. */
function summaryOf(
  row: Row,
  clock: ReturnType<typeof requestClock> | null,
  openQuestion: OpenQuestion | null,
) {
  return {
    id: row.id,
    reference: row.reference,
    serviceType: row.service_type,
    stageKey: row.stage_key,
    state: row.state,
    priority: row.confirmed_priority,
    subject: row.confirmed_subject,
    requester: personRef(row.requester_id, row.requester_name, row.requester_erased_at),
    handler: row.handler_id
      ? personRef(row.handler_id, row.handler_name, row.handler_erased_at)
      : null,
    submittedAt: row.submitted_at.toISOString(),
    clock: clock && clockReply(clock),
    openQuestion: openQuestionReply(openQuestion),
  };
}

/** The contract's `PersonRef`: an erased person keeps their ID and loses their name. */
function personRef(id: string, name: string | null, erasedAt: Date | null) {
  const erased = erasedAt !== null;
  return { id, name: erased ? null : name, erased };
}
