import type { Transaction } from 'kysely';
import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import type { DB } from '../../platform/db/schema.ts';
import { clearPersonalData } from '../../users/commands/clear-personal-data.ts';
import { canDecideErasure } from '../core/policies.ts';
import { toErasureDecision } from '../erasure-decision-view.ts';
import { findErasureDecisions, insertErasureDecision, lockSubject } from '../queries.ts';

export type ErasureInput = {
  userId: string;
  decision: 'carry_out' | 'refuse';
  reason: string | null;
};

/**
 * The GC's answer to a person's deletion request (FR-8.13 to FR-8.15). Refuses in the contract's
 * order: 403 without `privacy.erasure` (before any read), 404 for a user not of this tenant (the
 * row is locked `FOR NO KEY UPDATE`), 409 `invalid_transition` for a user already erased, then
 * for a carry out 409 `user_active` (Q4 (a): the GC and the last Tenant-Admin are always active,
 * so this answers first for them), then 422 for the reason.
 *
 * A refusal needs a reason that is not blank (stored trimmed, 422 `required` otherwise); it
 * stores the decision row and `privacy.erasure_refused` with the person's ID and nothing else
 * (the reason is the GC's own words and stays out of the record of changes, ADR 0005), and
 * changes nothing about the person.
 *
 * A carry out takes a null reason (422 `invalid_value` otherwise) and, in the same transaction,
 * clears the person with `clearPersonalData` plus the erasure-only parts (Q1, ADR 0013), stores
 * the decision, and writes `privacy.erasure_carried_out` with the person's ID and nothing else.
 * The person is already not active, so no session, work, or section place is left to hand over.
 *
 * Lock order (codebase.md section 7): the user row first, as every command that starts from a
 * user does, and no request, grant, or other user row after it. The clearing touches only the
 * person's own links, rate-limit rows with `SKIP LOCKED`, and their messages and attachment
 * names, which no command holds while it waits for a user row. So it cannot circle with
 * deactivation, the handover, `changeRequester`, `reassignRequest` (which take the user row
 * `FOR SHARE` before the request), or login (which takes it `FOR SHARE` for its session).
 */
export async function decideErasureRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: ErasureInput,
) {
  if (!canDecideErasure(actor.permissions)) throw new Refusal('forbidden', 'forbidden');

  return db.transaction().execute(async (tx) => {
    const subject = await lockSubject(tx, actor.tenantId, input.userId);
    if (!subject) throw new Refusal('not_found', 'not_found');
    if (subject.erased_at !== null) throw new Refusal('conflict', 'invalid_transition');

    if (input.decision === 'carry_out') {
      if (subject.status === 'active') throw new Refusal('conflict', 'user_active');
      if (input.reason !== null) {
        throw new Refusal('invalid', 'validation_failed', {
          errors: [{ field: 'reason', code: 'invalid_value' }],
        });
      }
      if (subject.email === null) {
        throw new Error(`User ${input.userId} has no email but is not erased`);
      }
      // Read after the lock, so a decision that waited is stamped after what it waited for.
      const at = now();
      await clearPersonalData(
        { db: tx },
        {
          tenantId: actor.tenantId,
          userId: input.userId,
          email: subject.email,
          at,
          erasure: true,
        },
      );
      return record(tx, actor, input.userId, 'carry_out', null, at);
    }

    const reason = input.reason?.trim() ?? '';
    if (reason === '') {
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'reason', code: 'required' }],
      });
    }
    return record(tx, actor, input.userId, 'refuse', reason, now());
  });
}

async function record(
  tx: Transaction<DB>,
  actor: Actor,
  userId: string,
  decision: 'carry_out' | 'refuse',
  reason: string | null,
  at: Date,
) {
  const id = await insertErasureDecision(tx, {
    tenantId: actor.tenantId,
    userId,
    decision,
    reason,
    decidedBy: actor.userId,
    decidedAt: at,
  });
  await recordAuditEvent(
    { db: tx, now: () => at },
    {
      tenantId: actor.tenantId,
      actorId: actor.userId,
      action: decision === 'refuse' ? 'privacy.erasure_refused' : 'privacy.erasure_carried_out',
      targetType: 'erasure',
      targetId: id,
      data: { userId },
    },
  );
  const row = (await findErasureDecisions(tx, actor.tenantId)).find((r) => r.id === id);
  if (!row) throw new Error(`Erasure decision ${id} vanished inside its transaction`);
  return toErasureDecision(row);
}
