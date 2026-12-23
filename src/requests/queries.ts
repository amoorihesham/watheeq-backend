import { sql } from 'kysely';
import type { Role } from '../core/permissions.ts';
import type { Db } from '../platform/db/db.ts';
import type {
  EscalationLevel,
  Priority,
  RequestChannel,
  RequestOutcome,
  ServiceType,
} from '../platform/db/schema.ts';
import { referenceYear } from './core/reference-year.ts';
import type { StoredPause } from './core/request-clock.ts';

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

/**
 * Who logged the request. Both fields are set together or both are null; the database checks it
 * too, and the type makes the half-set pair impossible to write.
 */
type Logging =
  | { loggedBy: null; requesterWasActive?: null }
  | { loggedBy: string; requesterWasActive: boolean };

/**
 * Where the request starts. A request logged and accepted in one step (FR-3.7) is `open` with its
 * acceptance; any other starts in triage with none. The database checks the pairing too.
 */
type Start =
  | { state: 'waiting_triage'; acceptance?: undefined }
  | { state: 'open'; acceptance: Acceptance };

export type NewRequest = {
  tenantId: string;
  reference: { year: number; number: number };
  requesterId: string;
  channel: RequestChannel | null;
  serviceType: ServiceType;
  definitionVersion: number;
  stageKey: string;
  noticeMinutes: number;
  priority: Priority;
  urgentReason: string | null;
  subject: string;
  description: string;
  submittedAt: Date;
} & Logging &
  Start;

