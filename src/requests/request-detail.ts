import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Db } from '../platform/db/db.ts';
import { findPeople, findRequestAttachments } from './queries.ts';
import { visibleRequests } from './visibility.ts';

type PersonRef = { id: string; name: string | null; erased: boolean };

/**
 * The one read behind every `RequestDetail` reply (codebase.md section 2): commands return an ID,
 * and their routes answer with this, so every endpoint shapes a request the same way.
 * It reads through the visibility builder, so anything the caller may not see is 404, never 403:
 * a 403 would confirm the request exists.
 *
 * Phase 1 so far: `clock` is null for everyone and `allowedActions` is empty, since no action has
 * a live endpoint yet. T21 adds the clock for legal roles; requesters keep null (FR-2.9).
 * Fields whose columns arrive in phase 2 (`acceptedAt`, `closedAt`, `outcome`,
 * `rejectionReason`) are null until then.
 */
export async function getRequestDetail(db: Db, actor: Actor, requestId: string) {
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
    clock: null,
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
    acceptedAt: null,
    closedAt: null,
    outcome: null,
    rejectionReason: null,
    attachments: attachments.map((file) => ({
      id: file.id,
      filename: file.filename,
      contentType: file.content_type,
      sizeBytes: file.size_bytes,
      uploadedAt: file.uploaded_at.toISOString(),
    })),
    allowedActions: [],
  };
}
