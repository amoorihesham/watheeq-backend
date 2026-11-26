import { findStaleUploads, removeStaleUpload } from '../attachments/commands/clean-up-uploads.ts';
import { purgeDeadSessions, purgeLoginFailures } from '../auth/commands/purge-expired.ts';
import type { Deps } from '../deps.ts';
import { sendOutboxEmail } from '../notifications/commands/send-outbox-email.ts';
import { findDueEmails } from '../notifications/due-emails.ts';
import { withAdvisoryLock } from '../platform/db/advisory-lock.ts';
import { serializeError } from '../platform/http/logging.ts';

/** One number names this lock for every process on the database (migrations use 7_291_001). */
export const SWEEP_LOCK_KEY = 7_291_002;

/** The part of a Fastify or pino logger the sweep uses. */
export type SweepLog = {
  info(fields: object, message: string): void;
  error(fields: object, message: string): void;
};

export type Sweep = {
  /** One pass, as the timer runs it; tests call it directly with a pinned clock. */
  tick(): Promise<{ ran: boolean }>;
  /** Runs a pass now, then one every `SWEEP_INTERVAL_MS` (60 seconds unless a dev profile sets it). */
  start(): void;
  /** Stops scheduling and waits for the pass in progress, so shutdown never cuts an email in half. */
  stop(): Promise<void>;
};

/**
 * The every-minute loop (design.md section 5). Each pass holds a Postgres advisory lock, so with
 * several app instances only one works at a time, and handles each item inside its own
 * try/catch, so one defect never stops the rest. Features add their work to `pass` as they arrive.
 */
export function createSweep(
  deps: Pick<Deps, 'db' | 'now' | 'mail' | 'config' | 'storage'>,
  { log }: { log: SweepLog },
): Sweep {
  async function pass() {
    for (const email of await findDueEmails(deps)) {
      try {
        await sendOutboxEmail(deps, email);
      } catch (error) {
        // A defect, since SMTP refusals are handled by the command. The email stays pending
        // and is tried again next pass. IDs only: no address, and no Postgres `detail` (row values).
        log.error(
          { emailId: email.id, tenantId: email.tenantId, err: serializeError(error) },
          'sweep: sending an email failed',
        );
      }
    }
    await cleanUp();
  }

  /**
   * Housekeeping after the emails, so a slow clean-up never delays one. Each kind is separate, so
   * one failing never stops the others; whatever fails stays in its table and is tried next pass.
   */
  async function cleanUp() {
    for (const purge of [purgeDeadSessions, purgeLoginFailures]) {
      try {
        await purge(deps);
      } catch (error) {
        log.error({ task: purge.name, err: serializeError(error) }, 'sweep: a purge failed');
      }
    }
    let stale: Awaited<ReturnType<typeof findStaleUploads>> = [];
    try {
      stale = await findStaleUploads(deps);
    } catch (error) {
      log.error({ err: serializeError(error) }, 'sweep: listing stale uploads failed');
    }
    for (const upload of stale) {
      try {
        await removeStaleUpload(deps, upload);
      } catch (error) {
        // Most likely storage is down; the row is still there, so the next pass tries again.
        log.error(
          { attachmentId: upload.id, tenantId: upload.tenantId, err: serializeError(error) },
          'sweep: removing a stale upload failed',
        );
      }
    }
  }

  async function tick() {
    return withAdvisoryLock(deps.db, SWEEP_LOCK_KEY, pass);
  }

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = true;

  function run() {
    running = tick()
      .catch((error) => log.error({ err: serializeError(error) }, 'sweep: a pass failed'))
      .finally(() => {
        if (!stopped) timer = setTimeout(run, deps.config.SWEEP_INTERVAL_MS);
      });
  }

  return {
    tick,
    start() {
      if (!stopped) return;
      stopped = false;
      run();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
