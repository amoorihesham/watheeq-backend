import type { Deps } from '../../deps.ts';
import { emailInputOf, renderEmail } from '../core/email-templates.ts';
import { findEmail, markFailed, markRetry, markSent } from '../queries.ts';
import { deliverEmail, type SendOutcome } from './deliver-email.ts';

export type EmailRef = { tenantId: string; id: string };
export type { SendOutcome };

/**
 * Sends one outbox email and records the result. Called only by the sweep, which holds the
 * advisory lock, so no second sender can be working on the same row.
 * An SMTP refusal is expected and handled here: the row moves to its next retry, or to `failed`
 * after the last attempt. Anything else thrown is a defect and propagates to the sweep.
 */
export async function sendOutboxEmail(
  { db, now, mail, config }: Pick<Deps, 'db' | 'now' | 'mail' | 'config'>,
  { tenantId, id }: EmailRef,
): Promise<SendOutcome> {
  const email = await findEmail(db, tenantId, id);
  if (email?.status !== 'pending') return 'skipped';

  if (!email.recipient) {
    // Erased since the email was queued (FR-8.13): there is nobody to send to, ever.
    await markFailed(db, tenantId, id, email.attempts, 'recipient_erased');
    return 'failed';
  }

  if (email.recipientDeactivated) {
    // Deactivated since the email was queued: nothing is sent to them. Failed is final, so the
    // sweep stops picking the row up; reactivation does not bring the old email back.
    await markFailed(db, tenantId, id, email.attempts, 'recipient_deactivated');
    return 'failed';
  }

  const link = new URL(email.linkPath, config.APP_BASE_URL).toString();
  const content = renderEmail(
    email.recipient.locale,
    emailInputOf(email.template, link, email.reference),
  );

  return deliverEmail(
    { now, mail },
    { to: email.recipient.email, content, previousAttempts: email.attempts },
    {
      sent: (at) => markSent(db, tenantId, id, at),
      retry: (attempts, code, at) => markRetry(db, tenantId, id, attempts, code, at),
      failed: (attempts, code) => markFailed(db, tenantId, id, attempts, code),
    },
  );
}
