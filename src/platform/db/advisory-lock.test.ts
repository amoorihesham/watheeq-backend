import { execFileSync } from 'node:child_process';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { withAdvisoryLock } from './advisory-lock.ts';
import type { Db } from './db.ts';
import type { DB } from './schema.ts';

const t = useTestDeps();
const KEY = 7_291_999;

async function lockPid() {
  const { rows } = await sql<{ pid: number }>`
    SELECT pid FROM pg_locks
     WHERE locktype = 'advisory' AND granted AND objid = ${KEY}
       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
  `.execute(t.deps.db);
  return rows[0]?.pid as number;
}

/**
 * Ends the backend while this process's event loop stands still, so the unlock is sent before the
 * process has read that the connection ended.
 */
function endUnnoticed(pid: number) {
  const script = `
    import pg from 'pg';
    const client = new pg.Client({ connectionString: process.argv[1] });
    await client.connect();
    await client.query('SELECT pg_terminate_backend($1, 2000)', [process.argv[2]]);
    await client.end();
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script, t.url, String(pid)], {
    timeout: 5_000,
  });
}

/** Ends the backend and returns once `isHeld` knows. */
async function endNoticed(pid: number, isHeld: () => boolean) {
  await sql`SELECT pg_terminate_backend(${pid}, 2000)`.execute(t.deps.db);
  await vi.waitFor(() => expect(isHeld()).toBe(false));
}

// Guards in advisory-lock.ts: the two conditions under which a failed unlock is not thrown.
describe('withAdvisoryLock, when its connection ends during the work', () => {
  const drops: [string, (pid: number, isHeld: () => boolean) => unknown][] = [
    ['before the process has heard', endUnnoticed],
    ['after the process has heard', endNoticed],
  ];

  /**
   * Runs the case, then waits until the pool has heard of the drop: until then it still holds the
   * dead connection and would hand it to the next case.
   */
  async function lockedAndDropped(
    drop: (pid: number, isHeld: () => boolean) => unknown,
    after: () => void,
  ) {
    let heard: () => boolean = () => true;
    const run = withAdvisoryLock(t.deps.db, KEY, async (isHeld) => {
      heard = isHeld;
      await drop(await lockPid(), isHeld);
      after();
    });
    await run.catch(() => {});
    await vi.waitFor(() => expect(heard()).toBe(false));
    return run;
  }

  it.each(drops)('keeps the result of the work, dropped %s', async (_when, drop) => {
    await expect(lockedAndDropped(drop, () => {})).resolves.toEqual({ ran: true });
  });

  it.each(drops)('keeps the error of the work, dropped %s', async (_when, drop) => {
    await expect(
      lockedAndDropped(drop, () => {
        throw new Error('the work failed');
      }),
    ).rejects.toThrow('the work failed');
  });
});

describe('withAdvisoryLock', () => {
  it('surfaces an unlock that fails on a live connection', async () => {
    const refusingUnlock = t.deps.db.withPlugin({
      transformQuery: ({ node }) =>
        JSON.stringify(node).includes('pg_advisory_unlock')
          ? sql`SELECT 1 / 0`.toOperationNode()
          : node,
      transformResult: async ({ result }) => result,
    });
    // A key of its own: the lock stays on its pooled connection until the file's pool closes.
    await expect(withAdvisoryLock(refusingUnlock, KEY + 1, async () => {})).rejects.toThrow(
      'division by zero',
    );
  });

  it('refuses a database whose pool createPool did not build, and frees the lock', async () => {
    const other: Db = new Kysely<DB>({
      dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: t.url }) }),
    });
    try {
      await expect(withAdvisoryLock(other, KEY, async () => {})).rejects.toThrow('createPool');
      expect(await withAdvisoryLock(t.deps.db, KEY, async () => {})).toEqual({ ran: true });
    } finally {
      await other.destroy();
    }
  });
});
