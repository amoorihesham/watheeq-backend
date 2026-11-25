import { describe, expect, it } from 'vitest';
import type { TestProject } from 'vitest/node';
import { TEST_RUN_LOCK_APP, useTestDatabase, withAdmin } from './database.ts';
import setup from './global-setup.ts';

const database = useTestDatabase();

async function databaseExists(url: string) {
  const name = new URL(url).pathname.slice(1);
  const found = await withAdmin((client) =>
    client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]),
  );
  return found.rowCount === 1;
}

/**
 * Postgres backends of this process's own setup call waiting for the run lock; a real second
 * `vitest run` started meanwhile has another process ID, so this test never cancels it.
 */
async function waitingForRunLock() {
  const waiting = await withAdmin((client) =>
    client.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
        WHERE application_name = $1 AND wait_event_type = 'Lock'`,
      [`${TEST_RUN_LOCK_APP}:${process.pid}`],
    ),
  );
  return waiting.rows.map((row) => row.pid);
}

describe('a second test run on the same Postgres server', () => {
  // This file runs inside a test run, so its global setup already holds the run lock: calling
  // setup again here is exactly what a second `vitest run` started now would do.
  it('waits for the running one instead of dropping its per-file databases', async () => {
    const fakeProject = { provide: () => {} } as unknown as TestProject;
    const secondRun = setup(fakeProject).then(
      () => 'finished',
      (error: Error) => error.message,
    );

    await expect.poll(waitingForRunLock, { timeout: 3000 }).toHaveLength(1);
    expect(await databaseExists(database.url)).toBe(true);

    // Cancel the waiting run's lock query, as killing that second `vitest run` would.
    await withAdmin(async (client) => {
      for (const pid of await waitingForRunLock()) {
        await client.query('SELECT pg_cancel_backend($1)', [pid]);
      }
    });
    expect(await secondRun).toMatch(/canceling statement/);
    expect(await waitingForRunLock()).toHaveLength(0);
    expect(await databaseExists(database.url)).toBe(true);
  });
});
