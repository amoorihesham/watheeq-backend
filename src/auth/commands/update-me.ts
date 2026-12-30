import { isTimeZone } from '../../core/calendar/time-zone.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import type { Locale } from '../../platform/db/schema.ts';
import { updateUserProfile } from '../queries.ts';

/**
 * Changes the caller's own name, language, and time zone; a zone left out stays as saved. The
 * target is the session's user, never a body field, so no one can edit another account through
 * this command.
 */
export async function updateMe(
  { db }: Pick<Deps, 'db'>,
  actor: { tenantId: string; userId: string },
  input: { name: string; locale: Locale; timezone?: string },
): Promise<void> {
  if (input.timezone !== undefined && !isTimeZone(input.timezone)) {
    throw new Refusal('invalid', 'validation_failed', {
      errors: [{ field: 'timezone', code: 'invalid_value' }],
    });
  }
  await updateUserProfile(db, actor.tenantId, actor.userId, input);
}
