import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Db } from '../platform/db/db.ts';
import { decodeTimeCursor, encodeTimeCursor } from '../platform/http/cursor.ts';
import { canReadHistory } from './core/policies.ts';
import { findPeople, findRequestHistory } from './queries.ts';
import type { PersonRef } from './request-detail.ts';
import { visibleRequests } from './visibility.ts';

const DEFAULT_LIMIT = 25;
const LIST = 'history';

/**
 * The `data` keys that hold a person, per action, and the key each is shown under. An event stores
 * IDs only (ADR 0005), so the reply resolves each of these to a `PersonRef` at read time, exactly
 * like `actor`: a handler cannot call GET /users/{id} to name who was assigned (FR-4.9), and an
 * erased person (FR-8.13) shows as erased in every event that ever named them, with no rewrite of
 * the record. An action that stores a person adds its keys here and nowhere else.
 */
const PERSON_KEYS: { readonly [action: string]: { readonly [stored: string]: string } } = {
  'request.accepted': { handlerId: 'handler' },
  'request.reassigned': { fromHandlerId: 'fromHandler', toHandlerId: 'toHandler' },
  'request.logged': { requesterId: 'requester' },
};

type HistoryRow = Awaited<ReturnType<typeof findRequestHistory>>[number];

/** The person IDs an event's `data` holds, read through `PERSON_KEYS`. */
function personIdsIn(row: HistoryRow): string[] {
  const keys = PERSON_KEYS[row.action];
  if (!keys) return [];
  const data = row.data as { [key: string]: unknown };
  return Object.keys(keys).map((stored) => {
    const id = data[stored];
    if (typeof id !== 'string') throw new Error(`Audit event ${row.id} has no ${stored}`);
    return id;
  });
}

/** The event's `data` as the reply shows it: each person key renamed and resolved. */
function dataFor(row: HistoryRow, personRef: (id: string) => PersonRef) {
  const keys = PERSON_KEYS[row.action];
  if (!keys) return row.data;
  return Object.fromEntries(
    Object.entries(row.data as { [key: string]: unknown }).map(([key, value]) => {
      const shown = keys[key];
      return shown === undefined ? [key, value] : [shown, personRef(value as string)];
    }),
  );
}

export type RequestHistoryQuery = { limit?: number; cursor?: string };

/**
 * A request's audit events, oldest first (FR-5.3). The request is found through the visibility
 * builder first (404 for one the caller cannot see), then `canReadHistory` is asked (403 for the
 * requester of this request, even a lawyer), so a request that is hidden never answers 403.
 */
export async function getRequestHistory(
  { db }: { db: Db },
  actor: Actor,
  requestId: string,
  query: RequestHistoryQuery,
) {
  const request = await visibleRequests(db, actor)
    .where('requests.id', '=', requestId)
    .select([
      'requests.requester_id',
      'requests.handler_id',
      'requests.state',
      'requests.stage_key',
    ])
    .executeTakeFirst();
  if (!request) throw new Refusal('not_found', 'not_found');
  const allowed = canReadHistory(actor, {
    requesterId: request.requester_id,
    handlerId: request.handler_id,
    state: request.state,
    stageKey: request.stage_key,
  });
  if (!allowed) throw new Refusal('forbidden', 'forbidden');

  const limit = query.limit ?? DEFAULT_LIMIT;
  const after = query.cursor === undefined ? null : decodeTimeCursor(query.cursor, LIST);
  const rows = await findRequestHistory(db, {
    tenantId: actor.tenantId,
    requestId,
    after,
    limit: limit + 1,
  });
  const page = rows.slice(0, limit);
  const last = page.at(-1);

  // Every person the page names, actors and those inside `data`, in one query.
  const people = new Map(
    (
      await findPeople(db, actor.tenantId, [
        ...new Set(
          page.flatMap((row) => [
            ...(row.actor_id === null ? [] : [row.actor_id]),
            ...personIdsIn(row),
          ]),
        ),
      ])
    ).map((person) => [person.id, person]),
  );
  const personRef = (id: string): PersonRef => {
    const person = people.get(id);
    if (!person) throw new Error(`Audit event names a missing user ${id}`);
    const erased = person.erased_at !== null;
    return { id, name: erased ? null : person.name, erased };
  };

  return {
    items: page.map((row) => ({
      id: row.id,
      action: row.action,
      actor: row.actor_id === null ? null : personRef(row.actor_id),
      targetType: row.target_type,
      targetId: row.target_id,
      data: dataFor(row, personRef),
      at: row.at.toISOString(),
    })),
    nextCursor:
      rows.length > limit && last ? encodeTimeCursor(LIST, { at: last.at, id: last.id }) : null,
  };
}
