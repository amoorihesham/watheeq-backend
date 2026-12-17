import { recordAuditEvent } from '../../audit/commands/record-audit-event.ts';
import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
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
 * 422 for the reason.
 *
 * Only the refusal is built here: a reason that is not blank (stored trimmed, 422 `required`
 * otherwise), the decision row, and `privacy.erasure_refused` with the person's ID and nothing
 * else (the reason is the GC's own words and stays out of the record of changes, ADR 0005).
 * A refusal changes nothing about the person.
 *
 * Arrives in a later version (phase 9, T17): `carry_out` answers 404 `not_found` after the
 * permission check, reads and writes nothing, as an operation marked planned does.
 *
 * Lock order (codebase.md section 7): the user row, and nothing else.
 */
export async function decideErasureRequest(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  input: ErasureInput,
) {
  if (!canDecideErasure(actor.permissions)) throw new Refusal('forbidden', 'forbidden');
  if (input.decision === 'carry_out') throw new Refusal('not_found', 'not_found');

  return db.transaction().execute(async (tx) => {
    const subject = await lockSubject(tx, actor.tenantId, input.userId);
    if (!subject) throw new Refusal('not_found', 'not_found');
    if (subject.erased_at !== null) throw new Refusal('conflict', 'invalid_transition');

    const reason = input.reason?.trim() ?? '';
    if (reason === '') {
      throw new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'reason', code: 'required' }],
      });
    }

    // Read after the lock, so a decision that waited is stamped after what it waited for.
    const at = now();
    const id = await insertErasureDecision(tx, {
      tenantId: actor.tenantId,
      userId: input.userId,
      decision: 'refuse',
      reason,
      decidedBy: actor.userId,
      decidedAt: at,
    });
    await recordAuditEvent(
      { db: tx, now: () => at },
      {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        action: 'privacy.erasure_refused',
        targetType: 'erasure',
        targetId: id,
        data: { userId: input.userId },
      },
    );
    const row = (await findErasureDecisions(tx, actor.tenantId)).find((r) => r.id === id);
    if (!row) throw new Error(`Erasure decision ${id} vanished inside its transaction`);
    return toErasureDecision(row);
  });
}
