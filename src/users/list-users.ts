import type { Actor } from '../core/actor.ts';
import { type Role, rolesWith } from '../core/permissions.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import type { UserStatus } from '../platform/db/schema.ts';
import { decodeNameCursor, encodeNameCursor } from '../platform/http/cursor.ts';
import { canListUsers } from './core/policies.ts';
import { findLiveGrants, findUsersPage, type UserFilter } from './queries.ts';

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

  const last = page.at(-1);
  return {
    items: page.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      status: row.status,
      roles: grants
        .filter((grant) => grant.user_id === row.id)
        .map((grant) => ({
          role: grant.role,
          grantedAt: grant.granted_at.toISOString(),
          grantedBy: grant.granted_by
            ? personRef(grant.granted_by, grant.granter_name, grant.granter_erased_at)
            : null,
          endsAt: grant.ends_at?.toISOString() ?? null,
        })),
      // Null until sections exist (FR-1.8), as in `Me`.
      sectionId: null,
      outsideDomains: row.outside_domains,
      erased: row.erased_at !== null,
      createdAt: row.created_at.toISOString(),
      deactivatedAt: row.deactivated_at?.toISOString() ?? null,
    })),
    nextCursor:
      rows.length > limit && last
        ? encodeNameCursor('users', { name: last.name, id: last.id })
        : null,
  };
}

/** The contract's `PersonRef`: an erased person keeps their ID and loses their name. */
function personRef(id: string, name: string | null, erasedAt: Date | null) {
  const erased = erasedAt !== null;
  return { id, name: erased ? null : name, erased };
}
