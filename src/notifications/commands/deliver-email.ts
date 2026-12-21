import type { Deps } from '../../deps.ts';
import { MailDeliveryError } from '../../platform/mail/mail.ts';
import type { EmailContent } from '../core/email-templates.ts';
import { afterFailure, MAX_ATTEMPTS } from '../core/retry-schedule.ts';

export type SendOutcome = 'sent' | 'retry_scheduled' | 'failed' | 'skipped';

/** How one outbox table records the result of a send; each outbox supplies its own writes. */
export type OutboxMarks = {
  sent(at: Date): Promise<void>;
  retry(attempts: number, errorCode: string, nextAttemptAt: Date): Promise<void>;
  failed(attempts: number, errorCode: string): Promise<void>;
};

/**
 * Sends one email and records the result, with the one retry and failure rule of every outbox
 * (design.md section 5): an SMTP refusal moves the row to its next retry, or to `failed` after
 * the last attempt. Anything else thrown is a defect and propagates to the sweep.
 * `previousAttempts` is how many sends the row has had before this one.
 */
export async function deliverEmail(
  { now, mail }: Pick<Deps, 'now' | 'mail'>,
  message: { to: string; content: EmailContent; previousAttempts: number },
  marks: OutboxMarks,
): Promise<SendOutcome> {
  const attempts = message.previousAttempts + 1;
  try {
    await mail.send({ to: message.to, ...message.content });
  } catch (error) {
    if (!(error instanceof MailDeliveryError)) throw error;
    const next = afterFailure(attempts, now());
    if (next.kind === 'give_up') {
      await marks.failed(Math.min(attempts, MAX_ATTEMPTS), error.code);
      return 'failed';
    }
    await marks.retry(attempts, error.code, next.at);
    return 'retry_scheduled';
  }
  await marks.sent(now());
  return 'sent';
}
