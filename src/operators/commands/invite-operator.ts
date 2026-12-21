import type { OperatorActor } from '../../core/operator-actor.ts';
import { requireOperatorPermission } from '../../core/operator-permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { parseOperatorInput } from '../operator-input.ts';
import { findOperatorView } from '../queries.ts';
import { issueOperatorInvite } from './issue-operator-invite.ts';
import { recordOperatorEvent } from './record-operator-event.ts';

export type InviteOperatorInput = {
  email: string;
  name: string;
  role: 'owner' | 'support' | 'billing';
};

/**
 * Creates an `invited` operator, its enrol link, and the invitation email, and records
 * `operator.invited`, in one transaction. A duplicate email is 409 `email_taken` (the table's
 * unique constraint decides, so two invitations at once end with one account).
 */
export async function inviteOperator(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: OperatorActor,
  input: InviteOperatorInput,
) {
  requireOperatorPermission(actor, 'manage_operators');
  const parsed = parseOperatorInput(input);
  if (!parsed.ok) {
    throw new Refusal('invalid', 'validation_failed', {
      errors: [{ field: parsed.field, code: 'invalid_format' }],
    });
  }
  return db.transaction().execute(async (tx) => {
    const operatorId = await issueOperatorInvite(
      { db: tx, now },
      { email: parsed.email, name: parsed.name, role: input.role },
    );
    if (!operatorId) throw new Refusal('conflict', 'email_taken');
    await recordOperatorEvent(
      { db: tx, now },
      {
        operatorId: actor.operatorId,
        action: 'operator.invited',
        targetType: 'operator',
        targetId: operatorId,
        data: { role: input.role },
      },
    );
    const operator = await findOperatorView(tx, operatorId);
    if (!operator) throw new Error('An operator who was just invited has no row'); // defect
    return operator;
  });
}
