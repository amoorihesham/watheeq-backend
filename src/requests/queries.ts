import { sql } from 'kysely';
import type { Role } from '../core/permissions.ts';
import type { Db } from '../platform/db/db.ts';
import type {
  Priority,
  RequestChannel,
  RequestOutcome,
  ServiceType,
} from '../platform/db/schema.ts';
import { referenceYear } from './core/reference-year.ts';

/**
 * Hands out the next reference number of a tenant for the Riyadh year of `at`.
 * Must run inside the transaction that inserts the request: the row lock it takes lasts until
 * that transaction ends, and that is what keeps two submissions from getting the same number.
 *
 * Why a row lock: two submissions at the same instant would both read last_number = 41 and both
 * write 42. `SELECT ... FOR UPDATE` makes the second one wait at that line until the first has
 * committed, then re-reads the row and sees 42. Each submission takes its turn on that one row.
 * Only the same tenant and year share a row, so other tenants never wait for each other.
 * If the submission fails and rolls back, the counter rolls back with it, so no number is skipped.
 */
export async function allocateReference(db: Db, tenantId: string, at: Date) {
  const year = referenceYear(at);

  // Creates the year's row on first use; a simultaneous creator is waited for, then does nothing.
  await db
    .insertInto('request_counters')
    .values({ tenant_id: tenantId, year, last_number: 0 })
    .onConflict((conflict) => conflict.columns(['tenant_id', 'year']).doNothing())
    .execute();

  const counter = await db
    .selectFrom('request_counters')
    .select('last_number')
    .where('tenant_id', '=', tenantId)
    .where('year', '=', year)
    .forUpdate()
    .executeTakeFirstOrThrow();

  const number = counter.last_number + 1;
  await db
    .updateTable('request_counters')
    .set({ last_number: number })
    .where('tenant_id', '=', tenantId)
    .where('year', '=', year)
    .execute();

  return { year, number };
}

export type NewRequest = {
  tenantId: string;
  reference: { year: number; number: number };
  requesterId: string;
  loggedBy: string | null;
  channel: RequestChannel | null;
  state: 'waiting_triage';
  serviceType: ServiceType;
  definitionVersion: number;
  stageKey: string;
  noticeMinutes: number;
  priority: Priority;
  urgentReason: string | null;
  subject: string;
  description: string;
  submittedAt: Date;
};

export type Acceptance = {
  handlerId: string;
  acceptedAt: Date;
  slaMinutes: number;
  state: 'open';
  stageKey: string;
};

/**
 * Stores a new request. Its confirmed values start equal to what the requester asked for;
 * triage changes only the confirmed ones (FR-4.3). The composite foreign keys prove the people
 * belong to the tenant.
 */
export async function insertRequest(db: Db, row: NewRequest) {
  return db
    .insertInto('requests')
    .values({
      tenant_id: row.tenantId,
      reference_year: row.reference.year,
      reference_number: row.reference.number,
      requester_id: row.requesterId,
      logged_by: row.loggedBy,
      channel: row.channel,
      state: row.state,
      service_type: row.serviceType,
      definition_version: row.definitionVersion,
      stage_key: row.stageKey,
      notice_minutes: row.noticeMinutes,
      requested_service_type: row.serviceType,
      requested_priority: row.priority,
      requested_urgent_reason: row.urgentReason,
      requested_subject: row.subject,
      requested_description: row.description,
      confirmed_priority: row.priority,
      confirmed_urgent_reason: row.urgentReason,
      confirmed_subject: row.subject,
      confirmed_description: row.description,
      submitted_at: row.submittedAt,
    })
    .returning(['id', 'reference'])
    .executeTakeFirstOrThrow();
}

