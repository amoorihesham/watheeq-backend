import { newToken } from '../../auth/verification-token.ts';
import type { Deps } from '../../deps.ts';
import { queueOperatorEmail } from '../../notifications/commands/queue-operator-email.ts';
import { OPERATOR_LINK_LIFETIME_MS } from '../core/link-lifetime.ts';
import {
  anyOwnerExists,
  insertInvitedOperator,
  insertOperatorLink,
  lockFirstOwnerCreation,
} from '../queries.ts';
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
    const at = now();
    const operatorId = await insertInvitedOperator(tx, { ...input, role: 'owner', at });
    if (!operatorId) return { created: false, reason: 'email_taken' };
    const { token, hash } = newToken();
    await insertOperatorLink(tx, {
      operatorId,
      purpose: 'enrol',
      tokenHash: hash,
      expiresAt: new Date(at.getTime() + OPERATOR_LINK_LIFETIME_MS.enrol),
      at,
    });
    await queueOperatorEmail(
      { db: tx, now },
      {
        operatorId,
        template: 'operator_invited',
        linkPath: `/enrol?token=${encodeURIComponent(token)}`,
      },
    );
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
