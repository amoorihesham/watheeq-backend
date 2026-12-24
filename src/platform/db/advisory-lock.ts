import { sql } from 'kysely';
import type { Db } from './db.ts';

/**
 * Runs `work` only if no other process holds the advisory lock `key`; returns `{ ran: false }`
 * at once, without waiting, when one does.
 * An advisory lock belongs to one database connection, so the lock, the work's reason to exist,
 * and the unlock all use the same dedicated connection. If this process dies, Postgres drops the
 * connection and with it the lock, so no crash leaves the lock stuck.
 * The other way round, a dropped connection frees the lock while `work` still runs, and another
 * process can take it. `work` gets `isHeld` to ask before each piece of work: it queries the lock's
 * own connection, which answers only while the session that took the lock is alive.
 */
export async function withAdvisoryLock(
  db: Db,
  key: number,
  work: (isHeld: () => Promise<boolean>) => Promise<void>,
): Promise<{ ran: boolean }> {
  return db.connection().execute(async (connection) => {
    const { rows } = await sql<{
      locked: boolean;
    }>`SELECT pg_try_advisory_lock(${key}) AS locked`.execute(connection);
    if (!rows[0]?.locked) return { ran: false };
    async function isHeld() {
      try {
        await sql`SELECT 1`.execute(connection);
        return true;
      } catch {
        return false;
      }
    }
    try {
      await work(isHeld);
      return { ran: true };
    } finally {
      // A lost lock went with its connection, so there is nothing left to unlock.
      if (await isHeld()) await sql`SELECT pg_advisory_unlock(${key})`.execute(connection);
    }
  });
}
