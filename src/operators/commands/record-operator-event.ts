import type { Transaction } from 'kysely';
import type { Deps } from '../../deps.ts';
import type { DB, JsonObject } from '../../platform/db/schema.ts';
import { insertOperatorEvent } from '../queries.ts';

export type OperatorEvent = {
  /** Null for the first-Owner script, which has no signed-in operator. */
  operatorId: string | null;
  /** A fixed code such as `operator.created`. */
  action: string;
  /** Null when the action touches no tenant. */
  tenantId?: string | null;
  targetType: string;
  targetId: string;
  /** IDs, codes, numbers, and dates, plus a tenant's name and domain; never a person's name, an email, or free text (operator-design.md section 4, ADR 0005). */
  data?: JsonObject;
};

/**
 * Appends an event to the operator record, the one writer of the operator record's table.
 * Like `recordAuditEvent`, it opens no transaction: `db` is the caller's open transaction, so the
 * event exists if and only if the change it records commits. The type refuses the pool.
 */
export async function recordOperatorEvent(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  event: OperatorEvent,
): Promise<void> {
  await insertOperatorEvent(db, {
    operatorId: event.operatorId,
    action: event.action,
    tenantId: event.tenantId ?? null,
    targetType: event.targetType,
    targetId: event.targetId,
    data: event.data ?? {},
    at: now(),
  });
}
