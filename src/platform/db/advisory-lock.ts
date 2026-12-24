import { sql } from 'kysely';
import { type Db, watchBackend } from './db.ts';

/**
 * Runs `work` only if no other process holds the advisory lock `key`; returns `{ ran: false }`
 * at once, without waiting, when one does.
 * An advisory lock belongs to one database connection, so the lock, the work's reason to exist,
 * and the unlock all use the same dedicated connection. If this process dies, Postgres drops the
 * connection and with it the lock, so no crash leaves the lock stuck.
 * The other way round, a dropped connection frees the lock while `work` still runs, and another
 * process can take it. `work` gets `isHeld` to ask before each piece of work: it says whether the
 * lock's connection has reported an error or its end, with no query, so it never waits.
 * It cannot see a silent network drop until the socket reports it; until then it says held, and
 * the unlock at the end can wait on TCP.
 * `db` must be on a `createPool` pool, as every `createDb` database is, or this throws.
 */
export async function withAdvisoryLock(
  db: Db,
  key: number,
  work: (isHeld: () => boolean) => Promise<void>,
): Promise<{ ran: boolean }> {
  return db.connection().execute(async (connection) => {
    const { rows } = await sql<{ locked: boolean; pid: number }>`
      SELECT pg_try_advisory_lock(${key}) AS locked, pg_backend_pid() AS pid
    `.execute(connection);
    const lock = rows[0];
    if (!lock?.locked) return { ran: false };
    let isHeld: (() => boolean) | undefined;
    async function unlock() {
      try {
        await sql`SELECT pg_advisory_unlock(${key})`.execute(connection);
      } catch (error) {
        // A lock that went with its connection must not replace what `work` returned or threw.
        if ((isHeld?.() ?? true) && !endsSession(error)) throw error;
      }
    }
    try {
      isHeld = watchBackend(lock.pid);
      await work(isHeld);
      return { ran: true };
    } finally {
      await unlock();
    }
  });
}

/** Whether the server closes the connection after this error, which can arrive before the close. */
function endsSession(error: unknown) {
  const { severity } = error as { severity?: unknown };
  return severity === 'FATAL' || severity === 'PANIC';
}
