import nodemailer from 'nodemailer';
import type { Config } from '../config/config.ts';

export type MailMessage = {
  to: string;
  subject: string;
  text: string;
};

/** The sender of every email; the one module that knows SMTP (design.md section 6). */
export type Mail = {
  /** Resolves once the SMTP server accepted the message; throws `MailDeliveryError` if it did not. */
  send(message: MailMessage): Promise<void>;
  close(): void;
};

/**
 * The SMTP server did not take the message: unreachable, refused, or timed out. Expected and
 * worth retrying, unlike a defect in our own code, so callers can tell the two apart.
 * `code` is the transport's code (such as `ECONNECTION`), never its message, which can hold the address.
 */
export class MailDeliveryError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`Mail was not delivered: ${code}`);
    this.name = 'MailDeliveryError';
    this.code = code;
  }
}

const SMTP_TIMEOUT_MS = 10_000;

/** Builds the sender over a pooled SMTP connection; it connects on the first send, not here. */
export function createMail(config: Pick<Config, 'SMTP_HOST' | 'SMTP_PORT' | 'MAIL_FROM'>): Mail {
  const transport = nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    // Locally Mailpit speaks plain SMTP; a production host's port 465 or STARTTLS is negotiated by nodemailer.
    secure: config.SMTP_PORT === 465,
    pool: true,
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
  });

  return {
    async send({ to, subject, text }) {
      try {
        await transport.sendMail({ from: config.MAIL_FROM, to, subject, text });
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        throw new MailDeliveryError(typeof code === 'string' ? code : 'UNKNOWN');
      }
    },
    close() {
      transport.close();
    },
  };
}
