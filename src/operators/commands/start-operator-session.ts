import type { Transaction } from 'kysely';
import { newToken } from '../../auth/verification-token.ts';
import type { Deps } from '../../deps.ts';
import type { DB } from '../../platform/db/schema.ts';
import { insertOperatorSession } from '../queries.ts';

/**
 * Starts a session for an `active` operator and returns the cookie's value, or null when the
 * operator is not active (a deactivation committed first). Opens no transaction: `db` is the
 * caller's, so the session exists if and only if the change that earned it commits.
 */
export async function startOperatorSession(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  operatorId: string,
): Promise<string | null> {
  const { token, hash } = newToken();
  const started = await insertOperatorSession(db, { idHash: hash, operatorId, at: now() });
  return started ? token : null;
}
