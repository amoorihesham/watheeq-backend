import type { Transaction } from 'kysely';
import { findManagerOfStamp } from '../../legal-team/section-membership.ts';
import { notifyUser } from '../../notifications/commands/notify-user.ts';
import { queueEmail } from '../../notifications/commands/queue-email.ts';
import type { DB } from '../../platform/db/schema.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { findTenantGcId } from '../../users/tenant-gc.ts';
import { approverOf } from '../core/policies.ts';
import { claimApprovalRequests, findApprovalRequests } from '../queries.ts';

/**
 * The `approval_requested` notice (Q4, Q5): one in-app notification and one email naming only the
 * request. Nobody is told when there is no approver, and the person who made the change needs no
 * message about their own change, so a null approver or the actor is skipped.
 */
export async function tellApprover(
  tx: Transaction<DB>,
  input: {
    tenantId: string;
    actorId: string;
    approverId: string | null;
    requestId: string;
    at: Date;
  },
): Promise<void> {
  const { tenantId, actorId, approverId, requestId, at } = input;
  if (approverId === null || approverId === actorId) return;
  const write = { db: tx, now: fixedNow(at) };
  await notifyUser(write, { tenantId, userId: approverId, kind: 'approval_requested', requestId });
  await queueEmail(write, {
    tenantId,
    userId: approverId,
    template: 'approval_requested',
    requestId,
    linkPath: `/requests/${requestId}`,
  });
}

/** Who approved each request when it was read, by request ID (null: no approver). */
export type ApproverSnapshot = ReadonlyMap<string, string | null>;

type Scope = { sectionId: string } | { requestIds: readonly string[] };
type WholeTenant = { allInTenant: true };

/** The open Approval requests of the scope, and who approves each now. */
async function readApprovers(
  tx: Transaction<DB>,
  tenantId: string,
  scope: Scope | WholeTenant,
  gcId: string | null,
  claim: boolean,
): Promise<Map<string, string | null>> {
  const managers = new Map<string | null, string | null>();
  const approvers = new Map<string, string | null>();
  for (const row of await (claim
    ? claimApprovalRequests(tx, tenantId, scope)
    : findApprovalRequests(tx, tenantId, scope))) {
    if (!managers.has(row.section_id)) {
      managers.set(row.section_id, await findManagerOfStamp(tx, tenantId, row.section_id));
    }
    approvers.set(
      row.id,
      approverOf(
        {
          handlerId: row.handler_id,
          requesterId: row.requester_id,
          sectionManagerId: managers.get(row.section_id) ?? null,
        },
        gcId,
      ),
    );
  }
  return approvers;
}

/**
 * Step one of a change of approver (Q5 (b)): who approves the requests waiting in Approval that
 * the change may touch, read before it, and claimed (`claimApprovalRequests`: never waiting, so a
 * request held by another command right now is left out and its approver change goes unannounced).
 * The one lock order of the approver notices: a request command locks its request and then reads
 * users and sections; a command that starts from a user (`removeRole`) or a section
 * (`updateSection`, `deleteSection`) never waits for a request it was not handed, so the two never
 * meet in a circle. `updateSection` calls this after its section and user locks, `removeRole`
 * after its user lock.
 */
export async function snapshotApprovers(
  tx: Transaction<DB>,
  input: { tenantId: string; at: Date } & Scope,
): Promise<ApproverSnapshot> {
  const { tenantId, at, ...scope } = input;
  return readApprovers(tx, tenantId, scope, await findTenantGcId(tx, tenantId, at), true);
}

/**
 * Step two, after the change: each request of the snapshot still in Approval whose approver is
 * now someone else tells the new approver once. The old approver gets nothing, a request that
 * left Approval nothing, and the actor nothing about their own change. Runs in the caller's
 * transaction (the type refuses the pool), so the notices commit with the change.
 */
export async function notifyNewApprovers(
  tx: Transaction<DB>,
  input: { tenantId: string; actorId: string; at: Date; before: ApproverSnapshot },
): Promise<void> {
  const { tenantId, actorId, at, before } = input;
  const gcId = await findTenantGcId(tx, tenantId, at);
  const after = await readApprovers(tx, tenantId, { requestIds: [...before.keys()] }, gcId, false);
  for (const [requestId, approverId] of after) {
    if (approverId === before.get(requestId)) continue;
    await tellApprover(tx, { tenantId, actorId, approverId, requestId, at });
  }
}

/**
 * Step one of the GC handover's inherited approvals (Q3): the IDs of the open Approval requests
 * whose approver is `gcId` right now, the GC about to be replaced. A plain read, taking no row
 * lock, so it may run before the handover's waits; it must run before the grants change and
 * before `handOverOpenWork`, which clears the stamps and handlers it judges by. A request the
 * handover tells the new GC of with `approval_requested` (its approver was a section manager)
 * is not in the list, so no request is told of twice.
 */
export async function findApprovalsOfGc(
  tx: Transaction<DB>,
  input: { tenantId: string; gcId: string },
): Promise<string[]> {
  const { tenantId, gcId } = input;
  const approvers = await readApprovers(tx, tenantId, { allInTenant: true }, gcId, false);
  return [...approvers].filter(([, approverId]) => approverId === gcId).map(([id]) => id);
}

/**
 * Step two, after the handover: tells `newGcId` once per request of the list that is still in
 * Approval and whose approver is now `newGcId`, in-app and by email, with `approval_inherited`
 * (naming no one). The requests are claimed like `snapshotApprovers` claims them (`SKIP LOCKED`,
 * never waiting), so one another command holds at this instant is not told of; this
 * transaction's own locks do not skip. The approver is read after the claim, from the claimed
 * rows, so a section that gained a manager since the list was read tells the new GC nothing.
 */
export async function tellInheritedApprovals(
  tx: Transaction<DB>,
  input: { tenantId: string; newGcId: string; requestIds: readonly string[]; at: Date },
): Promise<void> {
  const { tenantId, newGcId, requestIds, at } = input;
  if (requestIds.length === 0) return;
  const write = { db: tx, now: fixedNow(at) };
  const approvers = await readApprovers(tx, tenantId, { requestIds }, newGcId, true);
  for (const [id, approverId] of approvers) {
    if (approverId !== newGcId) continue;
    await notifyUser(write, {
      tenantId,
      userId: newGcId,
      kind: 'approval_inherited',
      requestId: id,
    });
    await queueEmail(write, {
      tenantId,
      userId: newGcId,
      template: 'approval_inherited',
      requestId: id,
      linkPath: `/requests/${id}`,
    });
  }
}
