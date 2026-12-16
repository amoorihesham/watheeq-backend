import type { Transaction } from 'kysely';
import { linkAttachments } from '../../attachments/commands/link-attachments.ts';
import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import { issueInvitation, prepareRequester } from '../../auth/commands/prepare-requester.ts';
import type { Actor } from '../../core/actor.ts';
import { type FieldError, Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { findSectionStampFor } from '../../legal-team/section-membership.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import { noticeMinutesFor } from '../../organization/notice-duration.ts';
import { slaMinutesFor } from '../../organization/sla-duration.ts';
import type { DB, Priority, RequestChannel, UserStatus } from '../../platform/db/schema.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { findTenantGcId, lockLiveGcGrant } from '../../users/tenant-gc.ts';
import {
  canAcceptNow,
  canLogInvestigation,
  canLogOnBehalf,
  onBehalfErrors,
} from '../core/on-behalf.ts';
import { currentDefinition, type ServiceTypeKey } from '../core/service-types.ts';
import { canSubmit, submissionErrors } from '../core/submission.ts';
import { isEligibleHandler } from '../handler-eligibility.ts';
import { onBehalfAddressOf } from '../on-behalf-address.ts';
import { allocateReference, insertRequest } from '../queries.ts';
import { takeLookupSlot } from './take-lookup-slot.ts';

/** The `CreateRequestInput` body, already checked against the contract's schema. */
export type CreateRequestInput = {
  serviceType: ServiceTypeKey;
  priority: Priority;
  urgentReason: string | null;
  subject: string;
  description: string;
  attachmentIds: string[];
  onBehalfOf: { email: string; name: string | null; channel: RequestChannel } | null;
  /** Log and accept in one step (FR-3.7): the handler the request is assigned to at once. */
  acceptNow: { handlerId: string } | null;
};

/** The person a request is for, as the logging found or made them. */
type LoggedFor = { userId: string; status: UserStatus };

/**
 * Finds who `onBehalfOf.email` is, or makes them, and says why not when the address cannot be
 * logged for. The address is judged by `onBehalfAddressOf` and `onBehalfErrors`, the rule
 * `GET /requesters/lookup` answers with, so the check and the submit cannot disagree; `fieldErrors`
 * are the submission's own, reported together with the address's in one 422.
 * A new address gets a prepared account. Two loggings for one new address at once race on the
 * unique email: the unique index lets one insert win and the other get nothing back
 * (`ON CONFLICT DO NOTHING`, never an error), and the loser judges the address again, now finding
 * the winner's account, as sign-up does.
 */
async function findOrPrepareRequester(
  tx: Transaction<DB>,
  at: Date,
  actor: Actor,
  onBehalf: NonNullable<CreateRequestInput['onBehalfOf']>,
  fieldErrors: FieldError[],
): Promise<LoggedFor> {
  const email = onBehalf.email.toLowerCase();
  let { address, account } = await onBehalfAddressOf(tx, actor.tenantId, email, at);
  let errors = [...fieldErrors, ...onBehalfErrors(address, onBehalf.name)];
  if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });

  if (account === null) {
    const userId = await prepareRequester(
      { db: tx, now: fixedNow(at) },
      { tenantId: actor.tenantId, email, name: onBehalf.name ?? '' },
    );
    if (userId !== null) return { userId, status: 'prepared' };
    // Lost the race: someone holds the address now, so judge it again.
    ({ address, account } = await onBehalfAddressOf(tx, actor.tenantId, email, at));
    errors = onBehalfErrors(address, onBehalf.name);
    if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });
    if (account === null)
      throw new Error('createRequest: the email conflicted but no account holds it');
  }
  return { userId: account.id, status: account.status };
}

