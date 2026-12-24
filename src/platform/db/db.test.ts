import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { createPool } from './db.ts';

const t = useTestDeps();
const ROOT = join(import.meta.dirname, '..', '..', '..');

describe('createDb', () => {
  it('reads a date column as the same YYYY-MM-DD text, whatever the machine zone', async () => {
    const { db } = t.deps;
    const tenant = await db
      .insertInto('tenants')
      .values({ name: 'Acme', created_at: DEMO_INSTANT })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('working_calendars')
      .values({
        tenant_id: tenant.id,
        time_zone: 'Asia/Riyadh',
        work_days: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
        working_start: '08:00',
        working_end: '17:00',
        updated_at: DEMO_INSTANT,
      })
      .execute();
    await db
      .insertInto('calendar_days')
      .values({
        tenant_id: tenant.id,
        kind: 'holiday',
        label: 'founding_day',
        start_date: '2026-02-22',
        end_date: '2026-02-22',
      })
      .execute();

    const day = await db
      .selectFrom('calendar_days')
      .select(['start_date', 'end_date'])
      .executeTakeFirstOrThrow();
    expect(day).toEqual({ start_date: '2026-02-22', end_date: '2026-02-22' });

    const calendar = await db
      .selectFrom('working_calendars')
      .select(['work_days', 'updated_at'])
      .executeTakeFirstOrThrow();
    expect(calendar).toEqual({
      work_days: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
      updated_at: DEMO_INSTANT,
    });
  });
});

describe('schema.ts', () => {
  it('matches the migrated database, so it was regenerated after the last migration', async () => {
    // `pnpm db:types` against this file's fresh copy of the migrated template, in check-only mode.
    const verify = promisify(execFile)(
      join(ROOT, 'node_modules', '.bin', 'kysely-codegen'),
      ['--verify', '--url', t.url],
      { cwd: ROOT },
    );
    await expect(verify).resolves.toBeDefined();
  }, 20_000);
});

describe('createPool', () => {
  it('survives an idle connection dying, and logs the error without its detail', async () => {
    const logged: { fields: object; message: string }[] = [];
    const pool = createPool(
      { DATABASE_URL: t.url },
      { error: (fields, message) => logged.push({ fields, message }) },
    );
    try {
      const dead = Object.assign(new Error('terminating connection'), {
        code: '57P01',
        detail: 'Key (email)=(someone@acme.sa) already exists.',
      });

      expect(() => pool.emit('error', dead)).not.toThrow();

      expect(logged).toHaveLength(1);
      expect(logged[0]?.fields).toMatchObject({ err: { code: '57P01' } });
      expect(JSON.stringify(logged)).not.toContain('someone@acme.sa');
    } finally {
      await pool.end();
    }
  });

  it('survives a checked-out connection dying between two queries, logs it once, and connects again', async () => {
    const logged: { fields: object; message: string }[] = [];
    const pool = createPool(
      { DATABASE_URL: t.url },
      { error: (fields, message) => logged.push({ fields, message }) },
    );
    try {
      const client = await pool.connect();
      const ended = new Promise<void>((resolve) => client.once('end', () => resolve()));
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await pool.query('SELECT pg_terminate_backend($1)', [rows[0]?.pid]);
      await ended;

      expect(logged).toEqual([
        expect.objectContaining({ fields: { err: expect.objectContaining({ code: '57P01' }) } }),
      ]);
      await expect(client.query('SELECT 1')).rejects.toThrow();
      client.release();
      expect((await pool.query('SELECT 1 AS alive')).rows).toEqual([{ alive: 1 }]);
    } finally {
      await pool.end();
    }
  });
});
