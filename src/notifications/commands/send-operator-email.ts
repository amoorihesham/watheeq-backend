import type { Deps } from '../../deps.ts';
import { OPERATOR_LINK_LIFETIME_MS } from '../../operators/core/link-lifetime.ts';
import { type OperatorTemplate, renderOperatorEmail } from '../core/operator-email-templates.ts';
import {
  findOperatorEmail,
  markOperatorEmailFailed,
  markOperatorEmailRetry,
  markOperatorEmailSent,
} from '../queries.ts';
import { deliverEmail, type SendOutcome } from './deliver-email.ts';

/** The emails whose link is a single-use token with a lifetime; the alert's link has none. */
const LINK_PURPOSE: Partial<Record<OperatorTemplate, 'enrol' | 'relink'>> = {
  operator_invited: 'enrol',
  operator_relink: 'relink',
};

export type OperatorEmailRef = { id: string };

/**
 * Sends one operator outbox email: the same rules as `sendOutboxEmail` (retries, failure, only
 * the sweep calls it), with the link under `/operator` on
 * `APP_BASE_URL`'s origin, where the operator pages live. An operator deactivated since the email
 * was queued gets nothing; the row goes to `failed`, which is final.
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

  const link = new URL(`/operator${email.linkPath}`, config.APP_BASE_URL).toString();
  const template = email.template as OperatorTemplate;
  const purpose = LINK_PURPOSE[template];
  const content = renderOperatorEmail(
    template,
    link,
    purpose ? OPERATOR_LINK_LIFETIME_MS[purpose] : 0,
  );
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
