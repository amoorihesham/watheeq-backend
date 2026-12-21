import { hashToken } from '../../auth/verification-token.ts';
import type { Deps } from '../../deps.ts';
import { deleteOperatorSession } from '../queries.ts';
import { recordOperatorEvent } from './record-operator-event.ts';

/**
 * Ends the session a cookie's ID belongs to and records it. It refuses nothing itself: the session
 * hook has already answered 401 for a session that is gone, so a session that is not there here
 * (it ended between the hook and this call) ends nothing and records nothing.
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
