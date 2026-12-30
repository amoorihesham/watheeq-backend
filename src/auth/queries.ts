import { sql } from 'kysely';
import { hasOpenSuspension } from '../organization/tenant-access.ts';
import type { Db } from '../platform/db/db.ts';
import type { Locale, Role } from '../platform/db/schema.ts';

/**
 * Sign-up, verification, login, and the session lookup start from an email, a token, or a cookie,
 * before anyone knows the tenant, so some functions here search system-wide instead of taking
 * `tenantId` (codebase.md section 7). Each one says so, and each searches a value the schema makes
 * unique system-wide (a domain, an email, a token hash, a session ID hash), so it finds at most
 * one tenant's row, and every query after it is scoped to that tenant.
 */

/** The tenant a domain belongs to, if any. System-wide: domains are unique across tenants. */
export async function findTenantIdByDomain(db: Db, domain: string): Promise<string | null> {
  const row = await db
    .selectFrom('email_domains')
    .select('tenant_id')
    .where('domain', '=', domain)
    .executeTakeFirst();
  return row?.tenant_id ?? null;
}

/** The account holding an email, if any. System-wide: emails are unique across tenants. */
export async function findUserByEmail(db: Db, email: string) {
  const row = await db
    .selectFrom('users')
    .select(['tenant_id', 'id', 'status'])
    .where('email', '=', email)
    .executeTakeFirst();
  return row ? { tenantId: row.tenant_id, userId: row.id, status: row.status } : null;
}

/**
 * A new requester waiting for email verification, with the requester role granted by the system.
 * Returns null when the email already has an account, including one created by a sign-up
 * running at the same instant: the unique index decides, so two sign-ups can never both win.
 */
export async function insertPendingRequester(
  db: Db,
  tenantId: string,
  user: { email: string; name: string; locale: Locale },
  at: Date,
): Promise<string | null> {
  const row = await db
    .insertInto('users')
    .values({
      tenant_id: tenantId,
      email: user.email,
      name: user.name,
      locale: user.locale,
      status: 'pending_verification',
      created_at: at,
    })
    .onConflict((conflict) => conflict.column('email').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!row) return null;
  await db
    .insertInto('role_grants')
    .values({ tenant_id: tenantId, user_id: row.id, role: 'requester', granted_at: at })
    .execute();
  return row.id;
}

export async function insertEmailVerification(
  db: Db,
  verification: {
    tenantId: string;
    userId: string;
    tokenHash: Buffer;
    expiresAt: Date;
    at: Date;
  },
) {
  await db
    .insertInto('email_verifications')
    .values({
      tenant_id: verification.tenantId,
      user_id: verification.userId,
      token_hash: verification.tokenHash,
      expires_at: verification.expiresAt,
      created_at: verification.at,
    })
    .execute();
}

/**
 * Whether a verification token is live right now, without using it up. System-wide, as below.
 * A cheap look before the quarter second of scrypt, so a made-up token costs one index read.
 */
