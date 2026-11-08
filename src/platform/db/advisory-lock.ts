import { sql } from 'kysely';
import type { Db } from './db.ts';

/**
 * Runs `work` only if no other process holds the advisory lock `key`; returns `{ ran: false }`
 * at once, without waiting, when one does.
 * An advisory lock belongs to one database connection, so the lock, the work's reason to exist,
 * and the unlock all use the same dedicated connection. If this process dies, Postgres drops the
 * connection and with it the lock, so no crash leaves the lock stuck.
 */
export async function withAdvisoryLock(
  db: Db,
  key: number,
  work: () => Promise<void>,
): Promise<{ ran: boolean }> {
  return db.connection().execute(async (connection) => {
    const { rows } = await sql<{
      locked: boolean;
    }>`SELECT pg_try_advisory_lock(${key}) AS locked`.execute(connection);
    if (!rows[0]?.locked) return { ran: false };
    try {
      await work();
      return { ran: true };
    } finally {
      await sql`SELECT pg_advisory_unlock(${key})`.execute(connection);
    }
  });
}
