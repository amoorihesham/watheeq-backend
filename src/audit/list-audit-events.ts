import type { Actor } from '../core/actor.ts';
import { toAuditActorKind } from '../core/audit-actor-kind.ts';
import { dataFor, type PersonKeys, personIdsIn } from '../core/audit-event-people.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import type { Db } from '../platform/db/db.ts';
import { decodeTimeCursor, encodeTimeCursor } from '../platform/http/cursor.ts';
import { findPeople, findTenantAuditEvents } from './queries.ts';

const DEFAULT_LIMIT = 25;
const LIST = 'audit-events';
const EXPORT_PAGE = 500;

/**
 * The `data` keys that hold a person, per action, and the key each is shown under; the same idea
 * as `PERSON_KEYS` in `requests/history.ts`, for the tenant-level codes. An event stores IDs only
 * (ADR 0005), so a person is resolved here at read time and an erased person shows as erased in
 * every event that named them. A code that stores a person adds its keys here and nowhere else.
 */
const SECTION_PEOPLE = {
  manager: { shown: 'manager', shape: 'nullable' },
  handlers: { shown: 'handlers', shape: 'list' },
} as const;

const PERSON_KEYS: PersonKeys = {
  'user.invited': { userId: 'user' },
  'user.invite_changed': { userId: 'user' },
  'role.granted': { userId: 'user' },
  'role.removed': { userId: 'user' },
  'gc.appointed': {
    userId: 'user',
    previousGcId: { shown: 'previousGc', shape: 'nullable', optional: true },
  },
  'gc.outgoing_ended': { userId: 'user' },
  'user.deactivated': { userId: 'user' },
  'user.reactivated': { userId: 'user' },
  'privacy.erasure_carried_out': { userId: 'user' },
  'privacy.erasure_refused': { userId: 'user' },
  'section.created': SECTION_PEOPLE,
  'section.deleted': SECTION_PEOPLE,
  'section.updated': {
    fromManager: { shown: 'fromManager', shape: 'nullable' },
    toManager: { shown: 'toManager', shape: 'nullable' },
    fromHandlers: { shown: 'fromHandlers', shape: 'list' },
    toHandlers: { shown: 'toHandlers', shape: 'list' },
  },
};

type PersonRef = { id: string; name: string | null; erased: boolean };

type EventRow = Awaited<ReturnType<typeof findTenantAuditEvents>>[number];

/** The contract's `AuditEvent` for each row: every person resolved in one query, erased ones as erased. */
async function auditEventItems(db: Db, tenantId: string, rows: EventRow[]) {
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

/**
 * The whole tenant-level record of changes, newest first as `listAuditEvents` shows it, for the
 * tenant export (FR-8.12b). Request events are left out here: a request's history is exported
 * with the request, and the events of a deleted request are listed nowhere (FR-8.12a).
 */
export async function allAuditEvents({ db }: Pick<Deps, 'db'>, tenantId: string) {
  const items: Awaited<ReturnType<typeof auditEventItems>> = [];
  let after: { at: Date; id: string } | null = null;
  for (;;) {
    const rows = await findTenantAuditEvents(db, { tenantId, after, limit: EXPORT_PAGE });
    items.push(...(await auditEventItems(db, tenantId, rows)));
    const last = rows.at(-1);
    if (rows.length < EXPORT_PAGE || !last) return items;
    after = { at: last.at, id: last.id };
  }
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

  return {
    items: await auditEventItems(db, actor.tenantId, page),
    nextCursor:
      rows.length > limit && last ? encodeTimeCursor(LIST, { at: last.at, id: last.id }) : null,
  };
}
