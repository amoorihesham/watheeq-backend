import { sql } from 'kysely';
import type { Db } from '../platform/db/db.ts';
import type { JsonObject } from '../platform/db/schema.ts';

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
