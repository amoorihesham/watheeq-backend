import type { Transaction } from 'kysely';
import type { Deps } from '../../deps.ts';
import type { DB } from '../../platform/db/schema.ts';
import type { AccountTemplate, RequestTemplate } from '../core/email-templates.ts';
import { insertOutboxEmail } from '../queries.ts';

/** An email to queue: a request email names its request, an account email names none. */
export type QueuedEmail = { tenantId: string; userId: string; linkPath: string } & (
  | { template: AccountTemplate }
  | { template: RequestTemplate; requestId: string }
);

/**
 * Writes an email to the outbox; the sweep sends it later.
 * Unlike other commands this one opens no transaction: `db` is the caller's open transaction,
 * so the email exists if and only if the change that caused it commits. That pairing is the
 * whole point of the outbox. The type refuses the pool.
 * `linkPath` is the frontend path the email points at, such as `/verify-email?token=...`.
 * A request email stores only the request's ID; the sweep reads the reference when it sends.
 */
export async function queueEmail(
  { db, now }: { db: Transaction<DB>; now: Deps['now'] },
  email: QueuedEmail,
): Promise<void> {
  await insertOutboxEmail(db, {
    tenantId: email.tenantId,
    userId: email.userId,
    template: email.template,
    linkPath: email.linkPath,
    requestId: 'requestId' in email ? email.requestId : null,
    at: now(),
  });
}
