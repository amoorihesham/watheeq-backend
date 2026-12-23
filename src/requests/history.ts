import type { Actor } from '../core/actor.ts';
import { toAuditActorKind } from '../core/audit-actor-kind.ts';
import { dataFor, type PersonKeys, personIdsIn } from '../core/audit-event-people.ts';
import { Refusal } from '../core/refusal.ts';
import { findManagerOfStamp } from '../legal-team/section-membership.ts';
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
const PERSON_KEYS: PersonKeys = {
  'request.accepted': { handlerId: 'handler' },
  'request.reassigned': { fromHandlerId: 'fromHandler', toHandlerId: 'toHandler' },
  'request.logged': { requesterId: 'requester' },
  'request.requester_changed': { fromRequesterId: 'fromRequester', toRequesterId: 'toRequester' },
};

type HistoryRow = Awaited<ReturnType<typeof findRequestHistory>>[number];

/**
 * Builds the contract's history item for each event: the actor and every person inside `data`
 * resolved in one query, an erased person shown as erased. The one shaping behind
 * `getRequestHistory` and the tenant export.
 */
export async function historyItems(db: Db, tenantId: string, rows: HistoryRow[]) {
  const people = new Map(
    (
      await findPeople(db, tenantId, [
        ...new Set(
          rows.flatMap((row) => [
            ...(row.actor_id === null ? [] : [row.actor_id]),
            ...personIdsIn(PERSON_KEYS, row),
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
  return rows.map((row) => ({
    id: row.id,
    action: row.action,
    actor: row.actor_id === null ? null : personRef(row.actor_id),
    actorKind: toAuditActorKind(row.actor_kind),
    targetType: row.target_type,
    targetId: row.target_id,
    data: dataFor(PERSON_KEYS, row, personRef),
    at: row.at.toISOString(),
  }));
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
      'requests.section_id',
      'requests.handler_id',
      'requests.state',
      'requests.stage_key',
    ])
    .executeTakeFirst();
  if (!request) throw new Refusal('not_found', 'not_found');
  const allowed = canReadHistory(actor, {
    requesterId: request.requester_id,
    sectionManagerId: await findManagerOfStamp(db, actor.tenantId, request.section_id),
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

  return {
    items: await historyItems(db, actor.tenantId, page),
    nextCursor:
      rows.length > limit && last ? encodeTimeCursor(LIST, { at: last.at, id: last.id }) : null,
  };
}
