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

  const people = new Map(
    (
      await findPeople(db, actor.tenantId, [
        ...new Set(page.flatMap((row) => (row.actor_id === null ? [] : [row.actor_id]))),
      ])
    ).map((person) => [person.id, person]),
  );
  const actorOf = (id: string | null): PersonRef | null => {
    if (id === null) return null;
    const person = people.get(id);
    if (!person) throw new Error(`Audit actor ${id} is missing`);
    const erased = person.erased_at !== null;
    return { id, name: erased ? null : person.name, erased };
  };

  return {
    items: page.map((row) => ({
      id: row.id,
      action: row.action,
      actor: actorOf(row.actor_id),
      targetType: row.target_type,
      targetId: row.target_id,
      data: row.data,
      at: row.at.toISOString(),
    })),
    nextCursor:
      rows.length > limit && last ? encodeTimeCursor(LIST, { at: last.at, id: last.id }) : null,
  };
}
