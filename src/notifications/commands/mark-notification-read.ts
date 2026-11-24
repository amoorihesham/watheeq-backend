import type { Actor } from '../../core/actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Deps } from '../../deps.ts';
import { markRead } from '../queries.ts';

/**
 * Marks one of the caller's own notifications as read (D4).
 * Someone else's notification, in this tenant or another, is `not_found`, as if it did not exist.
 * Marking it again succeeds and keeps the first `readAt`, so a double click changes nothing.
 * One `UPDATE`, which is its own transaction, so no explicit one is opened.
 */
export async function markNotificationRead(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  actor: Actor,
  { notificationId }: { notificationId: string },
): Promise<void> {
  const marked = await markRead(db, actor.tenantId, actor.userId, notificationId, now());
  if (!marked) throw new Refusal('not_found', 'not_found');
}
