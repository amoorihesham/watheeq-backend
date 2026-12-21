import type { Transaction } from 'kysely';
import type { Deps } from '../../deps.ts';
import type { DB } from '../../platform/db/schema.ts';
import { insertAuditEvent } from '../queries.ts';

export type AuditEvent = {
  tenantId: string;
  /** Null for system actions such as the sweep, and for Watheeq. */
  actorId: string | null;
  /** Only an operator action passes `watheeq`; otherwise `user` when `actorId` is set, else `system`. */
  actorKind?: 'watheeq';
  /** A fixed code such as `request.submitted`. */
  action: string;
  targetType:
    | 'request'
    | 'user'
    | 'email_domain'
    | 'calendar'
    | 'calendar_day'
    | 'sla_policy'
    | 'section'
    | 'deleted_request'
    | 'erasure'
    | 'tenant';
  targetId: string;
  /** IDs, codes, numbers, and dates only; never a name, an email, or free text (ADR 0005). */
  data: { [key: string]: string | number | boolean | null | string[] };
};

/**
 * Appends an event to the record of changes.
 * Like `queueEmail`, it opens no transaction: `db` is the caller's open transaction, so the event
 * exists if and only if the change it records commits. The type refuses the pool.
 */
export async function recordAuditEvent(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  event: AuditEvent,
): Promise<void> {
  const { actorKind, ...rest } = event;
  await insertAuditEvent(db, {
    ...rest,
    actorKind: actorKind ?? (event.actorId === null ? 'system' : 'user'),
    at: now(),
  });
}
