import type { Deps } from '../../deps.ts';
import { deleteSession } from '../queries.ts';
import { hashToken } from '../verification-token.ts';

/**
 * Ends the session a cookie's ID belongs to; the user's other sessions keep running.
 * Never refuses: a session already gone (a second tab logging out) is the outcome asked for.
 */
export async function logout(
  { db }: Pick<Deps, 'db'>,
  { sessionId }: { sessionId: string },
): Promise<void> {
  await deleteSession(db, hashToken(sessionId));
}
