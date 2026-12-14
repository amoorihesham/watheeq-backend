import type { Actor } from '../core/actor.ts';
import { type Role, rolesWith } from '../core/permissions.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { findSectionIdsOf } from '../legal-team/section-membership.ts';
import type { UserStatus } from '../platform/db/schema.ts';
import { decodeNameCursor, encodeNameCursor } from '../platform/http/cursor.ts';
import { canListUsers } from './core/policies.ts';
import { findLiveGrants, findUsersPage, type UserFilter } from './queries.ts';
import { toUser } from './user-view.ts';

export type ListUsersQuery = {
  role?: Role;
  status?: UserStatus;
  q?: string;
  assignable?: boolean;
  limit?: number;
  cursor?: string;
};

const DEFAULT_LIMIT = 25;

/**
 * One page of the tenant's users, for `GET /users`: the admin screens and the handler picker of
 * accept. Ordered by name, erased users last, and paged by keyset like `GET /requests`.
 *
 * `assignable` is decided here from the permission map, never from role names (FR-R2, D3):
 * a user is assignable when active and holding `request.work` through any live role.
 */
export async function listUsers(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  query: ListUsersQuery,
) {
  if (!canListUsers(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  const limit = query.limit ?? DEFAULT_LIMIT;
  const after = query.cursor === undefined ? null : decodeNameCursor(query.cursor, 'users');
  const q = query.q?.trim();
  const filter: UserFilter = {
    ...(query.role ? { role: query.role } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(q ? { q } : {}),
    ...(query.assignable === undefined
      ? {}
      : { assignable: { value: query.assignable, roles: rolesWith('request.work') } }),
  };

  const at = now();
  const rows = await findUsersPage(db, actor.tenantId, at, { filter, after, limit: limit + 1 });
  const page = rows.slice(0, limit);
  const grants = await findLiveGrants(
    db,
    actor.tenantId,
    page.map((row) => row.id),
    at,
  );
  const sectionIds = await findSectionIdsOf(
    db,
    actor.tenantId,
    page.map((row) => row.id),
  );

  const last = page.at(-1);
  return {
    items: page.map((row) => toUser(row, grants, sectionIds)),
    nextCursor:
      rows.length > limit && last
        ? encodeNameCursor('users', { name: last.name, id: last.id })
        : null,
  };
}
