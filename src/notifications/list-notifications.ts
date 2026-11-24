import type { Actor } from '../core/actor.ts';
import { Refusal } from '../core/refusal.ts';
import type { Deps } from '../deps.ts';
import { countUnread, findNotificationsPage, type NotificationKey } from './queries.ts';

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
  const after = query.cursor === undefined ? null : decodeCursor(query.cursor);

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
      rows.length > limit && last ? encodeCursor({ at: last.created_at, id: last.id }) : null,
  };
}

/** Opaque to the client: base64url of the last item's sort key, tagged so no other list's cursor fits. */
function encodeCursor(key: NotificationKey): string {
  return Buffer.from(
    JSON.stringify({ o: 'notifications', at: key.at.toISOString(), id: key.id }),
  ).toString('base64url');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Reads a cursor this list wrote; anything else is the field error `cursor: invalid_value`. */
function decodeCursor(cursor: string): NotificationKey {
  const invalid = new Refusal('invalid', 'validation_failed', {
    errors: [{ field: 'cursor', code: 'invalid_value' }],
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalid;
  }
  if (typeof parsed !== 'object' || parsed === null) throw invalid;
  const { o, at, id } = parsed as Record<string, unknown>;
  if (o !== 'notifications' || typeof at !== 'string') throw invalid;
  if (typeof id !== 'string' || !UUID.test(id)) throw invalid;
  const instant = new Date(at);
  if (Number.isNaN(instant.getTime())) throw invalid;
  return { at: instant, id };
}
