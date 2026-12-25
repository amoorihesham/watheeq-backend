import type { Transaction } from 'kysely';
import type { Deps } from '../../deps.ts';
import type { DB } from '../../platform/db/schema.ts';
import type { OperatorTemplate } from '../core/operator-email-templates.ts';
import { insertOperatorOutboxEmail } from '../queries.ts';

export type QueuedOperatorEmail = {
  operatorId: string;
  template: OperatorTemplate;
  /** Path and query below `/operator`, which is added when the email is sent: `/enrol?token=...`. */
  linkPath: string;
};

/**
 * Writes an operator email to its outbox; the sweep sends it later.
 * Like `queueEmail`, it opens no transaction: `db` is the caller's open transaction, so the email
 * exists if and only if the change that caused it commits. The type refuses the pool.
 */
export async function queueOperatorEmail(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  email: QueuedOperatorEmail,
): Promise<void> {
  await insertOperatorOutboxEmail(db, { ...email, at: now() });
}
