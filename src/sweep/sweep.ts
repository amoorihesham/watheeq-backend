import { findStaleUploads, removeStaleUpload } from '../attachments/commands/clean-up-uploads.ts';
import { purgeDeadSessions, purgeLoginFailures } from '../auth/commands/purge-expired.ts';
import type { Deps } from '../deps.ts';
import { purgeContactEmails } from '../notifications/commands/purge-contact-emails.ts';
import { queueDeletionReminders } from '../notifications/commands/queue-deletion-reminders.ts';
import { queueExportNotices } from '../notifications/commands/queue-export-notices.ts';
import { sendContactEmail } from '../notifications/commands/send-contact-email.ts';
import { sendOperatorEmail } from '../notifications/commands/send-operator-email.ts';
import { sendOutboxEmail } from '../notifications/commands/send-outbox-email.ts';
import {
  findDueContactEmails,
  findDueEmails,
  findDueOperatorEmails,
} from '../notifications/due-emails.ts';
import {
  purgeOperatorLoginFailures,
  purgeOperatorSessions,
} from '../operators/commands/purge-expired.ts';
import {
  buildTenantExport,
  findTenantExportDue,
} from '../organization/commands/build-tenant-export.ts';
import {
  deleteTenantData,
  findTenantDeletionDue,
} from '../organization/commands/delete-tenant-data.ts';
import {
  delayDeletionRetry,
  findUnfinishedDeletionRuns,
  recordDeletionFailure,
} from '../organization/commands/record-deletion-failure.ts';
import {
  findExportDiscardsDue,
  removeDiscardedExport,
} from '../organization/commands/remove-discarded-export.ts';
import { withAdvisoryLock } from '../platform/db/advisory-lock.ts';
import { serializeError } from '../platform/http/logging.ts';
import { storeAnswered } from '../platform/storage/upload.ts';
import {
  type EscalationCandidate,
  fireEscalations,
  listEscalationCandidates,
} from '../requests/commands/fire-escalations.ts';

/** One number names this lock for every process on the database (migrations use 7_291_001). */
export const SWEEP_LOCK_KEY = 7_291_002;

/** An escalation pass slower than this is the Q2 trigger to store `next_check_at` (phase 6). */
const ESCALATION_SLOW_MS = 1000;

/** An export build slower than this is the trigger to give exports their own loop (ADR 0017). */
const EXPORT_SLOW_MS = 30_000;

/** A deletion run slower than this is the trigger to give deletion its own loop (ADR 0017). */
const DELETION_SLOW_MS = 30_000;

/** Whether the pass still holds the sweep's lock (`withAdvisoryLock`). */
type IsHeld = () => boolean;

/**
 * The items one by one, ending early once the lock is lost. The step still runs what follows its
 * loop, and `pass` stops after the step.
 */
function* whileHeld<Item>(items: Item[], isHeld: IsHeld) {
  for (const item of items) {
    if (!isHeld()) return;
    yield item;
  }
}

