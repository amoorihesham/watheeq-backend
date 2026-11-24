import type { Db } from '../platform/db/db.ts';
import type {
  EmailTemplate,
  Locale,
  NotificationKind,
  OutboxStatus,
} from '../platform/db/schema.ts';

export async function insertOutboxEmail(
  db: Db,
  email: {
    tenantId: string;
    userId: string;
    template: EmailTemplate;
    linkPath: string;
    requestId: string | null;
    at: Date;
  },
) {
  await db
    .insertInto('outbox_emails')
    .values({
      tenant_id: email.tenantId,
      user_id: email.userId,
      template: email.template,
      link_path: email.linkPath,
      request_id: email.requestId,
      next_attempt_at: email.at,
      created_at: email.at,
    })
    .execute();
}

export async function insertNotification(
  db: Db,
  notification: {
    tenantId: string;
    userId: string;
    kind: NotificationKind;
    requestId: string | null;
    at: Date;
  },
) {
  await db
    .insertInto('notifications')
    .values({
      tenant_id: notification.tenantId,
      user_id: notification.userId,
      kind: notification.kind,
      request_id: notification.requestId,
      created_at: notification.at,
    })
    .execute();
}

/** Pending emails whose time has come, oldest first, so a backlog drains in the order it formed. */
export async function selectDueEmailIds(db: Db, now: Date, limit: number) {
  const rows = await db
    .selectFrom('outbox_emails')
    .select(['tenant_id', 'id'])
    .where('status', '=', 'pending')
    .where('next_attempt_at', '<=', now)
    .orderBy('next_attempt_at')
    .orderBy('id')
    .limit(limit)
    .execute();
  return rows.map((row) => ({ tenantId: row.tenant_id, id: row.id }));
}

export type PendingEmail = {
  template: EmailTemplate;
  linkPath: string;
  /** The reference of the request the email is about, read now; null for an account email. */
  reference: string | null;
  attempts: number;
  status: OutboxStatus;
  /** Null once the person is erased. */
  recipient: { email: string; locale: Locale } | null;
};

export async function findEmail(
  db: Db,
  tenantId: string,
  id: string,
): Promise<PendingEmail | null> {
  const row = await db
    .selectFrom('outbox_emails as e')
    .innerJoin('users as u', (join) =>
      join.onRef('u.tenant_id', '=', 'e.tenant_id').onRef('u.id', '=', 'e.user_id'),
    )
    .leftJoin('requests as r', (join) =>
      join.onRef('r.tenant_id', '=', 'e.tenant_id').onRef('r.id', '=', 'e.request_id'),
    )
    .select([
      'e.template',
      'e.link_path',
      'e.attempts',
      'e.status',
      'r.reference',
      'u.email',
      'u.locale',
    ])
    .where('e.tenant_id', '=', tenantId)
    .where('e.id', '=', id)
    .executeTakeFirst();
  if (!row) return null;
  return {
    template: row.template,
    linkPath: row.link_path ?? '',
    reference: row.reference,
    attempts: row.attempts,
    status: row.status,
    recipient: row.email === null ? null : { email: row.email, locale: row.locale },
  };
}

export async function markSent(db: Db, tenantId: string, id: string, at: Date) {
  await db
    .updateTable('outbox_emails')
    .set((eb) => ({
      status: 'sent',
      attempts: eb('attempts', '+', 1),
      sent_at: at,
      link_path: null,
      last_error_code: null,
    }))
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .execute();
}

export async function markRetry(
  db: Db,
  tenantId: string,
  id: string,
  attempts: number,
  errorCode: string,
  nextAttemptAt: Date,
) {
  await db
    .updateTable('outbox_emails')
    .set({ attempts, last_error_code: errorCode, next_attempt_at: nextAttemptAt })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .execute();
}

export async function markFailed(
  db: Db,
  tenantId: string,
  id: string,
  attempts: number,
  errorCode: string,
) {
  await db
    .updateTable('outbox_emails')
    .set({ status: 'failed', attempts, last_error_code: errorCode, link_path: null })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .execute();
}
