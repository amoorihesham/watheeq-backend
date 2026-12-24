import { sql } from 'kysely';
import type { OperatorRole } from '../core/operator-actor.ts';
import type { Db } from '../platform/db/db.ts';
import type { JsonObject } from '../platform/db/schema.ts';
import type { OperatorLinkPurpose } from './core/link-lifetime.ts';

/**
 * Deletes the failure rows typed with an email. Operator sign-in stores whatever address is typed,
 * so a tenant person's address can be in there. SKIP LOCKED as for `deleteLoginFailuresOfEmail`.
 */
export async function deleteOperatorLoginFailuresOfEmail(db: Db, email: string) {
  await db
    .deleteFrom('operator_login_failures')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('operator_login_failures')
        .select('id')
        .where('email', '=', email)
        .forUpdate()
        .skipLocked(),
    )
    .execute();
}

/** Deletes failure rows from `since` or before; returns the count. */
export async function deleteOldOperatorLoginFailures(db: Db, since: Date) {
  const result = await db
    .deleteFrom('operator_login_failures')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('operator_login_failures')
        .select('id')
        .where('failed_at', '<=', since)
        .forUpdate()
        .skipLocked(),
    )
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}

/** Names the lock that makes "create the first Owner" run one at a time (auth's are 7_291_003 and 7_291_004). */
const FIRST_OWNER_LOCK_CLASS = 7_291_006;

/**
 * Holds, until the transaction ends, the lock every first-Owner creation takes, so two runs at
 * once check for an Owner one after the other and only the first one finds none.
 */
export async function lockFirstOwnerCreation(db: Db) {
  await sql`SELECT pg_advisory_xact_lock(${FIRST_OWNER_LOCK_CLASS}, 0)`.execute(db);
}

