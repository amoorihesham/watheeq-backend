import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { findManagerOfStamp } from '../legal-team/section-membership.ts';
import { findTenantAccess } from '../organization/tenant-access.ts';
import { getWorkingCalendar } from '../organization/working-calendar.ts';
import { type OpenQuestion, openQuestionOf } from './core/open-question.ts';
import {
  allowedActionsFor,
  allowedCloseOutcomesFor,
  allowedEditServiceTypesFor,
  allowedMoveTargetsFor,
  type PolicyRequest,
  seesDeadlines,
} from './core/policies.ts';
import { type RequestClock, requestClock } from './core/request-clock.ts';
import { definitionOf } from './core/service-types.ts';
import { findPausesByRequest, findPeople, findRequestAttachments } from './queries.ts';
import { visibleRequests } from './visibility.ts';

export type PersonRef = { id: string; name: string | null; erased: boolean };

/**
 * The one read behind every `RequestDetail` reply (codebase.md section 2): commands return an ID,
 * and their routes answer with this, so every endpoint shapes a request the same way.
 * It reads through the visibility builder, so anything the caller may not see is 404, never 403:
 * a 403 would confirm the request exists.
 *
 * `clock` is derived at `now()` from the tenant's live calendar for legal users and is null for
 * anyone else, the requester included (FR-2.9). `allowedActions` lists the actions whose policies,
 * the same ones the commands call, pass for this caller and request; an action enters it only
 * once its endpoint is live (`ACTION_POLICIES`). `allowedMoveTargets` and `allowedCloseOutcomes`
 * say where that move may go and how that close may end, from the request's own definition
 * version, which is the one the commands judge against. `allowedEditServiceTypes` says which types
 * that triage edit may pick, from the current definitions, which the edit command judges against.
 */
export async function getRequestDetail(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
) {
  const request = await visibleRequests(db, actor)
    .selectAll()
    .where('id', '=', requestId)
    .executeTakeFirst();
  if (!request) throw new Refusal('not_found', 'not_found');

  const personIds = [request.requester_id, request.handler_id, request.logged_by].filter(
    (id): id is string => id !== null,
  );
  const people = new Map(
    (await findPeople(db, actor.tenantId, [...new Set(personIds)])).map((person) => [
      person.id,
      person,
    ]),
  );
  const personRef = (id: string): PersonRef => {
    const person = people.get(id);
    if (!person) throw new Error(`Request ${request.id} points at a missing user`);
    const erased = person.erased_at !== null;
    return { id, name: erased ? null : person.name, erased };
  };
  const attachments = await findRequestAttachments(db, actor.tenantId, request.id);
  // The requester needs the pauses too, for `openQuestion`, though they never see a clock.
  const pauses =
    (await findPausesByRequest(db, actor.tenantId, [request.id])).get(request.id) ?? [];
  const open = pauses.find((p) => p.endedAt === null);
  const clock = seesDeadlines(actor.permissions)
    ? requestClock(
        {
          state: request.state,
          submittedAt: request.submitted_at,
          noticeMinutes: request.notice_minutes,
          acceptedAt: request.accepted_at,
          slaMinutes: request.sla_minutes,
          pauses,
        },
        await getWorkingCalendar(db, actor.tenantId),
        now(),
      )
    : null;

  const policyRequest: PolicyRequest = {
    requesterId: request.requester_id,
    sectionManagerId: await findManagerOfStamp(db, actor.tenantId, request.section_id),
    handlerId: request.handler_id,
    state: request.state,
    stageKey: request.stage_key,
    serviceType: request.service_type,
    openPause: open ? { kind: open.kind } : null,
  };
  const definition = definitionOf(request.service_type, request.definition_version);
  // A suspended or read-only tenant changes nothing, so the client is offered no action (ADR 0017).
  const readOnly = (await findTenantAccess(db, actor.tenantId, now())) !== 'open';

  return {
    id: request.id,
    reference: request.reference,
    serviceType: request.service_type,
    stageKey: request.stage_key,
    state: request.state,
    priority: request.confirmed_priority,
    subject: request.confirmed_subject,
    requester: personRef(request.requester_id),
    handler: request.handler_id ? personRef(request.handler_id) : null,
    submittedAt: request.submitted_at.toISOString(),
    clock: clock && clockReply(clock),
    definitionVersion: request.definition_version,
    urgentReason: request.confirmed_urgent_reason,
    description: request.confirmed_description,
    requested: {
      serviceType: request.requested_service_type,
      priority: request.requested_priority,
      urgentReason: request.requested_urgent_reason,
      subject: request.requested_subject,
      description: request.requested_description,
    },
    channel: request.channel,
    loggedBy: request.logged_by ? personRef(request.logged_by) : null,
    acceptedAt: request.accepted_at?.toISOString() ?? null,
    closedAt: request.closed_at?.toISOString() ?? null,
    outcome: request.outcome,
    rejectionReason: request.rejection_reason,
    attachments: attachments.map((file) => ({
      id: file.id,
      filename: file.filename,
      contentType: file.content_type,
      sizeBytes: file.size_bytes,
      uploadedAt: file.uploaded_at.toISOString(),
    })),
    openQuestion: openQuestionReply(openQuestionOf(request.state, pauses)),
    allowedActions: readOnly ? [] : allowedActionsFor(actor, policyRequest),
    allowedMoveTargets: readOnly ? [] : allowedMoveTargetsFor(actor, policyRequest, definition),
    allowedCloseOutcomes: readOnly ? [] : allowedCloseOutcomesFor(actor, policyRequest, definition),
    allowedEditServiceTypes: readOnly
      ? []
      : allowedEditServiceTypesFor(actor, policyRequest, request.service_type),
  };
}

/** The contract's `openQuestion`: the instant as ISO text. Shared with the list's `RequestSummary`. */
export function openQuestionReply(question: OpenQuestion | null) {
  return question && { messageId: question.messageId, askedAt: question.askedAt.toISOString() };
}

/** The contract's `Clock`: instants as ISO text. Shared with the list's `RequestSummary`. */
export function clockReply(clock: RequestClock) {
  return {
    kind: clock.kind,
    deadlineAt: clock.deadlineAt?.toISOString() ?? null,
    remainingWorkingMinutes: clock.remainingWorkingMinutes,
    elapsedFraction: clock.elapsedFraction,
    status: clock.status,
    pause: clock.pause && {
      kind: clock.pause.kind,
      since: clock.pause.since.toISOString(),
      nextHearingDate: clock.pause.nextHearingDate,
    },
  };
}
