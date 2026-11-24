import { sql } from 'kysely';
import type { Db } from '../../src/platform/db/db.ts';

/**
 * Waits until `count` sessions of this test file's database are blocked on a lock, so a race test
 * opens its gate only once the other side is really waiting, never after a guessed sleep.
 * Each test file has its own cloned database, so no other file's sessions are counted.
 */
export async function waitForLockWaiters(db: Db, count: number) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const { rows } = await sql<{ waiting: number }>`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `.execute(db);
    if ((rows[0]?.waiting ?? 0) >= count) return;
  }
  throw new Error(`${count} sessions never waited on a lock`);
}
