import type { Deps } from '../deps.ts';
import { sendOutboxEmail } from '../notifications/commands/send-outbox-email.ts';
import { findDueEmails } from '../notifications/due-emails.ts';
import { withAdvisoryLock } from '../platform/db/advisory-lock.ts';

/** One number names this lock for every process on the database (migrations use 7_291_001). */
export const SWEEP_LOCK_KEY = 7_291_002;
const PASS_INTERVAL_MS = 60_000;

/** The part of a Fastify or pino logger the sweep uses. */
export type SweepLog = {
  info(fields: object, message: string): void;
  error(fields: object, message: string): void;
};

export type Sweep = {
  /** One pass, as the timer runs it; tests call it directly with a pinned clock. */
  tick(): Promise<{ ran: boolean }>;
  /** Runs a pass now, then every 60 seconds. */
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
  deps: Pick<Deps, 'db' | 'now' | 'mail' | 'config'>,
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
          { emailId: email.id, tenantId: email.tenantId, err: describe(error) },
          'sweep: sending an email failed',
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
      .catch((error) => log.error({ err: describe(error) }, 'sweep: a pass failed'))
      .finally(() => {
        if (!stopped) timer = setTimeout(run, PASS_INTERVAL_MS);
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

function describe(error: unknown) {
  if (!(error instanceof Error)) return { name: 'NonError' };
  return { name: error.name, code: (error as { code?: unknown }).code, stack: error.stack };
}