/** True when any operator account holds the Owner role, whatever its status. */
export async function anyOwnerExists(db: Db) {
  const row = await db
    .selectFrom('operators')
    .select('id')
    .where('role', '=', 'owner')
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * The IDs of the operators who are Owners and `active`: not invited (they cannot act yet) and not
 * deactivated (they get nothing). Oldest first.
 */
export async function selectActiveOwnerIds(db: Db): Promise<string[]> {
  const rows = await db
    .selectFrom('operators')
    .select('id')
    .where('role', '=', 'owner')
    .where('status', '=', 'active')
    .orderBy('id')
    .execute();
  return rows.map((row) => row.id);
}

/** Inserts an `invited` operator; null when the email already belongs to an operator. */
export async function insertInvitedOperator(
  db: Db,
  operator: { email: string; name: string; role: 'owner' | 'support' | 'billing'; at: Date },
) {
  const row = await db
    .insertInto('operators')
    .values({
      email: operator.email,
      name: operator.name,
      role: operator.role,
      status: 'invited',
      created_at: operator.at,
    })
    .onConflict((oc) => oc.constraint('operators_email_unique').doNothing())
    .returning('id')
    .executeTakeFirst();
  return row?.id ?? null;
}

/** Stores the one live link of an operator; only the token's hash is kept. */
export async function insertOperatorLink(
  db: Db,
  link: {
    operatorId: string;
    purpose: 'enrol' | 'relink';
    tokenHash: Buffer;
    expiresAt: Date;
    at: Date;
  },
) {
  await db
    .insertInto('operator_links')
    .values({
      operator_id: link.operatorId,
      purpose: link.purpose,
      token_hash: link.tokenHash,
      expires_at: link.expiresAt,
      created_at: link.at,
    })
    .execute();
}

export type NewOperatorEvent = {
  operatorId: string | null;
  action: string;
  tenantId: string | null;
  targetType: string;
  targetId: string;
  data: JsonObject;
  at: Date;
};

export async function insertOperatorEvent(db: Db, event: NewOperatorEvent) {
  await db
    .insertInto('operator_events')
    .values({
      operator_id: event.operatorId,
      action: event.action,
      tenant_id: event.tenantId,
      target_type: event.targetType,
      target_id: event.targetId,
      data: event.data,
      at: event.at,
    })
    .execute();
}

/** Names the per-email and per-IP operator sign-in locks (auth's login lock is 7_291_004). */
const OPERATOR_LOGIN_LOCK_CLASS = 7_291_007;

/**
 * Holds, until the transaction ends, a lock on one email's and one IP's operator failure counts, so
 * simultaneous attempts count one after the other. Email first, then IP, so two transactions never
 * wait on each other in a circle.
 */
export async function lockOperatorLoginCountsOf(db: Db, email: string, ip: string) {
  await sql`SELECT pg_advisory_xact_lock(${OPERATOR_LOGIN_LOCK_CLASS}, hashtext(${email}))`.execute(
    db,
  );
  await sql`SELECT pg_advisory_xact_lock(${OPERATOR_LOGIN_LOCK_CLASS}, hashtext(${`ip:${ip}`}))`.execute(
    db,
  );
}

/**
 * Forgets every failure from `since` or before, then returns the times of the email's and the IP's
 * failures after `since`, oldest first. The prune skips rows another attempt is deleting.
 */
export async function recentOperatorLoginFailures(db: Db, email: string, ip: string, since: Date) {
  await db
    .deleteFrom('operator_login_failures')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('operator_login_failures')
        .select('id')
        .where('failed_at', '<=', since)
        .forUpdate()
        .skipLocked(),
    )
    .execute();
  const rows = await db
    .selectFrom('operator_login_failures')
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
export async function insertOperatorLoginFailure(db: Db, email: string, ip: string, at: Date) {
  const row = await db
    .insertInto('operator_login_failures')
    .values({ email, ip, failed_at: at })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

/**
 * A success clears the email's count, but only rows older than the success's own reserved row (IDs
 * are time-ordered), so an attempt another request reserved meanwhile keeps its count.
 */
export async function deleteOperatorLoginFailuresOfEmailBefore(
  db: Db,
  email: string,
  beforeId: string,
) {
  await db
    .deleteFrom('operator_login_failures')
    .where('email', '=', email)
    .where('id', '<=', beforeId)
    .execute();
}

/**
 * The live link a token belongs to, with its operator: not expired, operator not deactivated.
 * Reads without locking; the finish locks the operator first and takes the link after.
 */
export async function findLiveOperatorLink(db: Db, tokenHash: Buffer, now: Date) {
  const row = await db
    .selectFrom('operator_links as l')
    .innerJoin('operators as o', 'o.id', 'l.operator_id')
    .select([
      'l.operator_id',
      'l.purpose',
      'l.pending_secret',
      'o.email',
      'o.password_hash',
      'o.totp_last_step',
    ])
    .where('l.token_hash', '=', tokenHash)
    .where('l.expires_at', '>', now)
    .where('o.status', '<>', 'deactivated')
    .executeTakeFirst();
  if (!row) return null;
  return {
    operatorId: row.operator_id,
    purpose: row.purpose as OperatorLinkPurpose,
    pendingSecret: row.pending_secret,
    email: row.email,
    passwordHash: row.password_hash,
    lastStep: row.totp_last_step === null ? null : Number(row.totp_last_step),
  };
}

/**
 * Holds a new sealed secret on the link a token belongs to, replacing any earlier one; returns the
 * link's purpose and the operator's email, or null for a link that is dead or whose operator is
 * deactivated.
 */
export async function setPendingSecret(db: Db, tokenHash: Buffer, now: Date, sealed: string) {
  const row = await db
    .updateTable('operator_links as l')
    .from('operators as o')
    .set({ pending_secret: sealed })
    .whereRef('o.id', '=', 'l.operator_id')
    .where('l.token_hash', '=', tokenHash)
    .where('l.expires_at', '>', now)
    .where('o.status', '<>', 'deactivated')
    .returning(['l.purpose', 'o.email'])
    .executeTakeFirst();
  return row ? { purpose: row.purpose as OperatorLinkPurpose, email: row.email } : null;
}

/**
 * Locks one operator row `FOR NO KEY UPDATE` and returns its status; null for an unknown ID. Every
 * command that turns a link into a change on the operator takes this before it touches the link,
 * the order deactivation takes them in: the operator row, then the links, then the sessions.
 * Sign-in takes the same order (the operator row through its step write, then the session).
 * `deactivateOperator` and `resetOperatorFactor` lock through `lockOwnerCommandRows` and
 * `lockOperatorRows`, which lock the same row first.
 */
export async function lockOperatorStatus(db: Db, operatorId: string) {
  const row = await db
    .selectFrom('operators')
    .select('status')
    .where('id', '=', operatorId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  return row?.status ?? null;
}

/**
 * Deletes the link a token belongs to, if it has not expired and still holds the secret the code
 * was checked against; true when it did. Deleting in the statement that finds it makes a link work
 * once: of two finishes at once, the second waits on the row, then finds it gone.
 */
export async function takeOperatorLink(
  db: Db,
  tokenHash: Buffer,
  now: Date,
  pendingSecret: string,
) {
  const row = await db
    .deleteFrom('operator_links')
    .where('token_hash', '=', tokenHash)
    .where('expires_at', '>', now)
    .where('pending_secret', '=', pendingSecret)
    .returning('operator_id')
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Makes an operator `active` with a sealed secret and the step of the code that proved it, and
 * sets the password when one is given (a first invite; a relink keeps its own). The status test is
 * in the write itself, so a deactivation that committed while the finish ran is read again here
 * and nothing is written: a password is only ever set on an `invited` operator, anything else
 * but `deactivated` may take a new authenticator. False when no row matched.
 */
export async function activateOperator(
  db: Db,
  operatorId: string,
  credentials: { passwordHash: string | null; sealedSecret: string; step: number },
) {
  const settingPassword = credentials.passwordHash !== null;
  const result = await db
    .updateTable('operators')
    .set({
      status: 'active',
      totp_secret: credentials.sealedSecret,
      totp_last_step: credentials.step,
      ...(settingPassword ? { password_hash: credentials.passwordHash } : {}),
    })
    .where('id', '=', operatorId)
    .where('status', settingPassword ? '=' : '<>', settingPassword ? 'invited' : 'deactivated')
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

/**
 * Starts a session for an operator who is `active` now. `FOR SHARE` makes a deactivation that has
 * changed the status but not yet committed hold this insert until it does, so the insert then sees
 * `deactivated` and creates nothing. Only the hash of the cookie's ID is stored.
 */
export async function insertOperatorSession(
  db: Db,
  { idHash, operatorId, at }: { idHash: Buffer; operatorId: string; at: Date },
): Promise<boolean> {
  const result = await db
    .insertInto('operator_sessions')
    .columns(['id_hash', 'operator_id', 'created_at', 'last_seen_at'])
    .expression(
      db
        .selectFrom('operators')
        .select([
          sql<Buffer>`${idHash}::bytea`.as('id_hash'),
          'id',
          sql<Date>`${at}::timestamptz`.as('created_at'),
          sql<Date>`${at}::timestamptz`.as('last_seen_at'),
        ])
        .where('id', '=', operatorId)
        .where('status', '=', 'active')
        .forShare(),
    )
    .executeTakeFirst();
  return result.numInsertedOrUpdatedRows === 1n;
}

/** The operator as the signed-in reply shows it. */
export async function findOperatorMe(db: Db, operatorId: string) {
  return db
    .selectFrom('operators')
    .select(['id', 'email', 'name', 'role'])
    .where('id', '=', operatorId)
    .executeTakeFirst();
}

/** The operator a sign-in email belongs to, with what the password and code checks need. */
export async function findOperatorLoginAccount(db: Db, email: string) {
  const row = await db
    .selectFrom('operators')
    .select(['id', 'status', 'password_hash', 'totp_secret', 'totp_last_step'])
    .where('email', '=', email)
    .executeTakeFirst();
  if (!row) return null;
  return {
    operatorId: row.id,
    status: row.status,
    passwordHash: row.password_hash,
    sealedSecret: row.totp_secret,
    lastStep: row.totp_last_step === null ? null : Number(row.totp_last_step),
  };
}

/**
 * Records the step of a code that was just accepted; false when that step, or a later one, is
 * already recorded, or when the secret it was checked against is no longer the operator's (an
 * Owner's reset cleared it). The tests are in the write, so of two sign-ins using one code at once,
 * the second waits on the row, then finds the step used.
 */
export async function useOperatorStep(
  db: Db,
  operatorId: string,
  step: number,
  sealedSecret: string,
) {
  const result = await db
    .updateTable('operators')
    .set({ totp_last_step: step })
    .where('id', '=', operatorId)
    .where('totp_secret', '=', sealedSecret)
    .where((eb) =>
      eb.or([eb('totp_last_step', 'is', null), eb('totp_last_step', '<', String(step))]),
    )
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

/** The session a cookie's ID hash belongs to, with its operator's status and role. */
export async function findOperatorSessionByHash(db: Db, idHash: Buffer) {
  const row = await db
    .selectFrom('operator_sessions as s')
    .innerJoin('operators as o', 'o.id', 's.operator_id')
    .select(['s.operator_id', 's.created_at', 's.last_seen_at', 'o.status', 'o.role'])
    .where('s.id_hash', '=', idHash)
    .executeTakeFirst();
  return row
    ? {
        operatorId: row.operator_id,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        operatorStatus: row.status,
        role: row.role,
      }
    : null;
}

/** Records that a session was used at `at`, which restarts its idle limit; never moves it back. */
export async function touchOperatorSession(db: Db, idHash: Buffer, at: Date) {
  await db
    .updateTable('operator_sessions')
    .set({ last_seen_at: sql`greatest(last_seen_at, ${at})` })
    .where('id_hash', '=', idHash)
    .execute();
}

/** Deletes sessions idle since `idleBefore` or older, or created at `createdBefore` or older; returns the count. */
export async function deleteDeadOperatorSessions(db: Db, idleBefore: Date, createdBefore: Date) {
  const result = await db
    .deleteFrom('operator_sessions')
    .where('id_hash', 'in', (eb) =>
      eb
        .selectFrom('operator_sessions')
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

/** Ends one session (sign-out); returns the operator it belonged to, or null when it was gone. */
export async function deleteOperatorSession(db: Db, idHash: Buffer) {
  const row = await db
    .deleteFrom('operator_sessions')
    .where('id_hash', '=', idHash)
    .returning('operator_id')
    .executeTakeFirst();
  return row?.operator_id ?? null;
}

/**
 * One page of the operator record, newest first. The ID breaks a tie between events at the same
 * instant, so the `(at, id)` keyset neither drops nor repeats one at a page boundary.
 */
export async function findOperatorEvents(
  db: Db,
  query: {
    operatorId: string | null;
    tenantId: string | null;
    after: { at: Date; id: string } | null;
    limit: number;
  },
) {
  let rows = db
    .selectFrom('operator_events as e')
    .leftJoin('operators as o', 'o.id', 'e.operator_id')
    .select([
      'e.id',
      'e.action',
      'e.operator_id',
      'o.name as operator_name',
      'e.tenant_id',
      'e.target_type',
      'e.target_id',
      'e.data',
      'e.at',
    ]);
  if (query.operatorId) rows = rows.where('e.operator_id', '=', query.operatorId);
  if (query.tenantId) rows = rows.where('e.tenant_id', '=', query.tenantId);
  const { after } = query;
  if (after) {
    rows = rows.where((eb) => eb(eb.refTuple('e.at', 'e.id'), '<', eb.tuple(after.at, after.id)));
  }
  return rows.orderBy('e.at', 'desc').orderBy('e.id', 'desc').limit(query.limit).execute();
}

const OPERATOR_COLUMNS = [
  'id',
  'email',
  'name',
  'role',
  'status',
  'totp_secret',
  'created_at',
  'deactivated_at',
] as const;

type OperatorRow = {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
  totp_secret: string | null;
  created_at: Date;
  deactivated_at: Date | null;
};

/** An operator as the contract's `Operator` shows it; no secret or hash leaves the database layer. */
export function operatorView(row: OperatorRow) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    status: row.status,
    authenticatorLinked: row.totp_secret !== null,
    createdAt: row.created_at.toISOString(),
    deactivatedAt: row.deactivated_at === null ? null : row.deactivated_at.toISOString(),
  };
}

export async function findOperatorView(db: Db, operatorId: string) {
  const row = await db
    .selectFrom('operators')
    .select(OPERATOR_COLUMNS)
    .where('id', '=', operatorId)
    .executeTakeFirst();
  return row ? operatorView(row) : null;
}

/** One page of operators, oldest first; the ID breaks a tie between accounts made at one instant. */
export async function findOperatorPage(
  db: Db,
  query: { after: { at: Date; id: string } | null; limit: number },
) {
  let rows = db.selectFrom('operators').select(OPERATOR_COLUMNS);
  const { after } = query;
  if (after) {
    rows = rows.where((eb) =>
      eb(eb.refTuple('created_at', 'id'), '>', eb.tuple(after.at, after.id)),
    );
  }
  const found = await rows.orderBy('created_at').orderBy('id').limit(query.limit).execute();
  return found.map((row) => ({ ...operatorView(row), createdAtDate: row.created_at }));
}

/**
 * Locks the acting operator, the target operator, and every Owner row `FOR NO KEY UPDATE` in one
 * statement, in ID order, and returns the three facts a command judges on. One statement in one
 * order is what lets two Owner commands aimed at each other wait in a line instead of in a circle,
 * and what makes the actor's right to act and the count of active Owners read from these rows ones
 * nobody can change until this transaction ends. The actor and the target are each null when no
 * such operator exists (the actor is an Owner row unless it was demoted meanwhile).
 */
export async function lockOwnerCommandRows(db: Db, ids: { actorId: string; targetId: string }) {
  const { actorId, targetId } = ids;
  const rows = await db
    .selectFrom('operators')
    .select(['id', 'role', 'status'])
    .where((eb) => eb.or([eb('role', '=', 'owner'), eb('id', 'in', [actorId, targetId])]))
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
  const stateOf = (id: string) => {
    const row = rows.find((candidate) => candidate.id === id);
    return row ? { role: row.role, status: row.status } : null;
  };
  return {
    actor: stateOf(actorId),
    target: stateOf(targetId),
    activeOwnersOtherThanTarget: rows.filter(
      (row) => row.id !== targetId && row.role === 'owner' && row.status === 'active',
    ).length,
  };
}

/**
 * Locks the given operator rows `FOR NO KEY UPDATE` in one statement, in ID order, and returns the
 * role and status of each that exists. A command that needs its actor and one target locks them
 * together here: taking the actor on its own first would meet an Owner command (which locks every
 * Owner row in ID order) in a circle.
 */
export async function lockOperatorRows(db: Db, ids: readonly string[]) {
  const rows = await db
    .selectFrom('operators')
    .select(['id', 'role', 'status'])
    .where('id', 'in', [...ids])
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
  return new Map(rows.map((row) => [row.id, { role: row.role, status: row.status }]));
}

export async function setOperatorRole(db: Db, operatorId: string, role: OperatorRole) {
  await db.updateTable('operators').set({ role }).where('id', '=', operatorId).execute();
}

export async function markOperatorDeactivated(db: Db, operatorId: string, at: Date) {
  await db
    .updateTable('operators')
    .set({ status: 'deactivated', deactivated_at: at })
    .where('id', '=', operatorId)
    .execute();
}

/** Clears the authenticator secret and the used step; the password stays for the relink. */
export async function clearOperatorFactor(db: Db, operatorId: string) {
  await db
    .updateTable('operators')
    .set({ totp_secret: null, totp_last_step: null })
    .where('id', '=', operatorId)
    .execute();
}

export async function deleteOperatorLinksOf(db: Db, operatorId: string) {
  await db.deleteFrom('operator_links').where('operator_id', '=', operatorId).execute();
}

export async function deleteOperatorSessionsOf(db: Db, operatorId: string) {
  await db.deleteFrom('operator_sessions').where('operator_id', '=', operatorId).execute();
}
