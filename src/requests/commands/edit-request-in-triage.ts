import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import type { Priority } from '../../platform/db/schema.ts';
import { canEdit } from '../core/policies.ts';
import { currentDefinition, type ServiceTypeKey } from '../core/service-types.ts';
import { triageEditErrors } from '../core/submission.ts';
import { updateConfirmedFields } from '../queries.ts';
import { findVisibleRequestForUpdate } from '../visibility.ts';

/** The `TriageEditInput` body, already checked against the contract's schema. */
export type TriageEditInput = {
  serviceType: ServiceTypeKey;
  priority: Priority;
  urgentReason: string | null;
  subject: string;
  description: string;
};

/**
 * The GC confirms or corrects a request while triaging it (FR-4.3, FR-4.5).
 *
 * Every field is sent, and the sent values become the confirmed ones; the requester's own
 * values stay in `requested_*`. A new service type moves the request to that type's current
 * definition at its first stage, since the old type's stages mean nothing for the new one;
 * the same type keeps its stage pointer. The notice clock is not touched (FR-4.7).
 *
 * The checks run after the row lock, in the order that tells the caller the truth:
 * 404 if they cannot see it, 409 if it left triage (a GC who lost a race to an accept),
 * 403 if they may not triage, then 422 for the field rules, including that the type cannot
 * become `investigation`: the GC rejects the request and logs the investigation instead.
 */
export async function editRequestInTriage(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  requestId: string,
  input: TriageEditInput,
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const request = await findVisibleRequestForUpdate(tx, actor, requestId);
    if (!request) throw new Refusal('not_found', 'not_found');
    if (request.state !== 'waiting_triage') throw new Refusal('conflict', 'not_in_triage');
    const policyRequest = {
      requesterId: request.requester_id,
      sectionManagerId: await findManagerOfStamp(tx, actor.tenantId, request.section_id),
      handlerId: request.handler_id,
      state: request.state,
      stageKey: request.stage_key,
    };
    if (!canEdit(actor, policyRequest)) throw new Refusal('forbidden', 'forbidden');
    const errors = triageEditErrors(
      currentDefinition(request.service_type),
      currentDefinition(input.serviceType),
      input,
    );
    if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });

    const typeChanged = input.serviceType !== request.service_type;
    let pointer = { definitionVersion: request.definition_version, stageKey: request.stage_key };
    if (typeChanged) {
      const definition = currentDefinition(input.serviceType);
      const firstStage = definition.stages[0];
      if (!firstStage) throw new Error(`${definition.key} has no stages`);
      pointer = { definitionVersion: definition.version, stageKey: firstStage.key };
    }

    await updateConfirmedFields(tx, actor.tenantId, request.id, {
      serviceType: input.serviceType,
      ...pointer,
      priority: input.priority,
      urgentReason: input.urgentReason,
      subject: input.subject,
      description: input.description,
    });

    // Field names only: the text itself never goes into the audit record (ADR 0005).
    const changedFields = [
      typeChanged && 'serviceType',
      input.priority !== request.confirmed_priority && 'priority',
      input.urgentReason !== request.confirmed_urgent_reason && 'urgentReason',
      input.subject !== request.confirmed_subject && 'subject',
      input.description !== request.confirmed_description && 'description',
    ].filter((field): field is string => field !== false);
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'request.edited',
        targetType: 'request',
        targetId: request.id,
        data: { serviceType: input.serviceType, priority: input.priority, changedFields },
      },
    );
  });
}
