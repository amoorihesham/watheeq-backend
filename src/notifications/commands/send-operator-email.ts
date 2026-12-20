import type { Deps } from '../../deps.ts';
import { type OperatorTemplate, renderOperatorEmail } from '../core/operator-email-templates.ts';
import {
  findOperatorEmail,
  markOperatorEmailFailed,
  markOperatorEmailRetry,
  markOperatorEmailSent,
} from '../operator-queries.ts';
import { deliverEmail, type SendOutcome } from './deliver-email.ts';

export type OperatorEmailRef = { id: string };

/**
 * Sends one operator outbox email: the same rules as `sendOutboxEmail` (retries, failure, only
 * the sweep calls it), with the link on `OPERATOR_APP_BASE_URL`. An operator deactivated since
 * the email was queued gets nothing; the row goes to `failed`, which is final.
 */
export async function sendOperatorEmail(
  { db, now, mail, config }: Pick<Deps, 'db' | 'now' | 'mail' | 'config'>,
  { id }: OperatorEmailRef,
): Promise<SendOutcome> {
  const email = await findOperatorEmail(db, id);
  if (email?.status !== 'pending') return 'skipped';

  if (email.operatorDeactivated) {
    await markOperatorEmailFailed(db, id, email.attempts, 'recipient_deactivated');
    return 'failed';
  }

  const link = new URL(email.linkPath, config.OPERATOR_APP_BASE_URL).toString();
  const content = renderOperatorEmail(email.template as OperatorTemplate, link);
  return deliverEmail(
    { now, mail },
    { to: email.email, content, previousAttempts: email.attempts },
    {
      sent: (at) => markOperatorEmailSent(db, id, at),
      retry: (attempts, code, at) => markOperatorEmailRetry(db, id, attempts, code, at),
      failed: (attempts, code) => markOperatorEmailFailed(db, id, attempts, code),
    },
  );
}
