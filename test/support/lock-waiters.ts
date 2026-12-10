import { sql } from 'kysely';
import type { Db } from '../../src/platform/db/db.ts';

/**
 * Waits until `count` sessions of this test file's database are blocked on a lock, so a race test
 * opens its gate only once the other side is really waiting, never after a guessed sleep.
 * Each test file has its own cloned database, so no other file's sessions are counted.
 */
export async function waitForLockWaiters(db: Db, count: number) {
  // A time limit, not a number of tries: on a loaded machine the other side may take longer to
  // reach its lock wait than a fixed count of quick queries lasts. No sleep between queries.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { rows } = await sql<{ waiting: number }>`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `.execute(db);
    if ((rows[0]?.waiting ?? 0) >= count) return;
  }
  throw new Error(`${count} sessions never waited on a lock`);
}

/**
 * Runs `work` in a transaction and keeps it open, its row locks held, until `release()`.
 * Resolves once `work` is done, so the caller acts while the locks are certainly held.
 */
export async function heldOpen(db: Db, work: (tx: Db) => Promise<unknown>) {
  let release!: () => void;
  let held!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const isHeld = new Promise<void>((resolve) => (held = resolve));
  const done = db.transaction().execute(async (tx) => {
    await work(tx);
    held();
    await released;
  });
  // A failing `work` rejects `done` before `held` is called; whichever settles first wins.
  await Promise.race([isHeld, done]);
  return { release, done };
}

/**
 * Runs `work` in a transaction that gives up waiting for any lock after one second, so a test
 * that expects no waiting fails fast with Postgres's "lock timeout" instead of hanging.
 */
export function withoutWaiting<T>(db: Db, work: (tx: Db) => Promise<T>) {
  return db.transaction().execute(async (tx) => {
    await sql`SET LOCAL lock_timeout = '1s'`.execute(tx);
    return work(tx);
  });
}

/**
 * Waits until `count` sessions are blocked on a lock or `run` has settled, whichever comes first,
 * and says which. A race test uses it to tell "queued behind the lock under test" from "never
 * needed to wait", without a sleep; it gives up after 5 seconds like `waitForLockWaiters`.
 */
export async function blockedOrSettled(
  db: Db,
  count: number,
  run: Promise<unknown>,
): Promise<'blocked' | 'settled'> {
  let settled = false;
  run.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (settled) return 'settled';
    const { rows } = await sql<{ waiting: number }>`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `.execute(db);
    if ((rows[0]?.waiting ?? 0) >= count) return 'blocked';
  }
  throw new Error(`neither ${count} lock waiters nor a settled run`);
}
