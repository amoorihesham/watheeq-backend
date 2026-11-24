import type { Transaction } from 'kysely';
import type { Deps } from '../../deps.ts';
import type { DB, NotificationKind } from '../../platform/db/schema.ts';
import { insertNotification } from '../queries.ts';

/**
 * Gives one person an in-app notification.
 * Like `queueEmail`, it writes in the caller's open transaction, so the notification exists if
 * and only if the change that caused it commits; the type refuses the pool.
 * `requestId` is null only for the events that concern no single request; the database refuses
 * any other kind without one.
 */
export async function notifyUser(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  notification: {
    tenantId: string;
    userId: string;
    kind: NotificationKind;
    requestId: string | null;
  },
): Promise<void> {
  await insertNotification(db, { ...notification, at: now() });
}
