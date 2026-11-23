import type { Deps } from '../../deps.ts';
import type { Locale } from '../../platform/db/schema.ts';
import { updateUserProfile } from '../queries.ts';

/**
 * Changes the caller's own name and language. The target is the session's user, never a body
 * field, so no one can edit another account through this command.
 */
export async function updateMe(
  { db }: Pick<Deps, 'db'>,
  actor: { tenantId: string; userId: string },
  input: { name: string; locale: Locale },
): Promise<void> {
  await updateUserProfile(db, actor.tenantId, actor.userId, input);
}
