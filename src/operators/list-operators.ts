import type { OperatorActor } from '../core/operator-actor.ts';
import { requireOperatorPermission } from '../core/operator-permissions.ts';
import type { Deps } from '../deps.ts';
import { decodeTimeCursor, encodeTimeCursor } from '../platform/http/cursor.ts';
import { findOperatorPage } from './queries.ts';

const DEFAULT_LIMIT = 25;
const LIST = 'operators';

export type ListOperatorsQuery = { limit?: number; cursor?: string };

/** The operators, oldest first, for `manage_operators` (Owner). */
export async function listOperators(
  { db }: Pick<Deps, 'db'>,
  actor: OperatorActor,
  query: ListOperatorsQuery,
) {
  requireOperatorPermission(actor, 'manage_operators');
  const limit = query.limit ?? DEFAULT_LIMIT;
  const after = query.cursor === undefined ? null : decodeTimeCursor(query.cursor, LIST);
  const rows = await findOperatorPage(db, { after, limit: limit + 1 });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(({ createdAtDate: _at, ...operator }) => operator),
    nextCursor:
      rows.length > limit && last
        ? encodeTimeCursor(LIST, { at: last.createdAtDate, id: last.id })
        : null,
  };
}