export type Acceptance = {
  handlerId: string;
  /** The handler's section at this moment (Q3), null for a section-less handler or an investigation. */
  sectionId: string | null;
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
      requester_was_active: row.requesterWasActive ?? null,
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
      ...(row.acceptance && {
        handler_id: row.acceptance.handlerId,
        section_id: row.acceptance.sectionId,
        accepted_at: row.acceptance.acceptedAt,
        sla_minutes: row.acceptance.slaMinutes,
      }),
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

/** Up to `limit` requests of the tenant after this ID, by ID, in every column; the tenant export reads them all this way. */
export function findRequestsAfter(db: Db, tenantId: string, afterId: string | null, limit: number) {
  let rows = db.selectFrom('requests').selectAll().where('tenant_id', '=', tenantId);
  if (afterId !== null) rows = rows.where('id', '>', afterId);
  return rows.orderBy('id').limit(limit).execute();
}

/** The files sent with a request, oldest first. */
export async function findRequestAttachments(db: Db, tenantId: string, requestId: string) {
  return (
    db
      .selectFrom('attachments')
      .select(['id', 'filename', 'content_type', 'size_bytes', 'storage_key', 'uploaded_at'])
      .where('tenant_id', '=', tenantId)
      .where('request_id', '=', requestId)
      // A message's files belong to that message; the request lists only what was sent with it.
      .where('message_id', 'is', null)
      .orderBy('uploaded_at')
      .orderBy('id')
      .execute()
  );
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
 *
 * Shared on purpose by reassign, accept, and log-and-accept (`createRequest` with `acceptNow`):
 * each ends in a write that gives a user a request, so each must queue behind a removal of that
 * user's role. Each has its own race test against the real `removeRole`; this guard is what
 * all three prove.
 *
 * The user row is read `FOR SHARE` first, in its own statement. A role removal holds that row
 * `FOR NO KEY UPDATE` while it deletes the grant and hands the user's work over, so an assignment that
 * reads the user either waits for the removal and then sees the grant gone, or commits first and
 * the removal's handover then finds the new request. The grants are read in a second statement
 * on purpose: one statement that waits for the lock keeps the snapshot it started with and would
 * still see the grant the removal just deleted. This takes the request lock first, then the user
 * lock; the removal takes the user lock, then only requests already held by that user.
 */
export async function findAssignableUser(
  db: Db,
  tenantId: string,
  userId: string,
  roles: readonly Role[],
  now: Date,
) {
  if (!db.isTransaction) throw new Error('findAssignableUser needs a transaction');
  await db
    .selectFrom('users')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .forShare()
    .executeTakeFirst();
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
      section_id: fields.sectionId,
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
 * Gives an open request another handler (FR-4.9) and the section that handler is in now (Q3), and
 * changes nothing else: the deadline is computed from `accepted_at`, `sla_minutes`, and the
 * pauses, so leaving them alone is what keeps the clock. `sectionId` is required so a path that
 * sets a handler cannot compile without deciding the stamp; the GC and a section-less handler are
 * null. The caller holds the row lock and has made every check. The database still refuses
 * an open request without a handler (migration 0011).
 */
export async function updateRequestHandler(
  db: Db,
  tenantId: string,
  requestId: string,
  handlerId: string,
  sectionId: string | null,
) {
  await db
    .updateTable('requests')
    .set({ handler_id: handlerId, section_id: sectionId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', requestId)
    .executeTakeFirstOrThrow();
}

/** Moves a request to another requester; the caller holds the request lock (FR-8.8). */
export async function updateRequestRequester(
  db: Db,
  tenantId: string,
  requestId: string,
  requesterId: string,
) {
  await db
    .updateTable('requests')
    .set({ requester_id: requesterId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', requestId)
    .executeTakeFirstOrThrow();
}

/**
 * Locks every open request `userId` handles, in ID order, and returns what the clock and the
 * escalation rule need. The order is fixed so two handovers that overlap lock in the same order.
 * Waiting-triage requests have no handler, so only open requests can match.
 */
export function lockOpenRequestsOfHandler(db: Db, tenantId: string, userId: string) {
  if (!db.isTransaction) throw new Error('lockOpenRequestsOfHandler needs a transaction');
  return db
    .selectFrom('requests')
    .select([
      'id',
      'state',
      'stage_key',
      'requester_id',
      'section_id',
      'submitted_at',
      'notice_minutes',
      'accepted_at',
      'sla_minutes',
    ])
    .where('tenant_id', '=', tenantId)
    .where('handler_id', '=', userId)
    .where('state', '=', 'open')
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
}

type ApprovalScope =
  | { sectionId: string }
  | { requestIds: readonly string[] }
  | { allInTenant: true };

function approvalRequestsOf(db: Db, tenantId: string, scope: ApprovalScope) {
  const query = db
    .selectFrom('requests')
    .select(['id', 'handler_id', 'requester_id', 'section_id'])
    .where('tenant_id', '=', tenantId)
    .where('state', '=', 'open')
    .where('stage_key', '=', 'approval');
  if ('allInTenant' in scope) return query.orderBy('id');
  const scoped =
    'sectionId' in scope
      ? query.where('section_id', '=', scope.sectionId)
      : query.where('id', 'in', scope.requestIds.length > 0 ? scope.requestIds : [null as never]);
  return scoped.orderBy('id');
}

/**
 * The open requests sitting in Approval for one section's stamp, a list of request IDs, or the
 * whole tenant, in ID order, with the handler, requester, and stamp that decide each one's
 * approver. A plain read.
 */
export function findApprovalRequests(db: Db, tenantId: string, scope: ApprovalScope) {
  return approvalRequestsOf(db, tenantId, scope).execute();
}

/**
 * Like `findApprovalRequests`, but claims each row `FOR NO KEY UPDATE SKIP LOCKED`, never waiting.
 * A row another command holds right now is left out. Why it must not wait: the callers hold a user
 * or section row, and an accept holds a request and waits for a user row, so a wait here is a
 * circle (40P01); and the notice that follows inserts a row pointing at the request, which also
 * waits for its holder, so the notice is sent only for rows this transaction holds. The cost is a
 * lost notice for a request being changed at that instant (phase-8.md, deferred list).
 * `FOR NO KEY UPDATE`, not `FOR UPDATE`, so the notice's own `FOR KEY SHARE` is not blocked.
 */
export function claimApprovalRequests(db: Db, tenantId: string, scope: ApprovalScope) {
  if (!db.isTransaction) throw new Error('claimApprovalRequests needs a transaction');
  return approvalRequestsOf(db, tenantId, scope).forNoKeyUpdate().skipLocked().execute();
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

export type NewMessage = {
  tenantId: string;
  requestId: string;
  authorId: string;
  kind: 'thread' | 'internal_note' | 'question' | 'answer';
  body: string;
  createdAt: Date;
  /** Set only on an answer: the question it answers (migration 0017 refuses any other mix). */
  answersMessageId?: string;
  /** Set only on the internal note a send-back posts; both stages are stored or neither (migration 0017). */
  sendBack?: { fromStageKey: string; toStageKey: string };
};

/** Inserts a thread message, internal note, question, or answer and returns its ID. */
export async function insertMessage(db: Db, row: NewMessage) {
  const { id } = await db
    .insertInto('messages')
    .values({
      tenant_id: row.tenantId,
      request_id: row.requestId,
      author_id: row.authorId,
      kind: row.kind,
      body: row.body,
      created_at: row.createdAt,
      answers_message_id: row.answersMessageId ?? null,
      send_back_from_stage_key: row.sendBack?.fromStageKey ?? null,
      send_back_to_stage_key: row.sendBack?.toStageKey ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return id;
}

const MESSAGE_COLUMNS = [
  'id',
  'kind',
  'author_id',
  'body',
  'answers_message_id',
  'send_back_from_stage_key',
  'send_back_to_stage_key',
  'created_at',
] as const;

/**
 * One request's messages, oldest first, `limit` of them after the cursor key. An internal note is
 * left out here, in the WHERE, when the caller may not read notes: a note a requester may not
 * see is never loaded, so nothing later in the code can return it, and the page is full.
 */
export async function findMessages(
  db: Db,
  query: {
    tenantId: string;
    requestId: string;
    includeInternalNotes: boolean;
    after: { at: Date; id: string } | null;
    limit: number;
  },
) {
  let rows = db
    .selectFrom('messages')
    .select(MESSAGE_COLUMNS)
    .where('tenant_id', '=', query.tenantId)
    .where('request_id', '=', query.requestId);
  if (!query.includeInternalNotes) rows = rows.where('kind', '<>', 'internal_note');
  const { after } = query;
  if (after) {
    rows = rows.where((eb) =>
      eb(eb.refTuple('created_at', 'id'), '>', eb.tuple(after.at, after.id)),
    );
  }
  return rows.orderBy('created_at').orderBy('id').limit(query.limit).execute();
}

/** One message of a request, for the reply to a post. */
export async function findMessage(db: Db, tenantId: string, requestId: string, messageId: string) {
  return db
    .selectFrom('messages')
    .select(MESSAGE_COLUMNS)
    .where('tenant_id', '=', tenantId)
    .where('request_id', '=', requestId)
    .where('id', '=', messageId)
    .executeTakeFirst();
}

/** The files on these messages, oldest first. */
export async function findMessageAttachments(db: Db, tenantId: string, messageIds: string[]) {
  if (messageIds.length === 0) return [];
  return db
    .selectFrom('attachments')
    .select([
      'id',
      'message_id',
      'filename',
      'content_type',
      'size_bytes',
      'storage_key',
      'uploaded_at',
    ])
    .where('tenant_id', '=', tenantId)
    .where('message_id', 'in', messageIds)
    .orderBy('uploaded_at')
    .orderBy('id')
    .execute();
}

/** One request's audit events, oldest first, ties broken by event ID; `after` is the cursor's key. */
export async function findRequestHistory(
  db: Db,
  query: {
    tenantId: string;
    requestId: string;
    after: { at: Date; id: string } | null;
    limit: number;
  },
) {
  let rows = db
    .selectFrom('audit_events')
    .select(['id', 'actor_id', 'actor_kind', 'action', 'target_type', 'target_id', 'data', 'at'])
    .where('tenant_id', '=', query.tenantId)
    .where('target_type', '=', 'request')
    .where('target_id', '=', query.requestId);
  const { after } = query;
  if (after) {
    rows = rows.where((eb) => eb(eb.refTuple('at', 'id'), '>', eb.tuple(after.at, after.id)));
  }
  return rows.orderBy('at').orderBy('id').limit(query.limit).execute();
}

/** The request's open pause, or `undefined`. At most one exists: the partial unique index says so. */
export function findOpenPause(db: Db, tenantId: string, requestId: string) {
  return db
    .selectFrom('clock_pauses')
    .select(['kind', 'question_message_id'])
    .where('tenant_id', '=', tenantId)
    .where('request_id', '=', requestId)
    .where('ended_at', 'is', null)
    .executeTakeFirst();
}

/**
 * Opens the requester pause that a question starts. The partial unique index on open pauses
 * refuses it if the request already has one, whatever the code before it believed.
 */
export async function insertRequesterPause(
  db: Db,
  row: { tenantId: string; requestId: string; questionMessageId: string; startedAt: Date },
) {
  await db
    .insertInto('clock_pauses')
    .values({
      tenant_id: row.tenantId,
      request_id: row.requestId,
      kind: 'requester',
      started_at: row.startedAt,
      ended_at: null,
      next_hearing_date: null,
      question_message_id: row.questionMessageId,
    })
    .execute();
}

/**
 * Ends the request's open requester pause at `endedAt`, the instant of the answer. Called under
 * the request row lock, after the command has seen that this pause is the one being answered.
 */
export async function endRequesterPause(
  db: Db,
  row: { tenantId: string; requestId: string; questionMessageId: string; endedAt: Date },
) {
  await db
    .updateTable('clock_pauses')
    .set({ ended_at: row.endedAt })
    .where('tenant_id', '=', row.tenantId)
    .where('request_id', '=', row.requestId)
    .where('question_message_id', '=', row.questionMessageId)
    .where('ended_at', 'is', null)
    .execute();
}

/**
 * Opens the court pause that a court wait starts. Like the requester pause, the partial unique
 * index refuses it if the request already has an open pause, whatever the code before it believed.
 */
export async function insertCourtPause(
  db: Db,
  row: { tenantId: string; requestId: string; nextHearingDate: string; startedAt: Date },
) {
  await db
    .insertInto('clock_pauses')
    .values({
      tenant_id: row.tenantId,
      request_id: row.requestId,
      kind: 'court',
      started_at: row.startedAt,
      ended_at: null,
      next_hearing_date: row.nextHearingDate,
      question_message_id: null,
    })
    .execute();
}

/** Moves the hearing date of the open court pause; `started_at` stays, so the clock is untouched (Q4). */
export async function updateCourtPauseHearingDate(
  db: Db,
  row: { tenantId: string; requestId: string; nextHearingDate: string },
) {
  await db
    .updateTable('clock_pauses')
    .set({ next_hearing_date: row.nextHearingDate })
    .where('tenant_id', '=', row.tenantId)
    .where('request_id', '=', row.requestId)
    .where('kind', '=', 'court')
    .where('ended_at', 'is', null)
    .execute();
}

/**
 * Ends the request's open court pause at `endedAt`, the instant of the resume. Called under the
 * request row lock, after the command has seen that the open pause is a court one; the kind
 * filter means it can never end a question by mistake.
 */
export async function endCourtPause(
  db: Db,
  row: { tenantId: string; requestId: string; endedAt: Date },
) {
  await db
    .updateTable('clock_pauses')
    .set({ ended_at: row.endedAt })
    .where('tenant_id', '=', row.tenantId)
    .where('request_id', '=', row.requestId)
    .where('kind', '=', 'court')
    .where('ended_at', 'is', null)
    .execute();
}

/**
 * Ends the request's open pause, of either kind, at `endedAt`, the instant the request closes.
 * Close, withdraw, and approve all call this in their transaction, under the request row lock, so
 * a closed request never keeps an open pause. No open pause is a no-op.
 */
export async function endOpenPause(
  db: Db,
  row: { tenantId: string; requestId: string; endedAt: Date },
) {
  await db
    .updateTable('clock_pauses')
    .set({ ended_at: row.endedAt })
    .where('tenant_id', '=', row.tenantId)
    .where('request_id', '=', row.requestId)
    .where('ended_at', 'is', null)
    .execute();
}

/**
 * The pauses of a set of requests in one query, grouped by request, oldest first. A list page
 * passes its whole page of IDs here, so a page costs one pause query, not one per row.
 */
export async function findPausesByRequest(db: Db, tenantId: string, requestIds: string[]) {
  const byRequest = new Map<string, StoredPause[]>();
  // `IN ()` with nothing in it is not valid SQL, and there is nothing to read anyway.
  if (requestIds.length === 0) return byRequest;

  const rows = await db
    .selectFrom('clock_pauses')
    .select([
      'request_id',
      'kind',
      'started_at',
      'ended_at',
      'next_hearing_date',
      'question_message_id',
    ])
    .where('tenant_id', '=', tenantId)
    .where('request_id', 'in', requestIds)
    .orderBy('started_at')
    .execute();
  for (const row of rows) {
    const list = byRequest.get(row.request_id) ?? [];
    list.push({
      kind: row.kind,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      nextHearingDate: row.next_hearing_date,
      questionMessageId: row.question_message_id,
    });
    byRequest.set(row.request_id, list);
  }
  return byRequest;
}

/**
 * A user's email, read with no row lock (a plain read never waits for a writer). For a caller that
 * holds a request and must not touch the user's row yet (codebase.md section 7); null when none.
 */
export async function findUserEmailUnlocked(db: Db, tenantId: string, userId: string) {
  const row = await db
    .selectFrom('users')
    .select('email')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .executeTakeFirst();
  return row?.email ?? null;
}

/**
 * The tenant's user who holds this lowercase email, with the roles live at `now`, or null.
 * Only this tenant's users: a user of another tenant is reported by `isEmailHeldElsewhere`,
 * which returns nothing about them but that fact.
 */
export async function findTenantUserByEmail(db: Db, tenantId: string, email: string, now: Date) {
  let lookup = db
    .selectFrom('users')
    .select(['id', 'name', 'status', 'erased_at'])
    .where('tenant_id', '=', tenantId)
    .where('email', '=', email);
  // Inside a logging's transaction the row is read `FOR SHARE`, so a deactivation that is
  // clearing this person waits for the logging, or the logging waits and then sees the address
  // free, and never invites an account that is being cleared. The lookup endpoint reads with the
  // pool and takes no lock.
  if (db.isTransaction) lookup = lookup.forShare();
  const user = await lookup.executeTakeFirst();
  if (!user) return null;
  const grants = await db
    .selectFrom('role_grants')
    .select('role')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', user.id)
    .where((eb) => eb.or([eb('ends_at', 'is', null), eb('ends_at', '>', now)]))
    .orderBy('role')
    .execute();
  return { ...user, roles: grants.map((grant) => grant.role) };
}

/** Does a user of any other tenant hold this lowercase email? Email is unique system-wide. */
export async function isEmailHeldElsewhere(db: Db, tenantId: string, email: string) {
  const row = await db
    .selectFrom('users')
    .select('id')
    .where('tenant_id', '<>', tenantId)
    .where('email', '=', email)
    .executeTakeFirst();
  return row !== undefined;
}

/** Is this lowercase domain one of the tenant's registered email domains (FR-1.1)? */
export async function isDomainOfTenant(db: Db, tenantId: string, domain: string) {
  const row = await db
    .selectFrom('email_domains')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('domain', '=', domain)
    .executeTakeFirst();
  return row !== undefined;
}

/** Names the per-user lookup lock (migrations 7_291_001, sweep 7_291_002, auth 7_291_003 and 7_291_004). */
const LOOKUP_LOCK_CLASS = 7_291_005;

/**
 * Holds, until the transaction ends, a lock on one user's lookup count, so two lookups at the
 * same instant count one after the other and cannot both take the last free slot.
 */
export async function lockLookupsOf(db: Db, tenantId: string, userId: string) {
  const key = `${tenantId}:${userId}`;
  await sql`SELECT pg_advisory_xact_lock(${LOOKUP_LOCK_CLASS}, hashtext(${key}))`.execute(db);
}

/**
 * Forgets every lookup from `since` or before, then returns the times of the user's lookups
 * after `since`, oldest first. As for the auth counters, the prune skips rows another lookup is
 * already deleting, so users never wait on each other, and the count filters by time itself.
 */
export async function recentLookupsOf(db: Db, tenantId: string, userId: string, since: Date) {
  await db
    .deleteFrom('requester_lookups')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('requester_lookups')
        .select('id')
        .where('called_at', '<=', since)
        .forUpdate()
        .skipLocked(),
    )
    .execute();
  const rows = await db
    .selectFrom('requester_lookups')
    .select('called_at')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('called_at', '>', since)
    .orderBy('called_at')
    .execute();
  return rows.map((row) => row.called_at);
}

export async function insertLookup(db: Db, tenantId: string, userId: string, at: Date) {
  await db
    .insertInto('requester_lookups')
    .values({ tenant_id: tenantId, user_id: userId, called_at: at })
    .execute();
}

/**
 * Every request whose clock can still reach an escalation level: waiting for triage or open.
 * System-wide on purpose: only the sweep calls it, and each later read and write is scoped to the
 * row's tenant. Only the columns the escalation rule reads, sorted by tenant so the caller can load
 * pauses and fired levels one tenant at a time.
 */
export function selectEscalationCandidates(db: Db) {
  return db
    .selectFrom('requests')
    .select([
      'tenant_id',
      'id',
      'state',
      'handler_id',
      'submitted_at',
      'notice_minutes',
      'accepted_at',
      'sla_minutes',
      'section_id',
    ])
    .where('state', 'in', ['open', 'waiting_triage'])
    .orderBy('tenant_id')
    .orderBy('id')
    .execute();
}

/** The escalation levels already recorded for each of these requests of one tenant. */
export async function findFiredLevelsByRequest(db: Db, tenantId: string, requestIds: string[]) {
  const byRequest = new Map<string, EscalationLevel[]>();
  // `IN ()` with nothing in it is not valid SQL, and there is nothing to read anyway.
  if (requestIds.length === 0) return byRequest;

  const rows = await db
    .selectFrom('escalations')
    .select(['request_id', 'level'])
    .where('tenant_id', '=', tenantId)
    .where('request_id', 'in', requestIds)
    .orderBy('request_id')
    .orderBy('level')
    .execute();
  for (const row of rows) {
    const list = byRequest.get(row.request_id) ?? [];
    list.push(row.level);
    byRequest.set(row.request_id, list);
  }
  return byRequest;
}

/**
 * Locks one request for the sweep's escalation step and reads what the rule needs, as committed.
 * No actor and no visibility filter: the sweep is the system, and the row's tenant scopes it.
 * A command already holding the row (a close, an accept) makes this wait, so the state read here
 * is the one that command left. On the pool the lock would end with the statement, so that is a defect.
 */
export function lockRequestForEscalation(db: Db, tenantId: string, requestId: string) {
  if (!db.isTransaction) throw new Error('lockRequestForEscalation needs a transaction');
  return db
    .selectFrom('requests')
    .select([
      'id',
      'state',
      'handler_id',
      'submitted_at',
      'notice_minutes',
      'accepted_at',
      'sla_minutes',
      'section_id',
    ])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', requestId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/**
 * Records one escalation level as fired; true only if this call wrote the row.
 * The primary key (tenant, request, level) is the receipt: a level fired before, by an earlier
 * pass or by reassign, makes this a no-op that returns false, and only the caller that got true
 * may notify. That is what keeps a repeated or retried pass from alerting twice (FR-6.5).
 */
export async function insertEscalation(
  db: Db,
  row: { tenantId: string; requestId: string; level: EscalationLevel; at: Date },
): Promise<boolean> {
  const inserted = await db
    .insertInto('escalations')
    .values({
      tenant_id: row.tenantId,
      request_id: row.requestId,
      level: row.level,
      fired_at: row.at,
    })
    .onConflict((oc) => oc.doNothing())
    .returning('level')
    .executeTakeFirst();
  return inserted !== undefined;
}

/**
 * Clears the stamp of every request that carries this section, open and closed alike, locking
 * them in ID order first so two clearers (and the handover, which also locks in ID order) never
 * wait on each other in a circle. A caller that also deletes membership rows (`deleteSection`,
 * `appointGc`) calls a clearer before it touches them, so request locks come before membership
 * locks everywhere.
 */
export async function clearSectionStampsOf(db: Db, tenantId: string, sectionId: string) {
  if (!db.isTransaction) throw new Error('clearSectionStampsOf needs a transaction');
  const rows = await db
    .selectFrom('requests')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('section_id', '=', sectionId)
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
  if (rows.length === 0) return;
  await db
    .updateTable('requests')
    .set({ section_id: null })
    .where('tenant_id', '=', tenantId)
    .where(
      'id',
      'in',
      rows.map((row) => row.id),
    )
    .execute();
}

/**
 * Clears the stamp of every open request `userId` handles, locked in ID order like the handover.
 * For a user who becomes the GC, who is never in a section.
 */
export async function clearStampsOfOpenRequestsOf(db: Db, tenantId: string, userId: string) {
  if (!db.isTransaction) throw new Error('clearStampsOfOpenRequestsOf needs a transaction');
  const rows = await db
    .selectFrom('requests')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('handler_id', '=', userId)
    .where('state', '=', 'open')
    .where('section_id', 'is not', null)
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
  if (rows.length === 0) return;
  await db
    .updateTable('requests')
    .set({ section_id: null })
    .where('tenant_id', '=', tenantId)
    .where(
      'id',
      'in',
      rows.map((row) => row.id),
    )
    .execute();
}

/** Deletes every requester-lookup count of one user, which a cleared account no longer needs. */
export async function deleteLookupsOf(db: Db, tenantId: string, userId: string) {
  await db
    .deleteFrom('requester_lookups')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .execute();
}

/**
 * Every table with a foreign key to `requests`, and what `deleteRequestRows` does with each.
 * `test/request-children-schema.test.ts` compares this list with the database's own foreign keys,
 * so a table added later with a link to requests fails there, not in production.
 */
export const REQUEST_CHILD_TABLES = [
  'attachments', // unlinked, not deleted: the clean-up of unlinked uploads removes the files
  'clock_pauses',
  'escalations',
  'messages',
  'notifications',
  'outbox_emails',
] as const;

/**
 * Deletes a request and every row pointing at it (FR-8.12a); the caller holds the request lock and
 * has already unlinked the attachments. Pauses go before the messages they point at.
 */
export async function deleteRequestRows(db: Db, tenantId: string, requestId: string) {
  for (const table of [
    'clock_pauses',
    'escalations',
    'messages',
    'notifications',
    'outbox_emails',
  ] as const)
    await db
      .deleteFrom(table)
      .where('tenant_id', '=', tenantId)
      .where('request_id', '=', requestId)
      .execute();
  await db
    .deleteFrom('requests')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', requestId)
    .executeTakeFirstOrThrow();
}

/** Sets the body of every message the person wrote to null (Q1 (a)); the rows and their kinds stay. */
export async function clearMessageBodiesOf(db: Db, tenantId: string, userId: string) {
  await db
    .updateTable('messages')
    .set({ body: null })
    .where('tenant_id', '=', tenantId)
    .where('author_id', '=', userId)
    .execute();
}