/**
 * A person submits a request for themselves (FR-2.6 to FR-2.8), or a handler or the GC logs one
 * for someone else (FR-3.1 to FR-3.6), and gets its ID and reference back.
 *
 * Everything that can be judged without the database is judged first, so a refused submission
 * never opens a transaction. Refusals come in the contract's order: 403, then 409
 * `tenant_not_ready` (the tenant has no GC), then 429, then 422. A call that carries
 * `onBehalfOf` counts one unit against the lookup's hourly limit before it is judged further, in
 * its own transaction, so the count stays when the call is then refused.
 * Then one transaction does the rest: it finds or prepares the requester, copies the notice
 * duration (FR-1.5), takes the next reference, stores the request, links the uploads, and records
 * the event, plus the invite and the email when someone is logged for. A refusal anywhere inside,
 * such as an upload that is not the caller's, rolls all of it back, including a prepared account
 * and the reference counter, so no number is skipped.
 *
 * `acceptNow` (FR-3.7, the GC logging for someone) makes the same transaction store the request
 * already `open` at the `assigned` stage, with the notice clock ended at the submit instant, write
 * `request.logged` then `request.accepted` at that instant, and notify the handler. The handler
 * rule is accept's (`isEligibleHandler`); the requester still gets the one `request_logged` email.
 */
