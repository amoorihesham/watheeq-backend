import { sql } from 'kysely';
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

export async function insertOperatorOutboxEmail(
  db: Db,
  email: { operatorId: string; template: string; linkPath: string; at: Date },
) {
  await db
    .insertInto('operator_outbox_emails')
    .values({
      operator_id: email.operatorId,
      template: email.template,
      link_path: email.linkPath,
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

/**
 * The only templates sent for a quiet tenant: the ones its people need to sign in (ADR 0017,
 * FR-O5.2); `account_exists` is sign-in help, the answer to a sign-up on an address that has one.
 */
export const SENT_WHILE_QUIET: readonly EmailTemplate[] = [
  'reset_password',
  'verify_email',
  'account_exists',
];

/** The tenants with a pending email due that a quiet tenant would hold. */
export async function selectTenantsWithDueHeldEmails(db: Db, now: Date): Promise<string[]> {
  const rows = await db
    .selectFrom('outbox_emails')
    .select('tenant_id')
    .distinct()
    .where('status', '=', 'pending')
    .where('next_attempt_at', '<=', now)
    .where('template', 'not in', [...SENT_WHILE_QUIET])
    .execute();
  return rows.map((row) => row.tenant_id);
}

/** Pending emails whose time has come, oldest first, so a backlog drains in the order it formed. */
export async function selectDueEmailIds(
  db: Db,
  now: Date,
  limit: number,
  quietTenantIds: readonly string[],
) {
  let query = db
    .selectFrom('outbox_emails')
    .select(['tenant_id', 'id'])
    .where('status', '=', 'pending')
    .where('next_attempt_at', '<=', now);
  // A quiet tenant still gets its sign-in emails; everything else waits for it to open.
  if (quietTenantIds.length > 0) {
    query = query.where((eb) =>
      eb.or([
        eb('tenant_id', 'not in', [...quietTenantIds]),
        eb('template', 'in', [...SENT_WHILE_QUIET]),
      ]),
    );
  }
  const rows = await query.orderBy('next_attempt_at').orderBy('id').limit(limit).execute();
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
  /** True while the person is deactivated: no email goes to them (FR-8.6). */
  recipientDeactivated: boolean;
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
      'u.status as user_status',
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
    recipientDeactivated: row.user_status === 'deactivated',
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

export type NotificationKey = { at: Date; id: string };

/**
 * One person's notifications, newest first, after the cursor's key.
 * The reference is read from the request now, like the email sweep does, so the notification row
 * never holds anything about the request (migration 0010). Same-instant rows, which one command
 * writes together, are ordered by ID so a page boundary never splits or repeats them.
 */
export function findNotificationsPage(
  db: Db,
  tenantId: string,
  userId: string,
  {
    unreadOnly,
    after,
    limit,
  }: { unreadOnly: boolean; after: NotificationKey | null; limit: number },
) {
  let rows = db
    .selectFrom('notifications as n')
    .leftJoin('requests as r', (join) =>
      join.onRef('r.tenant_id', '=', 'n.tenant_id').onRef('r.id', '=', 'n.request_id'),
    )
    .select(['n.id', 'n.kind', 'n.request_id', 'r.reference', 'n.created_at', 'n.read_at'])
    .where('n.tenant_id', '=', tenantId)
    .where('n.user_id', '=', userId);
  if (unreadOnly) rows = rows.where('n.read_at', 'is', null);
  if (after) {
    rows = rows.where(sql<boolean>`(n.created_at, n.id) < (${after.at}, ${after.id}::uuid)`);
  }
  return rows.orderBy('n.created_at', 'desc').orderBy('n.id', 'desc').limit(limit).execute();
}

/** How many of this person's notifications are unread, whatever page is being shown. */
export async function countUnread(db: Db, tenantId: string, userId: string): Promise<number> {
  const row = await db
    .selectFrom('notifications')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('read_at', 'is', null)
    .executeTakeFirstOrThrow();
  return Number(row.count);
}

/**
 * Marks one of this person's notifications read; reading it again keeps the first time.
 * The time is never before the notification's own: another app instance whose clock runs a
 * little behind the one that wrote it would otherwise break `notifications_read_after_created`.
 * Returns false when no such notification is theirs, so someone else's ID is indistinguishable
 * from one that does not exist.
 */
export async function markRead(
  db: Db,
  tenantId: string,
  userId: string,
  id: string,
  at: Date,
): Promise<boolean> {
  const result = await db
    .updateTable('notifications')
    .set({ read_at: sql<Date>`coalesce(read_at, greatest(created_at, ${at}))` })
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('id', '=', id)
    .executeTakeFirst();
  return result.numUpdatedRows > 0n;
}

/**
 * Deletes the person's emails still waiting to be sent, and every in-app notification they have.
 * A sent email stays: it holds a user ID and no address or text (migration 0002), like the record
 * of changes.
 */
export async function deleteNoticesOf(db: Db, tenantId: string, userId: string) {
  await db
    .deleteFrom('outbox_emails')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('status', '=', 'pending')
    .execute();
  await db
    .deleteFrom('notifications')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .execute();
}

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

/**
 * Queues a contact email; one with the same tenant, template, end date, and address is already
 * there, so a retried step queues nothing twice. Returns whether a row was written.
 */
export async function insertContactOutboxEmail(
  db: Db,
  email: {
    tenantId: string;
    recipientEmail: string;
    locale: Locale;
    template: string;
    endsOn: string;
    at: Date;
  },
): Promise<boolean> {
  const row = await db
    .insertInto('contact_outbox_emails')
    .values({
      tenant_id: email.tenantId,
      recipient_email: email.recipientEmail,
      locale: email.locale,
      template: email.template,
      ends_on: email.endsOn,
      next_attempt_at: email.at,
      created_at: email.at,
    })
    .onConflict((oc) => oc.constraint('contact_outbox_emails_once').doNothing())
    .returning('id')
    .executeTakeFirst();
  return row !== undefined;
}

/** Pending contact emails whose time has come, oldest first. Quiet tenants are not held: a read-only tenant gets its export notice. */
export async function selectDueContactEmailIds(db: Db, now: Date, limit: number) {
  const rows = await db
    .selectFrom('contact_outbox_emails')
    .select('id')
    .where('status', '=', 'pending')
    .where('next_attempt_at', '<=', now)
    .orderBy('next_attempt_at')
    .orderBy('id')
    .limit(limit)
    .execute();
  return rows.map((row) => ({ id: row.id }));
}

/** The email with the tenant's name and dates, read now: the row itself holds none of them. */
export async function findContactEmail(db: Db, id: string) {
  const row = await db
    .selectFrom('contact_outbox_emails as e')
    .innerJoin('tenants as t', 't.id', 'e.tenant_id')
    .select([
      'e.template',
      'e.recipient_email',
      'e.locale',
      'e.ends_on',
      'e.attempts',
      'e.status',
      't.name as tenant_name',
      't.ends_on as tenant_ends_on',
      't.deleted_at',
      't.backups_expire_on',
    ])
    .where('e.id', '=', id)
    .executeTakeFirst();
  if (!row) return null;
  return {
    template: row.template,
    to: row.recipient_email,
    locale: row.locale,
    endsOn: row.ends_on,
    attempts: row.attempts,
    status: row.status,
    tenantName: row.tenant_name,
    tenantEndsOn: row.tenant_ends_on,
    deletedAt: row.deleted_at,
    backupsExpireOn: row.backups_expire_on,
  };
}

export async function markContactEmailSent(db: Db, id: string, at: Date) {
  await db
    .updateTable('contact_outbox_emails')
    .set((eb) => ({
      status: 'sent',
      attempts: eb('attempts', '+', 1),
      sent_at: at,
      last_error_code: null,
    }))
    .where('id', '=', id)
    .execute();
}

export async function markContactEmailRetry(
  db: Db,
  id: string,
  attempts: number,
  errorCode: string,
  nextAttemptAt: Date,
) {
  await db
    .updateTable('contact_outbox_emails')
    .set({ attempts, last_error_code: errorCode, next_attempt_at: nextAttemptAt })
    .where('id', '=', id)
    .execute();
}

export async function markContactEmailFailed(
  db: Db,
  id: string,
  attempts: number,
  errorCode: string,
) {
  await db
    .updateTable('contact_outbox_emails')
    .set({ status: 'failed', attempts, last_error_code: errorCode })
    .where('id', '=', id)
    .execute();
}

/** Deletes sent and failed contact emails whose sent time, or last attempt for a failed one, is before `before`. */
export async function deleteOldContactEmails(db: Db, before: Date): Promise<number> {
  const result = await db
    .deleteFrom('contact_outbox_emails')
    .where('status', '<>', 'pending')
    .where((eb) => eb.fn.coalesce('sent_at', 'next_attempt_at'), '<', before)
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}

/** Deletes every export notice of one end date, whatever its state; the next export for that date gets its own. */
export async function deleteExportNoticesOf(db: Db, tenantId: string, endsOn: string) {
  await db
    .deleteFrom('contact_outbox_emails')
    .where('tenant_id', '=', tenantId)
    .where('template', '=', 'tenant_export_ready')
    .where('ends_on', '=', endsOn)
    .execute();
}

/** Deletes the person's invitation emails still waiting to be sent; a sent one stays. */
export async function deletePendingInviteEmailsOf(db: Db, tenantId: string, userId: string) {
  await db
    .deleteFrom('outbox_emails')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('template', '=', 'user_invited')
    .where('status', '=', 'pending')
    .execute();
}

/**
 * The contacts owed the export notice: one row per contact of every live tenant whose export for
 * its current end date is ready and whose read-only window is open (`ends_on` in `window`). A
 * contact added after the first notice shows up here and gets one of their own. One query for
 * the whole pass.
 */
export function findExportNoticeRecipients(db: Db, window: { from: string; to: string }) {
  return db
    .selectFrom('tenants')
    .innerJoin('tenant_exports', (join) =>
      join
        .onRef('tenant_exports.tenant_id', '=', 'tenants.id')
        .onRef('tenant_exports.ends_on', '=', 'tenants.ends_on'),
    )
    .innerJoin('customer_contacts', 'customer_contacts.tenant_id', 'tenants.id')
    .select([
      'tenants.id as tenantId',
      'tenants.ends_on as endsOn',
      'customer_contacts.email as email',
      'customer_contacts.locale as locale',
    ])
    .where('tenant_exports.status', '=', 'ready')
    .where('tenants.deleted_at', 'is', null)
    .where('tenants.ends_on', '>=', window.from)
    .where('tenants.ends_on', '<=', window.to)
    .orderBy('tenants.id')
    .orderBy('customer_contacts.id')
    .execute();
}

/**
 * The contacts owed a deletion reminder: one row per contact of every live tenant whose end date is
 * in `[from, to]`. One query for the whole pass, whatever the number of tenants.
 */
export function findReminderRecipients(db: Db, endDates: { from: string; to: string }) {
  return db
    .selectFrom('tenants')
    .innerJoin('customer_contacts', 'customer_contacts.tenant_id', 'tenants.id')
    .select([
      'tenants.id as tenantId',
      'tenants.ends_on as endsOn',
      'customer_contacts.email as email',
      'customer_contacts.locale as locale',
    ])
    .where('tenants.deleted_at', 'is', null)
    .where('tenants.ends_on', '>=', endDates.from)
    .where('tenants.ends_on', '<=', endDates.to)
    .orderBy('tenants.id')
    .orderBy('customer_contacts.id')
    .execute();
}
