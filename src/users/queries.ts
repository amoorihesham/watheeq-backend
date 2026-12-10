import { sql } from 'kysely';
import type { Role } from '../core/permissions.ts';
import type { Db } from '../platform/db/db.ts';
import type { UserStatus } from '../platform/db/schema.ts';

/** Where a page of users starts: strictly after this name and ID; a null name sorts last. */
export type UserKey = { name: string | null; id: string };

export type UserFilter = {
  role?: Role;
  status?: UserStatus;
  /** Already trimmed and non-empty; matched anywhere in the name or email, ignoring case. */
  q?: string;
  /** The roles that make a user assignable, with the `assignable` flag they were asked for. */
  assignable?: { value: boolean; roles: readonly Role[] };
};

/**
 * Up to `limit` users of the tenant matching every filter, ordered by name, then ID, with erased
 * users (no name) last. The sort key is `(name IS NULL, coalesce(name, ''), id)`: three columns
 * that are never null, so the keyset comparison of the next page is one plain tuple comparison.
 */
export function findUsersPage(
  db: Db,
  tenantId: string,
  now: Date,
  { filter, after, limit }: { filter: UserFilter; after: UserKey | null; limit: number },
) {
  const holds = (roles: readonly Role[]) =>
    sql<boolean>`exists (
      select 1 from role_grants g
      where g.tenant_id = users.tenant_id and g.user_id = users.id
        and g.role in (${sql.join(roles)})
        and (g.ends_at is null or g.ends_at > ${now})
    )`;

  let rows = db
    .selectFrom('users')
    .select(['id', 'name', 'email', 'status', 'outside_domains', 'created_at'])
    .select(['deactivated_at', 'erased_at'])
    .where('tenant_id', '=', tenantId);

  if (filter.role) rows = rows.where(holds([filter.role]));
  if (filter.status) rows = rows.where('status', '=', filter.status);
  if (filter.q) {
    const pattern = `%${filter.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    rows = rows.where((eb) => eb.or([eb('name', 'ilike', pattern), eb('email', 'ilike', pattern)]));
  }
  if (filter.assignable) {
    const assignable = sql<boolean>`(users.status = 'active' and users.erased_at is null
      and ${holds(filter.assignable.roles)})`;
    rows = rows.where(filter.assignable.value ? assignable : sql<boolean>`not ${assignable}`);
  }
  if (after) {
    rows = rows.where(
      sql<boolean>`(users.name is null, coalesce(users.name, ''), users.id)
        > (${after.name === null}, ${after.name ?? ''}, ${after.id}::uuid)`,
    );
  }

  return rows
    .orderBy(sql`users.name is null`)
    .orderBy(sql`coalesce(users.name, '')`)
    .orderBy('id')
    .limit(limit)
    .execute();
}

/** One user of the tenant by ID, in the columns of `findUsersPage`; none for another tenant's ID. */
export function findUserById(db: Db, tenantId: string, id: string) {
  return db
    .selectFrom('users')
    .select(['id', 'name', 'email', 'status', 'outside_domains', 'created_at'])
    .select(['deactivated_at', 'erased_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .executeTakeFirst();
}

/**
 * The live role grants of these users, with the name of who granted each; an outgoing GC's grant
 * past its end is gone, as it is for the session (FR-8.10). Ordered by user, then role.
 */
export function findLiveGrants(db: Db, tenantId: string, userIds: readonly string[], now: Date) {
  if (userIds.length === 0) return Promise.resolve([]);
  return db
    .selectFrom('role_grants as g')
    .leftJoin('users as granter', (join) =>
      join.onRef('granter.tenant_id', '=', 'g.tenant_id').onRef('granter.id', '=', 'g.granted_by'),
    )
    .select(['g.user_id', 'g.role', 'g.granted_at', 'g.granted_by', 'g.ends_at'])
    .select(['granter.name as granter_name', 'granter.erased_at as granter_erased_at'])
    .where('g.tenant_id', '=', tenantId)
    .where('g.user_id', 'in', userIds)
    .where((eb) => eb.or([eb('g.ends_at', 'is', null), eb('g.ends_at', '>', now)]))
    .orderBy('g.user_id')
    .orderBy('g.role')
    .execute();
}
