import { LOGIN_WINDOW_MS } from '../../auth/commands/login.ts';
import type { Deps } from '../../deps.ts';
import { deleteOldOperatorLoginFailures } from '../queries.ts';

/** Removes operator login failure rows past the same window as the tenant ones. */
export function purgeOperatorLoginFailures({ db, now }: Pick<Deps, 'db' | 'now'>): Promise<number> {
  return deleteOldOperatorLoginFailures(db, new Date(now().getTime() - LOGIN_WINDOW_MS));
}
