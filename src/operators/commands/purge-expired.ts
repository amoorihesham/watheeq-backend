import { LOGIN_WINDOW_MS } from '../../auth/commands/login.ts';
import type { Deps } from '../../deps.ts';
import { OPERATOR_ABSOLUTE_MS, OPERATOR_IDLE_MS } from '../core/session-expiry.ts';
import { deleteDeadOperatorSessions, deleteOldOperatorLoginFailures } from '../queries.ts';

/** Removes operator login failure rows past the same window as the tenant ones. */
export function purgeOperatorLoginFailures({ db, now }: Pick<Deps, 'db' | 'now'>): Promise<number> {
  return deleteOldOperatorLoginFailures(db, new Date(now().getTime() - LOGIN_WINDOW_MS));
}

/**
 * Removes operator sessions that can no longer sign anyone in. They are already refused on every
 * read, so this only keeps the table from growing. Uses the same two limits as
 * `isOperatorSessionAlive`.
 */
export function purgeOperatorSessions({ db, now }: Pick<Deps, 'db' | 'now'>): Promise<number> {
  const at = now().getTime();
  return deleteDeadOperatorSessions(
    db,
    new Date(at - OPERATOR_IDLE_MS),
    new Date(at - OPERATOR_ABSOLUTE_MS),
  );
}
