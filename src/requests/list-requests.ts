import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { getWorkingCalendar } from '../organization/working-calendar.ts';
import type { ServiceType } from '../platform/db/schema.ts';
import { seesDeadlines } from './core/policies.ts';
import { defaultQueue, mayUseQueue, type RequestQueue } from './core/queues.ts';
import { requestClock } from './core/request-clock.ts';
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
 * `at_risk`, `overdue`, and the paused queues are empty until phases 4 and 6 build them.
 */
export async function listRequests(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  query: ListRequestsQuery,
) {
  const queue = query.queue ?? defaultQueue(actor.permissions);
  if (queue && !mayUseQueue(actor.permissions, queue)) throw new Refusal('forbidden', 'forbidden');

  const limit = query.limit ?? DEFAULT_LIMIT;
  const order = queue === 'triage' ? 'deadline' : 'newest';
  const after = query.cursor === undefined ? null : decodeCursor(query.cursor, order);

  if (queue && UNBUILT_QUEUES.has(queue)) return { items: [], nextCursor: null };

  let rows = summaryRows(db, actor);

  const state = queue ? QUEUE_STATES[queue] : undefined;
  if (state) rows = rows.where('requests.state', '=', state);
  if (queue === 'mine') rows = rows.where('requests.requester_id', '=', actor.userId);
  if (queue === 'assigned_to_me') rows = rows.where('requests.handler_id', '=', actor.userId);
  if (query.serviceType) rows = rows.where('requests.service_type', '=', query.serviceType);
  if (query.handlerId) rows = rows.where('requests.handler_id', '=', query.handlerId);

  const calendar = seesDeadlines(actor.permissions)
    ? await getWorkingCalendar(db, actor.tenantId)
    : null;
  const clockOf = (
    row: Pick<Row, 'state' | 'submitted_at' | 'notice_minutes' | 'accepted_at' | 'sla_minutes'>,
  ) =>
    calendar &&
    requestClock(
      {
        state: row.state,
        submittedAt: row.submitted_at,
        noticeMinutes: row.notice_minutes,
        acceptedAt: row.accepted_at,
        slaMinutes: row.sla_minutes,
      },
      calendar,
      now(),
    );

  if (order === 'deadline') {
    const all = (await rows.execute()).map((row) => {
      const clock = clockOf(row);
      // Only legal users reach triage, and a notice clock has no pause, so it always has a deadline.
      if (!clock?.deadlineAt) throw new Error(`Request ${row.id} in triage has no notice deadline`);
      return { row, clock, key: { at: clock.deadlineAt, id: row.id } };
    });
    all.sort((a, b) => compareKeys(a.key, b.key));
    const rest = after ? all.filter((item) => compareKeys(item.key, after) > 0) : all;
    return pageOf(rest, limit, order);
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
  return pageOf(
    newest.map((row) => ({ row, clock: clockOf(row), key: { at: row.submitted_at, id: row.id } })),
    limit,
    order,
  );
}

/** The columns a `RequestSummary` is built from, with the people's names joined in. */
function summaryRows(db: Deps['db'], actor: Actor) {
  return visibleRequests(db, actor)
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

/** The queues that are a plain state filter. */
const QUEUE_STATES: Partial<Record<RequestQueue, Row['state']>> = {
  triage: 'waiting_triage',
  open: 'open',
  closed: 'closed',
  rejected: 'rejected',
};

/** Correct only by being empty until their phase: at risk and overdue (4), paused (6). */
const UNBUILT_QUEUES: ReadonlySet<RequestQueue> = new Set([
  'at_risk',
  'overdue',
  'paused_requester',
  'paused_court',
]);

/** Ascending by instant, then by ID, so two requests with the same instant still have one order. */
function compareKeys(a: Key, b: Key): number {
  return a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** `rest` holds every item after the cursor in order, or at least `limit + 1` of them. */
function pageOf(
  rest: { row: Row; clock: ReturnType<typeof requestClock> | null; key: Key }[],
  limit: number,
  order: Order,
) {
  const page = rest.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(({ row, clock }) => summaryOf(row, clock)),
    nextCursor: rest.length > limit && last ? encodeCursor(order, last.key) : null,
  };
}

/** The contract's `RequestSummary`. */
function summaryOf(row: Row, clock: ReturnType<typeof requestClock> | null) {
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
    clock: clock && {
      kind: clock.kind,
      deadlineAt: clock.deadlineAt?.toISOString() ?? null,
      remainingWorkingMinutes: clock.remainingWorkingMinutes,
      elapsedFraction: clock.elapsedFraction,
      status: clock.status,
      pause: clock.pause,
    },
  };
}

/** The contract's `PersonRef`: an erased person keeps their ID and loses their name. */
function personRef(id: string, name: string | null, erasedAt: Date | null) {
  const erased = erasedAt !== null;
  return { id, name: erased ? null : name, erased };
}

/**
 * The cursor is opaque to the client: base64url of the order it belongs to and the last key.
 * The order is inside it so a cursor from one queue cannot be replayed against another.
 */
function encodeCursor(order: Order, key: Key): string {
  return Buffer.from(JSON.stringify({ o: order, at: key.at.toISOString(), id: key.id })).toString(
    'base64url',
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Reads a cursor this API wrote for the same order; anything else is the field error
 * `cursor: invalid_value`, never a 500 from Postgres reading a bad UUID or date.
 */
function decodeCursor(cursor: string, order: Order): Key {
  const invalid = new Refusal('invalid', 'validation_failed', {
    errors: [{ field: 'cursor', code: 'invalid_value' }],
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalid;
  }
  if (typeof parsed !== 'object' || parsed === null) throw invalid;
  const { o, at, id } = parsed as Record<string, unknown>;
  if (o !== order || typeof at !== 'string' || typeof id !== 'string' || !UUID.test(id)) {
    throw invalid;
  }
  const instant = new Date(at);
  if (Number.isNaN(instant.getTime())) throw invalid;
  return { at: instant, id };
}