/** Names of the people a request points at, for `PersonRef`; erased people have no name. */
export async function findPeople(db: Db, tenantId: string, userIds: string[]) {
  if (userIds.length === 0) return [];
  return db
    .selectFrom('users')
    .select(['id', 'name', 'erased_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', userIds)
    .execute();
}

/** The files linked to a request, oldest first. */
export async function findRequestAttachments(db: Db, tenantId: string, requestId: string) {
  return db
    .selectFrom('attachments')
    .select(['id', 'filename', 'content_type', 'size_bytes', 'uploaded_at'])
    .where('tenant_id', '=', tenantId)
    .where('request_id', '=', requestId)
    .orderBy('uploaded_at')
    .orderBy('id')
    .execute();
}

export type ConfirmedFields = {
  serviceType: ServiceType;
  definitionVersion: number;
  stageKey: string;
  priority: Priority;
  urgentReason: string | null;
  subject: string;
  description: string;
};

/**
 * Writes what legal confirmed at triage (FR-4.3). The `requested_*` columns and `notice_minutes`
 * are left alone: the first are the requester's own words, the second is the notice promise made
 * at submission (FR-4.7). The caller holds the row lock.
 */
export async function updateConfirmedFields(
  db: Db,
  tenantId: string,
  requestId: string,
  fields: ConfirmedFields,
) {
  await db
    .updateTable('requests')
    .set({
      service_type: fields.serviceType,
      definition_version: fields.definitionVersion,
      stage_key: fields.stageKey,
      confirmed_priority: fields.priority,
      confirmed_urgent_reason: fields.urgentReason,
      confirmed_subject: fields.subject,
      confirmed_description: fields.description,
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', requestId)
    .executeTakeFirstOrThrow();
}

/** Sets the stage of a request; the command has already checked the move is allowed. */
export async function updateRequestStage(
  db: Db,
  tenantId: string,
  requestId: string,
  stageKey: string,
) {
  await db
    .updateTable('requests')
    .set({ stage_key: stageKey })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', requestId)
    .executeTakeFirstOrThrow();
}

/** Closes the request: state, stage, outcome, and time together, as the closed checks require (migration 0015). */
export async function updateRequestClosed(
  db: Db,
  tenantId: string,
  requestId: string,
  closed: { outcome: RequestOutcome; closedAt: Date },
) {
  await db
    .updateTable('requests')
    .set({
      state: 'closed',
      stage_key: 'closed',
      outcome: closed.outcome,
      closed_at: closed.closedAt,
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', requestId)
    .executeTakeFirstOrThrow();
}

/**
 * The user, if they can be given a request now: an active user of the tenant holding one of
 * `roles` through a live grant (one past its `ends_at` no longer counts).
 * The caller passes `rolesWith('request.work')`, so who may work requests is decided by the
 * permission map, never by role names here (FR-R2); `listUsers` with `assignable=true` asks the
 * same question for the picker. `undefined` covers unknown, other tenant, inactive, and roleless.
 */
export function findAssignableUser(
  db: Db,
  tenantId: string,
  userId: string,
  roles: readonly Role[],
  now: Date,
) {
  return db
    .selectFrom('users')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .where('status', '=', 'active')
    .where('erased_at', 'is', null)
    .where(
      sql<boolean>`exists (
        select 1 from role_grants g
        where g.tenant_id = users.tenant_id and g.user_id = users.id
          and g.role in (${sql.join(roles)})
          and (g.ends_at is null or g.ends_at > ${now})
      )`,
    )
    .executeTakeFirst();
}

/**
 * Writes what accepting records (FR-4.5, FR-4.6): the handler, the instant the SLA clock starts,
 * the SLA duration copied from the policy (FR-1.5), the `open` state, and the stage.
 * The caller holds the row lock and has made every check. The database refuses an acceptance
 * with any of handler, `accepted_at`, or `sla_minutes` missing (migration 0011), so a mistake
 * here fails loudly instead of leaving a half-accepted request.
 */
export async function updateAcceptedRequest(
  db: Db,
  tenantId: string,
  requestId: string,
  fields: Acceptance,
) {
  await db
    .updateTable('requests')
    .set({
      handler_id: fields.handlerId,
      accepted_at: fields.acceptedAt,
      stage_key: fields.stageKey,
      state: fields.state,
      sla_minutes: fields.slaMinutes,
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', requestId)
    .executeTakeFirstOrThrow();
}

/**
 * Writes what rejecting records (FR-4.4): the `rejected` state, the trimmed reason, and its time.
 * The caller holds the row lock and has made every check. The database refuses a rejected
 * request without a reason, a reason on any other state, and a rejection of an accepted request
 * (migration 0012).
 */
export async function updateRejectedRequest(
  db: Db,
  tenantId: string,
  requestId: string,
  fields: { reason: string; rejectedAt: Date },
) {
  await db
    .updateTable('requests')
    .set({ state: 'rejected', rejection_reason: fields.reason, rejected_at: fields.rejectedAt })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', requestId)
    .executeTakeFirstOrThrow();
}