export async function isEmailVerificationLive(db: Db, tokenHash: Buffer, now: Date) {
  const row = await db
    .selectFrom('email_verifications')
    .select('user_id')
    .where('token_hash', '=', tokenHash)
    .where('expires_at', '>', now)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Deletes the verification a token belongs to, if it has not expired, and says whose it was.
 * System-wide: the token is what identifies the tenant. Deleting in the same statement that finds
 * it is what makes a link work once: of two uses at the same instant, only one gets the row back.
 */
export async function takeEmailVerification(db: Db, tokenHash: Buffer, now: Date) {
  const row = await db
    .deleteFrom('email_verifications')
    .where('token_hash', '=', tokenHash)
    .where('expires_at', '>', now)
    .returning(['tenant_id', 'user_id'])
    .executeTakeFirst();
  return row ? { tenantId: row.tenant_id, userId: row.user_id } : null;
}

/**
 * Activates an account still waiting for verification and sets its password in the same
 * statement; false when it is in any other state. This is the only place a sign-up account gets a
 * hash: a pending account has none (migration 0009).
 */
export async function activatePendingUser(
  db: Db,
  tenantId: string,
  userId: string,
  passwordHash: string,
): Promise<boolean> {
  const result = await db
    .updateTable('users')
    .set({ status: 'active', password_hash: passwordHash })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .where('status', '=', 'pending_verification')
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

/**
 * Replaces a user's verification with a new token, so the previous link stops working (FR-2.3).
 * There is one row per user, so the upsert is the whole "invalidate the old one".
 */
export async function replaceEmailVerification(
  db: Db,
  verification: {
    tenantId: string;
    userId: string;
    tokenHash: Buffer;
    expiresAt: Date;
    at: Date;
  },
) {
  await db
    .insertInto('email_verifications')
    .values({
      tenant_id: verification.tenantId,
      user_id: verification.userId,
      token_hash: verification.tokenHash,
      expires_at: verification.expiresAt,
      created_at: verification.at,
    })
    .onConflict((conflict) =>
      conflict.columns(['tenant_id', 'user_id']).doUpdateSet({
        token_hash: verification.tokenHash,
        expires_at: verification.expiresAt,
        created_at: verification.at,
      }),
    )
    .execute();
}

/**
 * Replaces a user's reset link with a new token, so the previous link stops working (FR-8.1).
 * One row per user, as for verification, so the upsert is the whole "invalidate the old one".
 */
export async function replacePasswordReset(
  db: Db,
  reset: { tenantId: string; userId: string; tokenHash: Buffer; expiresAt: Date; at: Date },
) {
  await db
    .insertInto('password_resets')
    .values({
      tenant_id: reset.tenantId,
      user_id: reset.userId,
      token_hash: reset.tokenHash,
      expires_at: reset.expiresAt,
      created_at: reset.at,
    })
    .onConflict((conflict) =>
      conflict.columns(['tenant_id', 'user_id']).doUpdateSet({
        token_hash: reset.tokenHash,
        expires_at: reset.expiresAt,
        created_at: reset.at,
      }),
    )
    .execute();
}

/**
 * Whether a reset token is live right now, without using it up. System-wide, as below.
 * A cheap look before the quarter second of scrypt, so a made-up token costs one index read.
 */
export async function isPasswordResetLive(db: Db, tokenHash: Buffer, now: Date) {
  const row = await db
    .selectFrom('password_resets')
    .select('user_id')
    .where('token_hash', '=', tokenHash)
    .where('expires_at', '>', now)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Whose live reset a token is, without using it up or locking it: the caller locks the user
 * first and takes the reset after. System-wide: the token hash identifies the tenant.
 */
export async function findPasswordResetOwner(db: Db, tokenHash: Buffer, now: Date) {
  const row = await db
    .selectFrom('password_resets')
    .select(['tenant_id', 'user_id'])
    .where('token_hash', '=', tokenHash)
    .where('expires_at', '>', now)
    .executeTakeFirst();
  return row ? { tenantId: row.tenant_id, userId: row.user_id } : null;
}

/**
 * Deletes the reset a token belongs to, if it has not expired, and says whose it was.
 * System-wide: the token is what identifies the tenant. As for verification, deleting in the
 * statement that finds it is what makes the link work once.
 */
export async function takePasswordReset(db: Db, tokenHash: Buffer, now: Date) {
  const row = await db
    .deleteFrom('password_resets')
    .where('token_hash', '=', tokenHash)
    .where('expires_at', '>', now)
    .returning(['tenant_id', 'user_id'])
    .executeTakeFirst();
  return row ? { tenantId: row.tenant_id, userId: row.user_id } : null;
}

/**
 * Replaces an active account's password and returns its email; null when the account is in any
 * other state, so a link issued before a deactivation cannot set a password afterwards.
 */
export async function setPasswordOfActiveUser(
  db: Db,
  tenantId: string,
  userId: string,
  passwordHash: string,
): Promise<string | null> {
  const row = await db
    .updateTable('users')
    .set({ password_hash: passwordHash })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .where('status', '=', 'active')
    .returning('email')
    .executeTakeFirst();
  return row?.email ?? null;
}

/** The account holding an email if it still waits for verification. System-wide, as above. */
export async function findPendingUserByEmail(db: Db, email: string) {
  const row = await db
    .selectFrom('users')
    .select(['tenant_id', 'id'])
    .where('email', '=', email)
    .where('status', '=', 'pending_verification')
    .executeTakeFirst();
  return row ? { tenantId: row.tenant_id, userId: row.id } : null;
}

/**
 * A second sign-up on a pending address replaces the name and language, so the person who proves
 * the inbox is the one whose details the account carries. Touches only an account still pending;
 * false when it is not any more (verified, or cleared by a deactivation, while the call waited
 * for the row), so the caller sends nothing to an account that is gone.
 */
export async function refreshPendingProfile(
  db: Db,
  tenantId: string,
  userId: string,
  profile: { name: string; locale: Locale },
): Promise<boolean> {
  const result = await db
    .updateTable('users')
    .set({ name: profile.name, locale: profile.locale })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .where('status', '=', 'pending_verification')
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

/** Names the per-email resend lock among the app's advisory locks (migrations 7_291_001, sweep 7_291_002). */
const RESEND_LOCK_CLASS = 7_291_003;

/**
 * Holds, until the transaction ends, a lock on one email's resend count, so two calls at the same
 * instant count one after the other and cannot both take the last free slot.
 * The two-number form keeps these keys apart from the single-number locks above.
 */
export async function lockResendsOf(db: Db, email: string) {
  await sql`SELECT pg_advisory_xact_lock(${RESEND_LOCK_CLASS}, hashtext(${email}))`.execute(db);
}

/**
 * Forgets every resend call from `since` or before, then returns the times of the email's calls
 * after `since`, oldest first. Pruning all emails keeps the table at most a few rows per email
 * asked for in the last hour, without a cleanup job.
 * The prune skips rows another call is already deleting: the caller holds only its own email's
 * lock, so waiting on those rows would make calls for different emails queue behind each other.
 * A skipped row may still be visible here, so the count filters by time itself.
 * System-wide: the count is per typed email, whether or not any tenant holds it (migration 0014).
 */
export async function recentResendsOf(db: Db, email: string, since: Date) {
  await db
    .deleteFrom('verification_resends')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('verification_resends')
        .select('id')
        .where('called_at', '<=', since)
        .forUpdate()
        .skipLocked(),
    )
    .execute();
  const rows = await db
    .selectFrom('verification_resends')
    .select('called_at')
    .where('email', '=', email)
    .where('called_at', '>', since)
    .orderBy('called_at')
    .execute();
  return rows.map((row) => row.called_at);
}

export async function insertResend(db: Db, email: string, at: Date) {
  await db.insertInto('verification_resends').values({ email, called_at: at }).execute();
}

/** A user with their tenant's name, or null when the tenant has no such user. */
export async function findUserWithTenant(db: Db, tenantId: string, userId: string) {
  const row = await db
    .selectFrom('users as u')
    .innerJoin('tenants as t', 't.id', 'u.tenant_id')
    .select([
      'u.id',
      'u.name',
      'u.email',
      'u.locale',
      'u.time_zone',
      't.id as tenant_id',
      't.name as tenant_name',
      't.ends_on',
      't.deleted_at',
      hasOpenSuspension('t.id').as('suspended'),
    ])
    .where('u.tenant_id', '=', tenantId)
    .where('u.id', '=', userId)
    .executeTakeFirst();
  return row ?? null;
}

/**
 * The roles a user holds at `now`, in the order the `role` type declares them.
 * Only an outgoing GC's grant has an end, and it no longer counts from that instant (FR-8.10).
 */
export async function activeRolesOf(db: Db, tenantId: string, userId: string, now: Date) {
  const rows = await db
    .selectFrom('role_grants')
    .select('role')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where((eb) => eb.or([eb('ends_at', 'is', null), eb('ends_at', '>', now)]))
    .orderBy('role')
    .execute();
  return rows.map((row) => row.role);
}

/**
 * What login needs to judge an attempt: whose account an email is, its password hash, and its
 * status. System-wide, as above. The caller lowercases the email, as sign-up does, because only
 * lowercase is stored. The hash is null for an account that has no password (a pending sign-up, or
 * a seeded user); the caller treats that like a wrong password.
 */
export async function findLoginAccount(db: Db, email: string) {
  const row = await db
    .selectFrom('users')
    .select(['tenant_id', 'id', 'password_hash', 'status'])
    .where('email', '=', email)
    .executeTakeFirst();

  return row
    ? {
        tenantId: row.tenant_id,
        userId: row.id,
        passwordHash: row.password_hash,
        status: row.status,
      }
    : null;
}

/**
 * Starts a session, first seen at the moment it is created, only if the account is still active
 * and its password hash is still the one the caller checked the password against; false when not.
 * Login checks the password for a quarter second before it gets here, and a password reset that
 * commits in that gap has already ended every session, so without this check the old password
 * would still open a new one (FR-8.3).
 * `FOR SHARE` makes a reset that has changed the hash but not yet committed hold this insert
 * until it does; the insert then sees the new hash and creates nothing. A reset that starts after
 * waits for this insert instead, and its session delete removes the new session too.
 * Only the hash of the cookie's ID is stored (migration 0005), so the caller keeps the ID itself.
 */
export async function insertSession(
  db: Db,
  {
    idHash,
    tenantId,
    userId,
    passwordHash,
    at,
  }: { idHash: Buffer; tenantId: string; userId: string; passwordHash: string; at: Date },
): Promise<boolean> {
  const result = await db
    .insertInto('sessions')
    .columns(['id_hash', 'tenant_id', 'user_id', 'created_at', 'last_seen_at'])
    .expression(
      db
        .selectFrom('users')
        .select([
          sql<Buffer>`${idHash}::bytea`.as('id_hash'),
          'tenant_id',
          'id',
          sql<Date>`${at}::timestamptz`.as('created_at'),
          sql<Date>`${at}::timestamptz`.as('last_seen_at'),
        ])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', userId)
        .where('status', '=', 'active')
        .where('password_hash', '=', passwordHash)
        .forShare(),
    )
    .executeTakeFirst();
  return result.numInsertedOrUpdatedRows === 1n;
}

/**
 * The session a cookie's ID hash belongs to, with its owner's status, or null when there is none.
 * System-wide: the cookie is what identifies the tenant.
 * Returns expired sessions too: whether a session is still alive is a rule, decided by the caller
 * from `createdAt` and `lastSeenAt`, so the 30-minute and 12-hour limits are written once.
 * It carries the tenant's lifecycle facts, so the gate costs no extra query (ADR 0017).
 * Every column is named: `SELECT *` over this join would let `users.created_at` overwrite the
 * session's, and would read the password hash on every request.
 */
export async function findSessionByHash(db: Db, idHash: Buffer) {
  const row = await db
    .selectFrom('sessions as s')
    .innerJoin('users as u', (join) =>
      join.onRef('u.tenant_id', '=', 's.tenant_id').onRef('u.id', '=', 's.user_id'),
    )
    .innerJoin('tenants as t', 't.id', 's.tenant_id')
    .select([
      's.tenant_id',
      's.user_id',
      's.created_at',
      's.last_seen_at',
      'u.status',
      't.ends_on',
      't.deleted_at',
      hasOpenSuspension('t.id').as('suspended'),
    ])
    .where('s.id_hash', '=', idHash)
    .executeTakeFirst();

  return row
    ? {
        tenantId: row.tenant_id,
        userId: row.user_id,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        userStatus: row.status,
        tenant: { ends_on: row.ends_on, deleted_at: row.deleted_at, suspended: row.suspended },
      }
    : null;
}

/**
 * Records that a session was used at `at`, which restarts its 30-minute idle limit.
 * The caller touches only a session it has already found alive; touching first would revive a
 * dead one.
 */
export async function touchSession(db: Db, idHash: Buffer, at: Date) {
  await db
    .updateTable('sessions')
    .set({ last_seen_at: at })
    .where('id_hash', '=', idHash)
    .execute();
}

/** Ends one session (logout). Its cookie stops working on the very next request. */
export async function deleteSession(db: Db, idHash: Buffer) {
  await db.deleteFrom('sessions').where('id_hash', '=', idHash).execute();
}

/** Ends every session of a user, in every browser, at once (password reset, FR-8.3). */
export async function deleteSessionsOf(db: Db, tenantId: string, userId: string) {
  await db
    .deleteFrom('sessions')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .execute();
}

/** Names the per-email and per-IP login locks (resend 7_291_003). */
const LOGIN_LOCK_CLASS = 7_291_004;

/**
 * Holds, until the transaction ends, a lock on one email's and one IP's failure counts, so
 * simultaneous attempts count one after the other. Always email first, then IP, so two
 * transactions never wait on each other in a circle.
 */
export async function lockLoginCountsOf(db: Db, email: string, ip: string) {
  await sql`SELECT pg_advisory_xact_lock(${LOGIN_LOCK_CLASS}, hashtext(${email}))`.execute(db);
  await sql`SELECT pg_advisory_xact_lock(${LOGIN_LOCK_CLASS}, hashtext(${`ip:${ip}`}))`.execute(db);
}

/**
 * Forgets every failure from `since` or before, then returns the times of the email's and the
 * IP's failures after `since`, oldest first.
 * As for resends, the prune skips rows another attempt is already deleting, so attempts on
 * different emails and IPs never wait on each other, and the count filters by time itself.
 */
export async function recentLoginFailures(db: Db, email: string, ip: string, since: Date) {
  await db
    .deleteFrom('login_failures')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('login_failures')
        .select('id')
        .where('failed_at', '<=', since)
        .forUpdate()
        .skipLocked(),
    )
    .execute();
  const rows = await db
    .selectFrom('login_failures')
    .select(['email', 'ip', 'failed_at'])
    .where((eb) => eb.or([eb('email', '=', email), eb('ip', '=', ip)]))
    .where('failed_at', '>', since)
    .orderBy('failed_at')
    .execute();
  return {
    byEmail: rows.filter((r) => r.email === email).map((r) => r.failed_at),
    byIp: rows.filter((r) => r.ip === ip).map((r) => r.failed_at),
  };
}

/** Records an attempt as a failure until it is cleared; returns its row ID. */
export async function insertLoginFailure(db: Db, email: string, ip: string, at: Date) {
  const row = await db
    .insertInto('login_failures')
    .values({ email, ip, failed_at: at })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

/** Takes back one attempt that turned out not to be a failure. */
export async function deleteLoginFailure(db: Db, id: string) {
  await db.deleteFrom('login_failures').where('id', '=', id).execute();
}

/**
 * A successful login clears the account's count; the IP's count keeps its other rows.
 * Only rows older than the login's own reserved row (IDs are time-ordered) go, so an attempt
 * another request reserved after this login started keeps its count while it is being checked.
 */
export async function deleteLoginFailuresOfEmailBefore(db: Db, email: string, beforeId: string) {
  await db
    .deleteFrom('login_failures')
    .where('email', '=', email)
    .where('id', '<', beforeId)
    .execute();
}

/**
 * Clears an account's whole failure count once its owner proves the inbox (password reset), so a
 * locked-out person can sign in at once. Like a successful login's clear, the rows also leave
 * their IP's count. The lowercase email is the key, as login stores it.
 */
export async function deleteLoginFailuresOfEmail(db: Db, email: string) {
  // SKIP LOCKED: a deactivation calls this holding the user row, while a prune that already holds
  // an old row for the email may be heading for that user row; waiting on the row would close the
  // circle. A skipped row is one the prune or another delete is removing.
  await db
    .deleteFrom('login_failures')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('login_failures')
        .select('id')
        .where('email', '=', email)
        .forUpdate()
        .skipLocked(),
    )
    .execute();
}

/** Sets a user's own name and language; touches only that tenant's row for that user. */
export async function updateUserProfile(
  db: Db,
  tenantId: string,
  userId: string,
  profile: { name: string; locale: Locale; timezone?: string },
) {
  await db
    .updateTable('users')
    .set({
      name: profile.name,
      locale: profile.locale,
      ...(profile.timezone === undefined ? {} : { time_zone: profile.timezone }),
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .execute();
}

/**
 * Deletes sessions that `isSessionAlive` would refuse: idle since `idleBefore` or older, or created
 * at `oldestAlive` or older. SKIP LOCKED leaves a row another transaction is touching to the next pass.
 * Returns how many it deleted.
 */
export async function deleteDeadSessions(db: Db, idleBefore: Date, createdBefore: Date) {
  const result = await db
    .deleteFrom('sessions')
    .where('id_hash', 'in', (eb) =>
      eb
        .selectFrom('sessions')
        .select('id_hash')
        .where((w) =>
          w.or([w('last_seen_at', '<=', idleBefore), w('created_at', '<=', createdBefore)]),
        )
        .forUpdate()
        .skipLocked(),
    )
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}

/** Deletes failure rows from `since` or before, the same cut `recentLoginFailures` makes; returns the count. */
export async function deleteOldLoginFailures(db: Db, since: Date) {
  const result = await db
    .deleteFrom('login_failures')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('login_failures')
        .select('id')
        .where('failed_at', '<=', since)
        .forUpdate()
        .skipLocked(),
    )
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}

/**
 * A new account for someone a handler logged a request for (FR-3.4): `prepared`, no password, the
 * requester role granted by the system. Like `insertPendingRequester`, it returns null when the
 * email already has an account, including one created by a logging at the same instant: the
 * unique index decides, and the loser re-reads instead of failing.
 */
export async function insertPreparedRequester(
  db: Db,
  tenantId: string,
  user: { email: string; name: string },
  at: Date,
): Promise<string | null> {
  const row = await db
    .insertInto('users')
    .values({
      tenant_id: tenantId,
      email: user.email,
      name: user.name,
      status: 'prepared',
      created_at: at,
    })
    .onConflict((conflict) => conflict.column('email').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!row) return null;
  await db
    .insertInto('role_grants')
    .values({ tenant_id: tenantId, user_id: row.id, role: 'requester', granted_at: at })
    .execute();
  return row.id;
}

/**
 * A new account for a person an administrator invited (FR-2.2): `invited`, no password, with the
 * roles of the invitation granted by the inviter in the same call. Like `insertPreparedRequester`,
 * it returns null when the email already has an account, whoever made it: the unique index decides
 * and no grant is written for the loser.
 */
export async function insertInvitedUser(
  db: Db,
  tenantId: string,
  user: {
    email: string;
    name: string;
    outsideDomains: boolean;
    roles: readonly Role[];
    grantedBy: string | null;
  },
  at: Date,
): Promise<string | null> {
  const row = await db
    .insertInto('users')
    .values({
      tenant_id: tenantId,
      email: user.email,
      name: user.name,
      status: 'invited',
      outside_domains: user.outsideDomains,
      created_at: at,
    })
    .onConflict((conflict) => conflict.column('email').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!row) return null;
  if (user.roles.length > 0) {
    await db
      .insertInto('role_grants')
      .values(
        user.roles.map((role) => ({
          tenant_id: tenantId,
          user_id: row.id,
          role,
          granted_by: user.grantedBy,
          granted_at: at,
        })),
      )
      .execute();
  }
  return row.id;
}

/**
 * Gives a user their one live invitation, replacing the previous one, so an older emailed link
 * stops working (Q2). One row per user, like `replaceEmailVerification`: the upsert is the whole
 * "invalidate the old one".
 * The replace happens only when the stored invitation is not newer than this one, judged inside
 * the upsert so a logging that waited on the row lock sees what the winner committed. Returns
 * whether this invitation is now the live one; false means a newer logging already holds it, and
 * the caller must not send a link to a token that was never stored. A caller that holds the user's
 * row and so knows no logging races it passes `replaceNewer`: the replace then always happens, so
 * a clock that runs behind the stored invitation's cannot make it fail.
 */
export async function replaceInvitation(
  db: Db,
  invitation: {
    tenantId: string;
    userId: string;
    tokenHash: Buffer;
    expiresAt: Date;
    at: Date;
    replaceNewer?: boolean;
  },
): Promise<boolean> {
  const stored = await db
    .insertInto('invitations')
    .values({
      tenant_id: invitation.tenantId,
      user_id: invitation.userId,
      token_hash: invitation.tokenHash,
      expires_at: invitation.expiresAt,
      created_at: invitation.at,
    })
    .onConflict((conflict) => {
      const update = conflict.columns(['tenant_id', 'user_id']).doUpdateSet({
        token_hash: invitation.tokenHash,
        expires_at: invitation.expiresAt,
        created_at: invitation.at,
      });
      return invitation.replaceNewer
        ? update
        : update.where('invitations.created_at', '<=', invitation.at);
    })
    .returning('user_id')
    .executeTakeFirst();
  return stored !== undefined;
}

/**
 * Whether a token belongs to a live invitation: a cheap check before the password is hashed.
 * System-wide: the token hash is unique across tenants and identifies the tenant.
 */
export async function isInvitationLive(db: Db, tokenHash: Buffer, now: Date) {
  const row = await db
    .selectFrom('invitations')
    .select('user_id')
    .where('token_hash', '=', tokenHash)
    .where('expires_at', '>', now)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Deletes the invitation a token belongs to, if it has not expired, and says whose it was.
 * Deleting in the same statement that finds it is what makes a link work once: of two accepts at
 * the same instant, the second waits on the row, then finds it gone and gets nothing back.
 */
export async function takeInvitation(db: Db, tokenHash: Buffer, now: Date) {
  const row = await db
    .deleteFrom('invitations')
    .where('token_hash', '=', tokenHash)
    .where('expires_at', '>', now)
    .returning(['tenant_id', 'user_id'])
    .executeTakeFirst();
  return row ? { tenantId: row.tenant_id, userId: row.user_id } : null;
}

/**
 * Completes an account still `prepared` or `invited`: name, language, password, and `active`,
 * which is also what "email verified" means here, since only the inbox's owner held the link.
 * False when the account is in any other status.
 */
export async function completeInvitedUser(
  db: Db,
  tenantId: string,
  userId: string,
  account: { name: string; locale: Locale; passwordHash: string },
): Promise<boolean> {
  const result = await db
    .updateTable('users')
    .set({
      status: 'active',
      name: account.name,
      locale: account.locale,
      password_hash: account.passwordHash,
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .where('status', 'in', ['prepared', 'invited'])
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

/**
 * Cancels a user's invitation, if it has one. Sign-up on a prepared address calls it first, so it
 * takes the invitation's row lock before the user's, the order `acceptInvite` takes them in: two
 * transactions that lock the same two rows in the same order wait for each other, never in a circle.
 */
export async function deleteInvitationOf(db: Db, tenantId: string, userId: string) {
  await db
    .deleteFrom('invitations')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .execute();
}

/**
 * Turns an unfinished (`prepared` or `invited`) account into one waiting for email verification,
 * with the name and language of this sign-up; its roles stay. False when the account is in any
 * other status, so a sign-up cannot move an
 * account an accept-invite just completed back to waiting. The status test is in the update's own
 * WHERE, so a sign-up that waited on the row's lock re-reads the winner's status before it writes:
 * of a sign-up and an accept-invite at the same instant, exactly one completes the account.
 */
export async function turnUnfinishedIntoPending(
  db: Db,
  tenantId: string,
  userId: string,
  profile: { name: string; locale: Locale },
): Promise<boolean> {
  const result = await db
    .updateTable('users')
    .set({ status: 'pending_verification', name: profile.name, locale: profile.locale })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .where('status', 'in', ['prepared', 'invited'])
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

/**
 * Locks one user row `FOR NO KEY UPDATE` and returns its status; none for an unknown ID. Every
 * command that turns a link into a change on the account (accept, verify, sign-up on an
 * unfinished address) takes this before it touches the link's row, so they queue in the order
 * deactivation takes them in: the user row, then the links. The other order meets a deactivation
 * in a circle (40P01).
 */
export async function lockUserStatus(db: Db, tenantId: string, userId: string) {
  const row = await db
    .selectFrom('users')
    .select('status')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  return row?.status ?? null;
}

/**
 * Locks one user row and returns whether it is still `invited`, its address, and whether that is
 * outside the tenant's domains; none for an unknown ID. Like `lockUserStatus`, taken before the user's
 * invitation, so a resend or an address change queues with an accept the way every command that
 * touches the link does. The lock is `FOR NO KEY UPDATE`, and `FOR UPDATE` when the caller will
 * move the address: `email` is under a unique index, so updating it takes `FOR UPDATE` anyway, and
 * asking for it first avoids a lock upgrade that waits on a concurrent `FOR KEY SHARE`.
 */
export async function lockInvitedUser(
  db: Db,
  tenantId: string,
  userId: string,
  lock: { movesAddress: boolean },
) {
  const query = db
    .selectFrom('users')
    .select(['status', 'email', 'outside_domains'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId);
  const row = await (lock.movesAddress
    ? query.forUpdate()
    : query.forNoKeyUpdate()
  ).executeTakeFirst();
  return row
    ? { invited: row.status === 'invited', email: row.email, outsideDomains: row.outside_domains }
    : null;
}

/**
 * Moves an `invited` account to another address. False when the address already has an account
 * (the unique index decides, so two moves to one address end with one winner). The caller holds
 * the user row from `lockInvitedUser`, so an account that is no longer `invited` is a bug and throws.
 */
export async function moveInvitedUser(
  db: Db,
  tenantId: string,
  userId: string,
  move: { email: string; outsideDomains: boolean },
): Promise<boolean> {
  try {
    const result = await db
      .updateTable('users')
      .set({ email: move.email, outside_domains: move.outsideDomains })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', userId)
      .where('status', '=', 'invited')
      .executeTakeFirst();
    if (result.numUpdatedRows !== 1n)
      throw new Error('moveInvitedUser: the account was not invited');
    return true;
  } catch (error) {
    const { code, constraint } = error as { code?: string; constraint?: string };
    if (code === '23505' && constraint === 'users_email_key') return false;
    throw error;
  }
}

/**
 * Whose live invitation a token is, without using it up or locking it: the caller locks the user
 * first and takes the invitation after. System-wide: the token hash identifies the tenant.
 */
export async function findInvitationOwner(db: Db, tokenHash: Buffer, now: Date) {
  const row = await db
    .selectFrom('invitations')
    .select(['tenant_id', 'user_id'])
    .where('token_hash', '=', tokenHash)
    .where('expires_at', '>', now)
    .executeTakeFirst();
  return row ? { tenantId: row.tenant_id, userId: row.user_id } : null;
}

/** Whose live verification a token is, without using it up or locking it; see `findInvitationOwner`. */
export async function findEmailVerificationOwner(db: Db, tokenHash: Buffer, now: Date) {
  const row = await db
    .selectFrom('email_verifications')
    .select(['tenant_id', 'user_id'])
    .where('token_hash', '=', tokenHash)
    .where('expires_at', '>', now)
    .executeTakeFirst();
  return row ? { tenantId: row.tenant_id, userId: row.user_id } : null;
}

/** Deletes the user's verification link, if any. */
export async function deleteEmailVerificationOf(db: Db, tenantId: string, userId: string) {
  await db
    .deleteFrom('email_verifications')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .execute();
}

/** Deletes the user's password reset link, if any. */
export async function deletePasswordResetOf(db: Db, tenantId: string, userId: string) {
  await db
    .deleteFrom('password_resets')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .execute();
}

/**
 * Deletes the resend counts typed with this email (the lowercase email is the key).
 * SKIP LOCKED: a deactivation calls this holding the user row, while a resend call's prune that
 * already holds an old row for the email is heading for that user row; waiting on the row would
 * close the circle (40P01). A skipped row is one that prune is already deleting.
 */
export async function deleteResendsOfEmail(db: Db, email: string) {
  await db
    .deleteFrom('verification_resends')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('verification_resends')
        .select('id')
        .where('email', '=', email)
        .forUpdate()
        .skipLocked(),
    )
    .execute();
}