/** The part of a Fastify or pino logger the sweep uses. */
export type SweepLog = {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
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
 * The lock goes with its database connection, so a pass asks before each item and after each step
 * whether it still holds it. Once it is lost, another instance may be working: the item in progress
 * is finished, and the rest waits for the next pass. The two queuing steps have no items to stop
 * between and finish whole, which is safe because the outbox's unique key queues each email once.
 */
export function createSweep(
  deps: Pick<Deps, 'db' | 'now' | 'mail' | 'config' | 'storage'>,
  {
    log,
    elapsedClock = () => performance.now(),
  }: {
    log: SweepLog;
    /** Milliseconds on a monotonic clock; tests pass their own, since `performance.now` is shared by the whole process. */
    elapsedClock?: () => number;
  },
): Sweep {
  async function pass(isHeld: IsHeld) {
    for (const step of [
      escalate,
      closeUnfinishedDeletionRuns,
      // Before the outboxes, so an alert or a certificate queued now goes out in this same pass.
      deleteDueTenant,
      // Three outboxes, each in its own try, so a failure in one never stops the other.
      sendTenantEmails,
      sendOperatorEmails,
      buildExport,
      queueNotices,
      queueReminders,
      sendContactEmails,
      removeDiscardedExports,
      cleanUp,
    ]) {
      await step(isHeld);
      if (!isHeld()) {
        log.warn({}, 'sweep: the pass lost its lock and stopped; the next pass does the rest');
        return;
      }
    }
  }

  async function sendTenantEmails(isHeld: IsHeld) {
    let due: Awaited<ReturnType<typeof findDueEmails>> = [];
    try {
      due = await findDueEmails(deps);
    } catch (error) {
      log.error({ err: serializeError(error) }, 'sweep: listing due emails failed');
    }
    for (const email of whileHeld(due, isHeld)) {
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
  }

  async function sendOperatorEmails(isHeld: IsHeld) {
    let due: Awaited<ReturnType<typeof findDueOperatorEmails>> = [];
    try {
      due = await findDueOperatorEmails(deps);
    } catch (error) {
      log.error({ err: serializeError(error) }, 'sweep: listing due operator emails failed');
    }
    for (const email of whileHeld(due, isHeld)) {
      try {
        await sendOperatorEmail(deps, email);
      } catch (error) {
        log.error(
          { operatorEmailId: email.id, err: serializeError(error) },
          'sweep: sending an operator email failed',
        );
      }
    }
  }

  /**
   * Builds the export of one read-only tenant (ADR 0017), the next that is due. One per pass keeps a
   * long build from stalling the rest for many tenants at once; the pass logs how long it took, and
   * a build over 30 seconds is the trigger to give exports their own loop. A failure is logged and
   * retried at the time the attempt recorded.
   */
  async function buildExport() {
    let due: Awaited<ReturnType<typeof findTenantExportDue>> = null;
    try {
      due = await findTenantExportDue(deps);
    } catch (error) {
      log.error({ err: serializeError(error) }, 'sweep: listing the export due failed');
    }
    if (!due) return;
    const started = elapsedClock();
    try {
      const built = await buildTenantExport(deps, due);
      const durationMs = Math.round(elapsedClock() - started);
      const report = durationMs > EXPORT_SLOW_MS ? log.warn : log.info;
      report.call(log, { tenantId: due.tenantId, built, durationMs }, 'sweep: tenant export');
    } catch (error) {
      log.error(
        { tenantId: due.tenantId, err: serializeError(error) },
        'sweep: building a tenant export failed',
      );
    }
  }

  /**
   * Deletes the data of one tenant whose deletion day has come (ADR 0017), the next that is due:
   * one per pass, because a run deletes every stored file and row of a tenant and must not stall
   * the rest for many tenants at once. A tenant that failed is skipped until its recorded retry
   * time, the first 00:00 Riyadh after the run started, so it never blocks the others, and for good once its deletion
   * stopped (`DELETION_MAX_ATTEMPTS`). It runs right after the escalations and before
   * every outbox; from the deletion day (`tenant-lifecycle.ts`) no session, operator command, or
   * other step touches the tenant, except the removal of discarded exports, which touches only
   * `tenant_export_discards` (the lock order exception of `deleteTenantData`). A failure is
   * recorded on the tenant and alerts the Owners (`recordDeletionFailure`), and each of the two is
   * logged apart, so one never hides the other. When even the record fails, the tenant still waits
   * for that midnight, so it cannot hold the others. The pass logs the run's time, and a run over 30 seconds
   * is the trigger for its own loop.
   */
  async function deleteDueTenant() {
    let due: Awaited<ReturnType<typeof findTenantDeletionDue>> = null;
    try {
      due = await findTenantDeletionDue(deps);
    } catch (error) {
      log.error({ err: serializeError(error) }, 'sweep: listing the deletion due failed');
    }
    if (!due) return;
    const started = elapsedClock();
    try {
      const result = await deleteTenantData(deps, due.id, {
        backupRetentionDays: deps.config.BACKUP_RETENTION_DAYS,
      });
      const durationMs = Math.round(elapsedClock() - started);
      const report = durationMs > DELETION_SLOW_MS ? log.warn : log.info;
      report.call(
        log,
        { tenantId: due.id, deleted: result.deleted, durationMs },
        'sweep: tenant deletion',
      );
    } catch (error) {
      log.error(
        { tenantId: due.id, err: serializeError(error) },
        'sweep: deleting a tenant failed',
      );
      await recordFailedDeletion(due.id);
    }
  }

  /**
   * Records every run record still open as failed, before the due list is read, so a run that died
   * is retried like any failure and still alerts or stops.
   */
  async function closeUnfinishedDeletionRuns(isHeld: IsHeld) {
    let unfinished: string[] = [];
    try {
      unfinished = await findUnfinishedDeletionRuns(deps);
    } catch (error) {
      log.error({ err: serializeError(error) }, 'sweep: listing unfinished deletion runs failed');
    }
    for (const tenantId of whileHeld(unfinished, isHeld)) {
      log.warn({ tenantId }, 'sweep: a deletion run never finished, recording it as failed');
      await recordFailedDeletion(tenantId);
    }
  }

  /** Never throws, so one tenant whose failure cannot be recorded stops nothing else. */
  async function recordFailedDeletion(tenantId: string) {
    try {
      await recordDeletionFailure(deps, tenantId);
    } catch (recordError) {
      log.error(
        { tenantId, err: serializeError(recordError) },
        'sweep: recording a failed deletion failed',
      );
      // Left alone, `deletion_next_at` stays null and the next pass picks this tenant again,
      // ahead of every other due tenant, so it would block them all: wait for the next day instead.
      try {
        await delayDeletionRetry(deps, tenantId);
      } catch (delayError) {
        log.error(
          { tenantId, err: serializeError(delayError) },
          'sweep: delaying a failed deletion failed',
        );
      }
    }
  }

  /** After the build and before the contact sender, so a notice queued now goes out in this pass. */
  async function queueNotices() {
    try {
      await queueExportNotices(deps);
    } catch (error) {
      log.error({ err: serializeError(error) }, 'sweep: queuing export notices failed');
    }
  }

  /** Before the contact sender, so a reminder queued now goes out in this same pass. */
  async function queueReminders() {
    try {
      await queueDeletionReminders(deps);
    } catch (error) {
      log.error({ err: serializeError(error) }, 'sweep: queuing deletion reminders failed');
    }
  }

  async function sendContactEmails(isHeld: IsHeld) {
    let due: Awaited<ReturnType<typeof findDueContactEmails>> = [];
    try {
      due = await findDueContactEmails(deps);
    } catch (error) {
      log.error({ err: serializeError(error) }, 'sweep: listing due contact emails failed');
    }
    for (const email of whileHeld(due, isHeld)) {
      try {
        await sendContactEmail(deps, email);
      } catch (error) {
        log.error(
          { contactEmailId: email.id, err: serializeError(error) },
          'sweep: sending a contact email failed',
        );
      }
    }
  }

  /**
   * Removes the export files that a cancel or a build left to remove, after the emails, so it never
   * delays one of this pass. A call the store refuses leaves its discard for the next pass and the
   * rest go on. A call that got no answer ends the step, so a store that is down costs one timeout
   * a pass and not one per file.
   */
  async function removeDiscardedExports(isHeld: IsHeld) {
    let due: Awaited<ReturnType<typeof findExportDiscardsDue>> = [];
    try {
      due = await findExportDiscardsDue(deps);
    } catch (error) {
      log.error({ err: serializeError(error) }, 'sweep: listing discarded exports failed');
    }
    for (const discard of whileHeld(due, isHeld)) {
      try {
        await removeDiscardedExport(deps, discard);
      } catch (error) {
        log.error(
          { ...discard, err: serializeError(error) },
          'sweep: removing a discarded export failed',
        );
        if (!storeAnswered(error)) break;
      }
    }
  }

  /**
   * Fires the escalation levels that are due, before the emails, so a breach email queued now goes
   * out in this same pass (NFR-8). Each request is apart, so one defect never stops the others; a
   * failed request rolls back whole and is tried again next pass. The pass logs its duration:
   * over 1 second is the trigger to store `next_check_at` instead of recomputing every clock (Q2).
   */
  async function escalate(isHeld: IsHeld) {
    const started = elapsedClock();
    let candidates: EscalationCandidate[] = [];
    try {
      candidates = await listEscalationCandidates(deps, log);
    } catch (error) {
      log.error({ err: serializeError(error) }, 'sweep: listing escalation candidates failed');
    }
    let checked = 0;
    let fired = 0;
    for (const candidate of whileHeld(candidates, isHeld)) {
      checked += 1;
      try {
        fired += (await fireEscalations(deps, candidate)).length;
      } catch (error) {
        log.error(
          { requestId: candidate.id, tenantId: candidate.tenantId, err: serializeError(error) },
          'sweep: firing escalations failed',
        );
      }
    }
    const durationMs = Math.round(elapsedClock() - started);
    // Over the Q2 trigger the pass is a warning, so it is seen before it is a problem.
    const report = durationMs > ESCALATION_SLOW_MS ? log.warn : log.info;
    report.call(
      log,
      { requests: candidates.length, checked, fired, durationMs },
      'sweep: escalations',
    );
  }

  /**
   * Housekeeping after the emails, so a slow clean-up never delays one. Each kind is separate, so
   * one failing never stops the others; whatever fails stays in its table and is tried next pass.
   */
  async function cleanUp(isHeld: IsHeld) {
    const purges = [
      purgeDeadSessions,
      purgeLoginFailures,
      purgeOperatorLoginFailures,
      purgeOperatorSessions,
      purgeContactEmails,
    ];
    for (const purge of whileHeld(purges, isHeld)) {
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
    for (const upload of whileHeld(stale, isHeld)) {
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
