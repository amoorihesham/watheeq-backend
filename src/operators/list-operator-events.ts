import type { OperatorActor } from '../core/operator-actor.ts';
import { requireOperatorPermission } from '../core/operator-permissions.ts';
import type { Deps } from '../deps.ts';
import { decodeTimeCursor, encodeTimeCursor } from '../platform/http/cursor.ts';
import { findOperatorEvents } from './queries.ts';

const DEFAULT_LIMIT = 25;
const LIST = 'operator-events';

export type ListOperatorEventsQuery = {
  limit?: number;
  cursor?: string;
  operatorId?: string;
  tenantId?: string;
};

/** The operator record, newest first (FR-O0.3), for `read_operator_events` (Owner). */
export async function listOperatorEvents(
  { db }: Pick<Deps, 'db'>,
  actor: OperatorActor,
  query: ListOperatorEventsQuery,
) {
  requireOperatorPermission(actor, 'read_operator_events');

  const limit = query.limit ?? DEFAULT_LIMIT;
  const after = query.cursor === undefined ? null : decodeTimeCursor(query.cursor, LIST);
  const rows = await findOperatorEvents(db, {
    operatorId: query.operatorId ?? null,
    tenantId: query.tenantId ?? null,
    after,
    limit: limit + 1,
  });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => ({
      id: row.id,
      action: row.action,
      operator:
        row.operator_id === null || row.operator_name === null
          ? null
          : { id: row.operator_id, name: row.operator_name },
      tenantId: row.tenant_id,
      targetType: row.target_type,
      targetId: row.target_id,
      data: row.data,
      at: row.at.toISOString(),
    })),
    nextCursor:
      rows.length > limit && last ? encodeTimeCursor(LIST, { at: last.at, id: last.id }) : null,
  };
}
