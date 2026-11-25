import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TestProject } from 'vitest/node';
import { holdTestRunLock, TEST_RUN_LOCK_APP, useTestDatabase, withAdmin } from './database.ts';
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

describe('the test run lock', () => {
  // The global setup of this run already holds the lock, so every call below has to wait.
  const exitCode = process.exitCode;
  afterEach(() => {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  });

  it('gives up after its wait and names the run that holds the lock', async () => {
    const waited = await holdTestRunLock({ waitMs: 300 }).catch((error: Error) => error);

    expect(waited).toBeInstanceOf(Error);
    expect((waited as Error).message).toMatch(
      new RegExp(`held by Postgres backend \\d+, application_name "${TEST_RUN_LOCK_APP}:\\d+"`),
    );
    expect(await waitingForRunLock()).toHaveLength(0);
  });

  it('reports a lost connection instead of crashing the process', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A key of its own, so this call takes the lock at once, as the real setup does when it holds it.
    const key = 1_000_000 + Math.floor(Math.random() * 1_000_000);
    const lock = await holdTestRunLock({ key });

    // As a Postgres restart would: the server ends the connection that holds the lock.
    await withAdmin((client) =>
      client.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks
          WHERE locktype = 'advisory' AND classid = 0 AND objid = $1 AND granted`,
        [key],
      ),
    );

    await expect.poll(() => logged.mock.calls.length).toBeGreaterThan(0);
    expect(String(logged.mock.calls[0]?.[0])).toMatch(/^test run lock lost: /);
    expect(process.exitCode).toBe(1);
    await lock.release().catch(() => {});
  });
});
