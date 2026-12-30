import type { Transaction } from 'kysely';
import type { Deps } from '../../deps.ts';
import type { DB } from '../../platform/db/schema.ts';
import { insertAuditEvent } from '../queries.ts';

type AuditEventBase = {
  tenantId: string;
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
  /** IDs, codes, numbers, dates, and a section or tenant name (not personal data, operator-design.md section 4); never a person's name, an email, or free text (ADR 0005). */
  data: { [key: string]: string | number | boolean | null | string[] | number[] };
};

/** `user` when a person acted; only an operator action passes `watheeq`, with no actor; otherwise `system`. */
export type AuditEvent = AuditEventBase &
  ({ actorId: string; actorKind?: never } | { actorId: null; actorKind?: 'watheeq' });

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
