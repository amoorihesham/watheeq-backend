import type { Deps } from '../../deps.ts';
import { deleteOldContactEmails } from '../queries.ts';

/** How long a sent or failed contact email stays, so an address no longer on the list does not stay for ever. */
export const CONTACT_EMAIL_RETENTION_MS = 30 * 24 * 3_600_000;

/**
 * Removes sent contact emails 30 days after `sent_at`, and failed ones 30 days after their last
 * attempt (`next_attempt_at`, which a failure leaves at the time of that attempt), for every
 * template. Pending rows stay. Proof that the data was deleted is the operator record, not these rows.
 */
export function purgeContactEmails({ db, now }: Pick<Deps, 'db' | 'now'>): Promise<number> {
  return deleteOldContactEmails(db, new Date(now().getTime() - CONTACT_EMAIL_RETENTION_MS));
}