export async function createRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: CreateRequestInput,
): Promise<{ id: string; reference: string }> {
  const onBehalf = input.onBehalfOf;
  const acceptNow = input.acceptNow;
  // Accepting is triage, so setting `acceptNow` needs `request.triage` (403), as accept does.
  if (acceptNow !== null && !canAcceptNow(actor.permissions)) {
    throw new Refusal('forbidden', 'forbidden');
  }
  const allowed =
    onBehalf === null
      ? canSubmit(actor.permissions, input.serviceType)
      : canLogOnBehalf(actor.permissions) &&
        canLogInvestigation(actor.permissions, input.serviceType);
  if (!allowed) throw new Refusal('forbidden', 'forbidden');
  // No target resource, so the tenant's state is judged right after 403 (FR-1.10, Q2): with no GC
  // nobody can triage. This read answers the refusal order only; the handover can remove the GC
  // grant after it, so the guard is the locked read inside the transaction, just before the insert.
  if ((await findTenantGcId(db, actor.tenantId, now())) === null) {
    throw new Refusal('conflict', 'tenant_not_ready');
  }
  if (onBehalf !== null) await takeLookupSlot({ db }, actor, now());

  const definition = currentDefinition(input.serviceType);
  const fieldErrors = submissionErrors(definition, input);
  // A self-submission is judged without the database; a logging joins the address's errors to
  // these inside the transaction, so one 422 lists everything.
  if (onBehalf === null) {
    // Log-and-accept is a logging feature (FR-3.7): `acceptNow` needs `onBehalfOf`.
    const errors =
      acceptNow === null
        ? fieldErrors
        : [...fieldErrors, { field: 'acceptNow', code: 'invalid_value' }];
    if (errors.length > 0) throw new Refusal('invalid', 'validation_failed', { errors });
  }
  const firstStage = definition.stages[0];
  if (!firstStage) throw new Error(`${definition.key} has no stages`);

  return db.transaction().execute(async (tx) => {
    const at = now();
    const requester = onBehalf
      ? await findOrPrepareRequester(tx, at, actor, onBehalf, fieldErrors)
      : null;
    // The handler rule is accept's own. It is judged once the requester is known, since the
    // requester can never be the handler; a prepared account is not a user who may work.
    if (
      acceptNow !== null &&
      requester !== null &&
      !(await isEligibleHandler(tx, actor.tenantId, acceptNow.handlerId, requester.userId, at))
    ) {
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'acceptNow.handlerId', code: 'handler_not_eligible' }],
      });
    }
    // One instant for everything a log-and-accept writes: the notice clock ends where the SLA
    // clock starts (FR-4.6), and both events carry it.
    const acceptance =
      acceptNow === null
        ? undefined
        : {
            handlerId: acceptNow.handlerId,
            sectionId: await findSectionStampFor(
              tx,
              actor.tenantId,
              acceptNow.handlerId,
              input.serviceType,
            ),
            acceptedAt: at,
            slaMinutes: await slaMinutesFor(tx, actor.tenantId, input.serviceType, input.priority),
            state: 'open' as const,
            stageKey: 'assigned',
          };
    // Only a prepared account has an invite to carry; one that already exists gets a newer one
    // that replaces the old (Q2), unless a logging with a later instant already did: then the
    // invite is null and the email links to the request page instead of a token never stored.
    const invite =
      requester?.status === 'prepared'
        ? await issueInvitation(
            { db: tx, now: fixedNow(at) },
            { tenantId: actor.tenantId, userId: requester.userId },
          )
        : null;
    const noticeMinutes = await noticeMinutesFor(
      tx,
      actor.tenantId,
      input.serviceType,
      input.priority,
    );
    // The tenant must still have a GC when the request is stored (FR-1.10). The grant is locked
    // `FOR KEY SHARE` so a handover deleting it waits for this write, and a write that starts after
    // the delete sees no GC. It comes after every read that locks a user row (`isEligibleHandler`):
    // the handover locks user rows, then the grant, so taking the grant first would deadlock with
    // a log-and-accept naming the old GC as handler. Before the counter, so a wait here never
    // holds the tenant's reference counter.
    if ((await lockLiveGcGrant(tx, actor.tenantId, at)) === null) {
      throw new Refusal('conflict', 'tenant_not_ready');
    }
    // Taken as late as possible: the counter row stays locked until this transaction ends.
    const allocated = await allocateReference(tx, actor.tenantId, at);
    const { id, reference } = await insertRequest(tx, {
      tenantId: actor.tenantId,
      reference: allocated,
      requesterId: requester?.userId ?? actor.userId,
      channel: onBehalf?.channel ?? null,
      // True only for an account that could already log in; every other status, and an account
      // this call prepared, is false (Q4, FR-7.3).
      ...(requester
        ? { loggedBy: actor.userId, requesterWasActive: requester.status === 'active' }
        : { loggedBy: null, requesterWasActive: null }),
      ...(acceptance ? { state: 'open', acceptance } : { state: 'waiting_triage' }),
      serviceType: input.serviceType,
      definitionVersion: definition.version,
      stageKey: acceptance?.stageKey ?? firstStage.key,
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
    const submission = {
      serviceType: input.serviceType,
      priority: input.priority,
      attachmentIds: [...new Set(input.attachmentIds)],
    };
    await recordAuditEvent(
      { db: tx, now: fixedNow(at) },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: requester && onBehalf ? 'request.logged' : 'request.submitted',
        targetType: 'request',
        targetId: id,
        data:
          requester && onBehalf
            ? {
                ...submission,
                channel: onBehalf.channel,
                requesterId: requester.userId,
                requesterWasActive: requester.status === 'active',
              }
            : submission,
      },
    );
    if (acceptance) {
      await recordAuditEvent(
        { db: tx, now: fixedNow(at) },
        {
          tenantId: actor.tenantId,
          actorId: actor.userId,
          action: 'request.accepted',
          targetType: 'request',
          targetId: id,
          data: { handlerId: acceptance.handlerId, slaMinutes: acceptance.slaMinutes },
        },
      );
      await notifyUser(
        { db: tx, now: fixedNow(at) },
        { userId: acceptance.handlerId, tenantId: actor.tenantId, kind: 'assigned', requestId: id },
      );
    }
    if (requester) {
      // The reference and one link, nothing else (NFR-2): the invite page for a prepared account,
      // the request page for any other status.
      // With `acceptNow` this is still the only email: no `request_accepted` follows it.
      await queueEmail(
        { db: tx, now: fixedNow(at) },
        {
          tenantId: actor.tenantId,
          userId: requester.userId,
          template: 'request_logged',
          requestId: id,
          linkPath: invite === null ? `/requests/${id}` : `/accept-invite?token=${invite}`,
        },
      );
    }
    // The column is generated from the year and number, so it is never null; the type cannot say so.
    if (reference === null) throw new Error(`Request ${id} has no reference`);
    return { id, reference };
  });
}
