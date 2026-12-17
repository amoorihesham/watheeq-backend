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

/** The tenant that registered this lowercase email domain, or null when no tenant did. */
export async function findDomainOwner(db: Db, domain: string): Promise<string | null> {
  const row = await db
    .selectFrom('email_domains')
    .select('tenant_id')
    .where('domain', '=', domain)
    .executeTakeFirst();
  return row?.tenant_id ?? null;
}

/**
 * Locks one of the tenant's user rows `FOR NO KEY UPDATE` and returns what a role change judges:
 * its status and whether it is erased. None for another tenant's ID. Two role changes of the
 * same user queue behind the lock, so each judges the status the other left.
 *
 * Not `FOR UPDATE`: every insert that points at a user (an audit event's `actor_id`, a
 * notification, a message, a role grant) takes `FOR KEY SHARE` on that row through its foreign
 * key, and `FOR UPDATE` blocks it. A role change holding Hana's row would then wait on every
 * command that writes something about her, while that command waits on a request the role change
 * needs next: a circle (40P01). `FOR NO KEY UPDATE` still conflicts with itself and with
 * `findAssignableUser`'s `FOR SHARE`, which are the waits these commands rely on, and lets the
 * foreign key inserts through.
 */
export function lockUserForRoleChange(db: Db, tenantId: string, id: string) {
  return db
    .selectFrom('users')
    .select(['status', 'erased_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/**
 * Gives the user the role, granted by `grantedBy` at `at`. True when the grant is new, false when
 * the user already held it (`ON CONFLICT DO NOTHING` on the primary key), so a double click
 * changes nothing and the caller writes no event.
 */
export async function insertRoleGrant(
  db: Db,
  grant: { tenantId: string; userId: string; role: Role; grantedBy: string; at: Date },
): Promise<boolean> {
  const row = await db
    .insertInto('role_grants')
    .values({
      tenant_id: grant.tenantId,
      user_id: grant.userId,
      role: grant.role,
      granted_by: grant.grantedBy,
      granted_at: grant.at,
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'user_id', 'role']).doNothing())
    .returning('user_id')
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Gives the user the tenant's `gc` grant, granted by `grantedBy` at `at`. True when it is the
 * tenant's only one, false when another `gc` grant already holds `role_grants_one_gc_per_tenant`.
 *
 * `ON CONFLICT DO NOTHING` on that index is a refusal, not a hidden missing lock: "this tenant
 * has no GC" spans rows that no row lock can cover (the appointee's row is locked, but the
 * other appointee's is another row), so the index is the only thing two racing appointments of
 * different users meet, and losing the race is the same answer as arriving late: 409
 * `gc_already_appointed`. The rule of codebase.md section 5 (a database rule that backs a lock
 * is never mapped to a refusal) is about a lock that was forgotten; here no lock exists to
 * forget. The target is the index, so any other unique violation still answers 500.
 */
export async function insertGcGrant(
  db: Db,
  grant: { tenantId: string; userId: string; grantedBy: string; at: Date },
): Promise<boolean> {
  const row = await db
    .insertInto('role_grants')
    .values({
      tenant_id: grant.tenantId,
      user_id: grant.userId,
      role: 'gc',
      granted_by: grant.grantedBy,
      granted_at: grant.at,
    })
    .onConflict((oc) => oc.column('tenant_id').where(sql<boolean>`role = 'gc'`).doNothing())
    .returning('user_id')
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Locks the tenant's `gc` and `outgoing_gc` grant rows `FOR UPDATE`, in user order. The handover
 * takes it after the user rows and before it deletes any of them, so a reader of the GC grant
 * (`lockLiveGcGrant`) never sees the old GC's grant gone while the handover still waits for a
 * lock; `role_grants` is referenced by no foreign key, so the strong lock blocks no insert.
 */
export async function lockGcGrants(db: Db, tenantId: string): Promise<void> {
  await db
    .selectFrom('role_grants')
    .select('user_id')
    .where('tenant_id', '=', tenantId)
    .where('role', 'in', ['gc', 'outgoing_gc'])
    .orderBy('user_id')
    .orderBy('role')
    .forUpdate()
    .execute();
}

/** Deletes every `outgoing_gc` grant of the tenant, expired or not: a tenant has at most one. */
export async function deleteOutgoingGcGrants(db: Db, tenantId: string): Promise<void> {
  await db
    .deleteFrom('role_grants')
    .where('tenant_id', '=', tenantId)
    .where('role', '=', 'outgoing_gc')
    .execute();
}

/**
 * Deletes the tenant's live `outgoing_gc` grant and returns its user, or null when none is live
 * (an expired one is left; it already reads nothing).
 */
export async function deleteLiveOutgoingGcGrant(
  db: Db,
  tenantId: string,
  now: Date,
): Promise<string | null> {
  const row = await db
    .deleteFrom('role_grants')
    .where('tenant_id', '=', tenantId)
    .where('role', '=', 'outgoing_gc')
    .where('ends_at', '>', now)
    .returning('user_id')
    .executeTakeFirst();
  return row?.user_id ?? null;
}

/** Does the user hold an `outgoing_gc` grant that has not reached its `ends_at` (Q14)? */
export async function hasLiveOutgoingGcGrant(
  db: Db,
  tenantId: string,
  userId: string,
  now: Date,
): Promise<boolean> {
  const row = await db
    .selectFrom('role_grants')
    .select('user_id')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('role', '=', 'outgoing_gc')
    .where('ends_at', '>', now)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Gives the replaced GC their `outgoing_gc` grant, which ends one calendar month after `at`
 * (Postgres `interval '1 month'`, so 31 January gives the last day of February).
 */
export async function insertOutgoingGcGrant(
  db: Db,
  grant: { tenantId: string; userId: string; grantedBy: string; at: Date },
): Promise<void> {
  await db
    .insertInto('role_grants')
    .values({
      tenant_id: grant.tenantId,
      user_id: grant.userId,
      role: 'outgoing_gc',
      granted_by: grant.grantedBy,
      granted_at: grant.at,
      ends_at: sql<Date>`${grant.at}::timestamptz + interval '1 month'`,
    })
    .execute();
}

/**
 * Takes the role away from the user. True when they held it, false when they did not, so a
 * second click changes nothing and the caller writes no event.
 */
export async function deleteRoleGrant(
  db: Db,
  tenantId: string,
  userId: string,
  role: Role,
): Promise<boolean> {
  const row = await db
    .deleteFrom('role_grants')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('role', '=', role)
    .returning('user_id')
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Locks every `tenant_admin` grant of the tenant `FOR UPDATE`, in user order, and returns whose
 * they are. "At least one Tenant-Admin" spans many rows, so no check of one row can keep it:
 * two removals of the last two admins would each count two. Taking all the rows makes the second
 * removal wait, and once the first commits its own read finds the deleted grant gone from the
 * result (READ COMMITTED re-checks a locked row), so it counts one.
 */
export async function lockTenantAdminGrants(db: Db, tenantId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('role_grants')
    .select('user_id')
    .where('tenant_id', '=', tenantId)
    .where('role', '=', 'tenant_admin')
    .orderBy('user_id')
    .forUpdate()
    .execute();
  return rows.map((row) => row.user_id);
}

/** Does the user hold, at `now`, any of these roles? */
export async function holdsAnyRole(
  db: Db,
  tenantId: string,
  userId: string,
  roles: readonly Role[],
  now: Date,
): Promise<boolean> {
  const row = await db
    .selectFrom('role_grants')
    .select('user_id')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('role', 'in', roles)
    .where((eb) => eb.or([eb('ends_at', 'is', null), eb('ends_at', '>', now)]))
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Locks one of the tenant's user rows `FOR NO KEY UPDATE` and returns what a status change judges:
 * the status and the email (kept for the rate-limit rows that hold it). None for another tenant's
 * ID. The same lock, for the same reason, as `lockUserForRoleChange`; a separate function so the
 * deactivation's own test can drop it without touching the role commands.
 */
export function lockUserForStatusChange(db: Db, tenantId: string, id: string) {
  return db
    .selectFrom('users')
    .select(['status', 'email', 'erased_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/**
 * Is this user the only active Tenant-Admin? `adminIds` are the tenant's `tenant_admin` grants,
 * already locked by the caller (`lockTenantAdminGrants`). A deactivated admin keeps the role
 * (FR-8.6) but cannot act, so only active ones count. The statuses are read in a second statement,
 * after the locks, so a deactivation that committed while the caller waited is seen.
 */
export async function isOnlyActiveTenantAdmin(
  db: Db,
  tenantId: string,
  userId: string,
  adminIds: readonly string[],
): Promise<boolean> {
  if (!adminIds.includes(userId)) return false;
  const rows = await db
    .selectFrom('users')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', adminIds)
    .where('status', '=', 'active')
    .execute();
  return rows.length === 1 && rows[0]?.id === userId;
}

/** Deletes every role of a user, which clearing their personal data does (T2, Q7). */
export async function deleteRoleGrantsOf(db: Db, tenantId: string, userId: string) {
  await db
    .deleteFrom('role_grants')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .execute();
}

/** Ends a finished account's access: status `deactivated` and the instant. The row keeps everything else. */
export async function markUserDeactivated(db: Db, tenantId: string, userId: string, at: Date) {
  await db
    .updateTable('users')
    .set({ status: 'deactivated', deactivated_at: at })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .execute();
}

/** Gives a deactivated user their access back: `active`, with no `deactivated_at`. */
export async function markUserActive(db: Db, tenantId: string, userId: string) {
  await db
    .updateTable('users')
    .set({ status: 'active', deactivated_at: null })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .where('status', '=', 'deactivated')
    .where('erased_at', 'is', null)
    .execute();
}

/**
 * Clears the person from the row, as erasure does (FR-8.13, migration 0001): name, email, and
 * password gone, `erased_at` set, and the status `deactivated` with its instant if it was not yet.
 * The row stays, so every link to it holds.
 */
export async function clearUserRow(db: Db, tenantId: string, userId: string, at: Date) {
  await db
    .updateTable('users')
    .set((eb) => ({
      name: null,
      email: null,
      password_hash: null,
      status: 'deactivated',
      deactivated_at: eb.fn.coalesce('deactivated_at', eb.val(at)),
      erased_at: at,
    }))
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .execute();
}
