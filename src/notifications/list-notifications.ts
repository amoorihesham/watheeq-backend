import type { Actor } from '../core/actor.ts';
import type { Deps } from '../deps.ts';
import { decodeTimeCursor, encodeTimeCursor } from '../platform/http/cursor.ts';
import { countUnread, findNotificationsPage } from './queries.ts';

export type ListNotificationsQuery = {
  unreadOnly?: boolean;
  limit?: number;
  cursor?: string;
};

const DEFAULT_LIMIT = 25;

/**
 * One page of the caller's own notifications, newest first, for `GET /notifications` (D4).
 * Nobody reads anyone else's, so there is no permission to check: the caller's user ID is the
 * filter. `unreadCount` counts every unread one, not only this page's, for the badge.
 */
export async function listNotifications(
  { db }: Pick<Deps, 'db'>,
  actor: Actor,
  query: ListNotificationsQuery,
) {
  const limit = query.limit ?? DEFAULT_LIMIT;
  const after = query.cursor === undefined ? null : decodeTimeCursor(query.cursor, 'notifications');

  const rows = await findNotificationsPage(db, actor.tenantId, actor.userId, {
    unreadOnly: query.unreadOnly ?? false,
    after,
    limit: limit + 1,
  });
  const page = rows.slice(0, limit);
  const last = page.at(-1);

  return {
    items: page.map((row) => ({
      id: row.id,
      kind: row.kind,
      requestId: row.request_id,
      reference: row.reference,
      createdAt: row.created_at.toISOString(),
      readAt: row.read_at?.toISOString() ?? null,
    })),
    unreadCount: await countUnread(db, actor.tenantId, actor.userId),
    nextCursor:
      rows.length > limit && last
        ? encodeTimeCursor('notifications', { at: last.created_at, id: last.id })
        : null,
  };
}
