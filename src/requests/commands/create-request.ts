import { linkAttachments } from '../../attachments/commands/link-attachments.ts';
import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { noticeMinutesFor } from '../../organization/notice-duration.ts';
import type { Priority } from '../../platform/db/schema.ts';
import { currentDefinition, type ServiceTypeKey } from '../core/service-types.ts';
import { canSubmit, submissionErrors } from '../core/submission.ts';
import { allocateReference, insertRequest } from '../queries.ts';

/** The `CreateRequestInput` body, already checked against the contract's schema. */
export type CreateRequestInput = {
  serviceType: ServiceTypeKey;
  priority: Priority;
  urgentReason: string | null;
  subject: string;
  description: string;
  attachmentIds: string[];
  onBehalfOf: unknown;
  acceptNow: unknown;
};

/**
 * A person submits a request for themselves (FR-2.6 to FR-2.8) and gets its ID and reference back.
 *
 * Everything that can be judged without the database is judged first, so a refused submission
 * never opens a transaction. Then one transaction does the rest: it copies the notice duration
 * (FR-1.5), takes the next reference, stores the request, links the uploads, and records the
 * event. A refusal anywhere inside, such as an upload that is not the caller's, rolls all of it
 * back, including the reference counter, so no number is skipped.
 */
export async function createRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: CreateRequestInput,
): Promise<{ id: string; reference: string }> {
  // Logging on behalf and creating already assigned arrive in phase 5 (phase 1 decisions).
  // Phase 5 judges `onBehalfOf.email` with `canBeLoggedFor(onBehalfAddressOf(...))`, the rule
  // `GET /requesters/lookup` already answers with, so the check and the submit cannot disagree.
  if (input.onBehalfOf !== null || input.acceptNow !== null) {
    throw new Refusal('forbidden', 'forbidden');
  }
  if (!canSubmit(actor.permissions, input.serviceType)) {
    throw new Refusal('forbidden', 'forbidden');
  }
  const definition = currentDefinition(input.serviceType);
  const errors = submissionErrors(definition, input);
  if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });
  const firstStage = definition.stages[0];
  if (!firstStage) throw new Error(`${definition.key} has no stages`);

  return db.transaction().execute(async (tx) => {
    const at = now();
    const noticeMinutes = await noticeMinutesFor(
      tx,
      actor.tenantId,
      input.serviceType,
      input.priority,
    );
    // Taken as late as possible: the counter row stays locked until this transaction ends.
    const allocated = await allocateReference(tx, actor.tenantId, at);
    const { id, reference } = await insertRequest(tx, {
      tenantId: actor.tenantId,
      reference: allocated,
      requesterId: actor.userId,
      loggedBy: null,
      channel: null,
      state: 'waiting_triage',
      serviceType: input.serviceType,
      definitionVersion: definition.version,
      stageKey: firstStage.key,
      noticeMinutes,
      priority: input.priority,
      urgentReason: input.urgentReason,
      subject: input.subject,
      description: input.description,
      submittedAt: at,
    });
    await linkAttachments(
      { db: tx },
      {
        tenantId: actor.tenantId,
        uploadedBy: actor.userId,
        requestId: id,
        attachmentIds: input.attachmentIds,
      },
    );
    await recordAuditEvent(
      { db: tx, now },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'request.submitted',
        targetType: 'request',
        targetId: id,
        data: {
          serviceType: input.serviceType,
          priority: input.priority,
          attachmentIds: [...new Set(input.attachmentIds)],
        },
      },
    );
    // The column is generated from the year and number, so it is never null; the type cannot say so.
    if (reference === null) throw new Error(`Request ${id} has no reference`);
    return { id, reference };
  });
}
