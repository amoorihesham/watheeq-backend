import { hashToken } from '../../auth/verification-token.ts';
import type { Deps } from '../../deps.ts';
import { deleteOperatorSession } from '../queries.ts';

/** Ends the session a cookie's ID belongs to; never refuses, since a session already gone is the outcome asked for. */
export async function operatorLogout(
  { db }: Pick<Deps, 'db'>,
  { sessionId }: { sessionId: string },
): Promise<void> {
  await deleteOperatorSession(db, hashToken(sessionId));
}
