import type { Transaction } from 'kysely';
import type { DB } from '../../platform/db/schema.ts';
import { deleteOperatorLoginFailuresOfEmail } from '../queries.ts';

/** Clears the operator sign-in failures typed with a person's email, for a tenant erasure. */
export async function deleteOperatorLoginFailures(
  { db }: { db: Transaction<DB> },
  { email }: { email: string },
): Promise<void> {
  await deleteOperatorLoginFailuresOfEmail(db, email);
}
