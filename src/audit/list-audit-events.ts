import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { decodeTimeCursor, encodeTimeCursor } from '../platform/http/cursor.ts';
import { findPeople, findTenantAuditEvents } from './queries.ts';

const DEFAULT_LIMIT = 25;
const LIST = 'audit-events';

/**
 * The `data` keys that hold a person, per action, and the key each is shown under; the same idea
 * as `PERSON_KEYS` in `requests/history.ts`, for the tenant-level codes. An event stores IDs only
 * (ADR 0005), so a person is resolved here at read time and an erased person shows as erased in
 * every event that named them. A code that stores a person adds its keys here and nowhere else.
 */
const PERSON_KEYS: { readonly [action: string]: { readonly [stored: string]: string } } = {
  'user.invited': { userId: 'user' },
  'role.granted': { userId: 'user' },
  'role.removed': { userId: 'user' },
  'gc.appointed': { userId: 'user' },
};

type PersonRef = { id: string; name: string | null; erased: boolean };
type EventRow = Awaited<ReturnType<typeof findTenantAuditEvents>>[number];

/** The person IDs an event's `data` holds, read through `PERSON_KEYS`. */
function personIdsIn(row: EventRow): string[] {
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
function dataFor(row: EventRow, personRef: (id: string) => PersonRef) {
  const keys = PERSON_KEYS[row.action];
  if (!keys) return row.data;
  return Object.fromEntries(
    Object.entries(row.data as { [key: string]: unknown }).map(([key, value]) => {
      const shown = keys[key];
      return shown === undefined ? [key, value] : [shown, personRef(value as string)];
    }),
  );
}

export type ListAuditEventsQuery = { limit?: number; cursor?: string };

/**
 * The tenant's record of changes, newest first (FR-R12, NFR-4), for `audit.read` (GC,
 * Tenant-Admin). Request events are not listed: a Tenant-Admin reads no request activity here.
 */
export async function listAuditEvents(
  { db }: Pick<Deps, 'db'>,
  actor: Actor,
  query: ListAuditEventsQuery,
) {
  if (!actor.permissions.includes('audit.read')) throw new Refusal('forbidden', 'forbidden');

  const limit = query.limit ?? DEFAULT_LIMIT;
  const after = query.cursor === undefined ? null : decodeTimeCursor(query.cursor, LIST);
  const rows = await findTenantAuditEvents(db, {
    tenantId: actor.tenantId,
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
