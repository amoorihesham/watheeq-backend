import type { Db } from '../platform/db/db.ts';

/** Pending operator emails whose time has come, oldest first (same order as `selectDueEmailIds`). */
export async function selectDueOperatorEmailIds(db: Db, now: Date, limit: number) {
  const rows = await db
    .selectFrom('operator_outbox_emails')
    .select('id')
    .where('status', '=', 'pending')
    .where('next_attempt_at', '<=', now)
    .orderBy('next_attempt_at')
    .orderBy('id')
    .limit(limit)
    .execute();
  return rows.map((row) => ({ id: row.id }));
}

/** The email with its recipient's address and status, read now, so a deactivation is seen. */
export async function findOperatorEmail(db: Db, id: string) {
  const row = await db
    .selectFrom('operator_outbox_emails as e')
    .innerJoin('operators as o', 'o.id', 'e.operator_id')
    .select([
      'e.template',
      'e.link_path',
      'e.attempts',
      'e.status',
      'o.email',
      'o.status as operator_status',
    ])
    .where('e.id', '=', id)
    .executeTakeFirst();
  if (!row) return null;
  return {
    template: row.template,
    linkPath: row.link_path ?? '',
    attempts: row.attempts,
    status: row.status,
    email: row.email,
    operatorDeactivated: row.operator_status === 'deactivated',
  };
}

export async function markOperatorEmailSent(db: Db, id: string, at: Date) {
  await db
    .updateTable('operator_outbox_emails')
    .set((eb) => ({
      status: 'sent',
      attempts: eb('attempts', '+', 1),
      sent_at: at,
      link_path: null,
      last_error_code: null,
    }))
    .where('id', '=', id)
    .execute();
}

export async function markOperatorEmailRetry(
  db: Db,
  id: string,
  attempts: number,
  errorCode: string,
  nextAttemptAt: Date,
) {
  await db
    .updateTable('operator_outbox_emails')
    .set({ attempts, last_error_code: errorCode, next_attempt_at: nextAttemptAt })
    .where('id', '=', id)
    .execute();
}

export async function markOperatorEmailFailed(
  db: Db,
  id: string,
  attempts: number,
  errorCode: string,
) {
  await db
    .updateTable('operator_outbox_emails')
    .set({ status: 'failed', attempts, last_error_code: errorCode, link_path: null })
    .where('id', '=', id)
    .execute();
}
