import { hashToken } from '../../auth/verification-token.ts';
import type { Deps } from '../../deps.ts';
import { deleteOperatorSession } from '../queries.ts';
import { recordOperatorEvent } from './record-operator-event.ts';

/**
 * Ends the session a cookie's ID belongs to and records it; never refuses, since a session already
 * gone is the outcome asked for (and a session that was not there ends nothing, so records nothing).
 */
export async function operatorLogout(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  { sessionId }: { sessionId: string },
): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const operatorId = await deleteOperatorSession(tx, hashToken(sessionId));
    if (operatorId === null) return;
    await recordOperatorEvent(
      { db: tx, now },
      {
        operatorId,
        action: 'operator.signed_out',
        targetType: 'operator',
        targetId: operatorId,
      },
    );
  });
}
