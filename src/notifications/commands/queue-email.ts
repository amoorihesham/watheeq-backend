import type { Deps } from '../../deps.ts';
import type { EmailTemplate } from '../core/email-templates.ts';
import { insertOutboxEmail } from '../queries.ts';

/**
 * Writes an email to the outbox; the sweep sends it later.
 * Unlike other commands this one opens no transaction: `db` is the caller's open transaction,
 * so the email exists if and only if the change that caused it commits. That pairing is the
 * whole point of the outbox. Never call it with the pool.
 * `linkPath` is the frontend path the email points at, such as `/verify-email?token=...`.
 */
export async function queueEmail(
  { db, now }: Pick<Deps, 'db' | 'now'>,
  email: { tenantId: string; userId: string; template: EmailTemplate; linkPath: string },
): Promise<void> {
  await insertOutboxEmail(db, { ...email, at: now() });
}
