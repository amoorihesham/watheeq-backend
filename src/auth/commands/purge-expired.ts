import type { Deps } from '../../deps.ts';
import { ABSOLUTE_MS, IDLE_MS } from '../core/session-expiry.ts';
import { deleteDeadSessions, deleteOldLoginFailures } from '../queries.ts';
import { LOGIN_WINDOW_MS } from './login.ts';

/**
 * Removes sessions that can no longer sign anyone in. They are already refused on every read, so
 * this only keeps the table from growing. Uses the same two limits as `isSessionAlive`.
 */
export function purgeDeadSessions({ db, now }: Pick<Deps, 'db' | 'now'>): Promise<number> {
  const at = now().getTime();
  return deleteDeadSessions(db, new Date(at - IDLE_MS), new Date(at - ABSOLUTE_MS));
}

/**
 * Removes login failure rows past the window. A login prunes only the email and IP it sees, so
 * rows of a spray that never returns would stay forever without this.
 */
export function purgeLoginFailures({ db, now }: Pick<Deps, 'db' | 'now'>): Promise<number> {
  return deleteOldLoginFailures(db, new Date(now().getTime() - LOGIN_WINDOW_MS));
}
