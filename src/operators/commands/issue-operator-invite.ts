import type { Transaction } from 'kysely';
import { newToken } from '../../auth/verification-token.ts';
import type { OperatorRole } from '../../core/operator-actor.ts';
import type { Deps } from '../../deps.ts';
import { queueOperatorEmail } from '../../notifications/commands/queue-operator-email.ts';
import type { DB } from '../../platform/db/schema.ts';
import { OPERATOR_LINK_LIFETIME_MS } from '../core/link-lifetime.ts';
import { insertInvitedOperator, insertOperatorLink } from '../queries.ts';

/**
 * The one way to invite an operator: an `invited` account, its 7-day enrol link, and the
 * `operator_invited` email, in the caller's transaction. Null when the email already belongs to an
 * operator. The caller records the event, which differs between the first-Owner script and an
 * Owner's invitation. `email` is already lowercase and checked (see `parseOperatorInput`).
 */
export async function issueOperatorInvite(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  input: { email: string; name: string; role: OperatorRole },
): Promise<string | null> {
  const at = now();
  const operatorId = await insertInvitedOperator(db, { ...input, at });
  if (!operatorId) return null;
  const { token, hash } = newToken();
  await insertOperatorLink(db, {
    operatorId,
    purpose: 'enrol',
    tokenHash: hash,
    expiresAt: new Date(at.getTime() + OPERATOR_LINK_LIFETIME_MS.enrol),
    at,
  });
  await queueOperatorEmail(
    { db, now },
    {
      operatorId,
      template: 'operator_invited',
      linkPath: `/enrol?token=${encodeURIComponent(token)}`,
    },
  );
  return operatorId;
}
