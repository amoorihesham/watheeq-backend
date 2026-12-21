import type { Deps } from '../../deps.ts';
import { anyOwnerExists, lockFirstOwnerCreation } from '../queries.ts';
import { issueOperatorInvite } from './issue-operator-invite.ts';
import { recordOperatorEvent } from './record-operator-event.ts';

export type CreateOwnerResult =
  | { created: true; operatorId: string }
  | { created: false; reason: 'owner_exists' | 'email_taken' };

/**
 * Makes the first Owner (the script's one job): an `invited` operator, its 7-day enrol link, the
 * `operator_invited` email, and the `operator.created` event with no actor, in one transaction.
 * Refused while any operator holds the Owner role. The lock makes two runs at once check one after
 * the other, so only the first finds no Owner. The link's token goes to the outbox and nowhere else.
 * `email` is already lowercase and checked (see `parseOperatorInput`).
 */
export async function createFirstOwner(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  input: { email: string; name: string },
): Promise<CreateOwnerResult> {
  return db.transaction().execute(async (tx) => {
    await lockFirstOwnerCreation(tx);
    if (await anyOwnerExists(tx)) return { created: false, reason: 'owner_exists' };
    const operatorId = await issueOperatorInvite({ db: tx, now }, { ...input, role: 'owner' });
    if (!operatorId) return { created: false, reason: 'email_taken' };
    await recordOperatorEvent(
      { db: tx, now },
      {
        operatorId: null,
        action: 'operator.created',
        targetType: 'operator',
        targetId: operatorId,
        data: { role: 'owner' },
      },
    );
    return { created: true, operatorId };
  });
}
