import type { Db } from '../platform/db/db.ts';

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
