import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deletesOnOf, riyadhDate } from '../src/organization/core/tenant-lifecycle.ts';
import { useTestDatabase } from './support/database.ts';
import { DEMO_INSTANT } from './support/deps.ts';
import { deletionDay, endDateOnDay, lastReadOnlyDay } from './support/tenant-lifecycle.ts';

/**
 * Migrations 0041 and 0043 (ADR 0016, Q6): the only way a member of `watheeq_app` removes audit events is
 * `delete_tenant_audit_events`, and only for a tenant whose deletion day has come on the database's
 * clock. End dates are set relative to the database's own Riyadh date, never an app clock.
 */

const database = useTestDatabase();
const INSUFFICIENT_PRIVILEGE = { code: '42501' };
const NOT_DUE = { code: '55000' };

let owner: pg.Client;
let member: pg.Client;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: database.ownerUrl });
  member = new pg.Client({ connectionString: database.url });
  await Promise.all([owner.connect(), member.connect()]);
});
afterAll(async () => {
  await Promise.all([owner.end(), member.end()]);
});

async function databaseToday(): Promise<string> {
  const result = await member.query<{ today: string }>(
    `SELECT to_char((now() AT TIME ZONE 'Asia/Riyadh')::date, 'YYYY-MM-DD') AS today`,
  );
  return result.rows[0]?.today ?? '';
}

function shift(date: string, days: number): string {
  return new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * A tenant with `events` audit events, whose end date is `endsOn`. The owner seeds it: a member
 * cannot write a past end date (`tenants_ends_on_guard`), and a due one is the point of most cases.
 */
async function tenantWithEvents(endsOn: string | null, events = 2): Promise<string> {
  const tenant = await owner.query<{ id: string }>(
    `INSERT INTO tenants (name, created_at, ends_on) VALUES ('Acme', $1, $2) RETURNING id`,
    [DEMO_INSTANT, endsOn],
  );
  const id = tenant.rows[0]?.id ?? '';
  for (let i = 0; i < events; i++) {
    await owner.query(
      `INSERT INTO audit_events (tenant_id, action, target_type, target_id, at)
       VALUES ($1, 'tenant.created', 'tenant', $1, $2)`,
      [id, DEMO_INSTANT],
    );
  }
  return id;
}

async function eventCount(tenantId: string): Promise<number> {
  const result = await owner.query('SELECT 1 FROM audit_events WHERE tenant_id = $1', [tenantId]);
  return result.rowCount ?? 0;
}

describe('delete_tenant_audit_events, called as a member of watheeq_app', () => {
  it('refuses a direct delete', async () => {
    const tenantId = await tenantWithEvents(null);
    await expect(
      member.query('DELETE FROM audit_events WHERE tenant_id = $1', [tenantId]),
    ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    expect(await eventCount(tenantId)).toBe(2);
  });

  it('refuses a tenant whose deletion day has not come, and a tenant with no end date', async () => {
    const today = await databaseToday();
    const notDue = await tenantWithEvents(endDateOnDay(today, lastReadOnlyDay));
    const noEnd = await tenantWithEvents(null);

    await expect(
      member.query('SELECT delete_tenant_audit_events($1)', [notDue]),
    ).rejects.toMatchObject(NOT_DUE);
    await expect(
      member.query('SELECT delete_tenant_audit_events($1)', [noEnd]),
    ).rejects.toMatchObject(NOT_DUE);
    expect(await eventCount(notDue)).toBe(2);
    expect(await eventCount(noEnd)).toBe(2);
  });

  it("deletes a due tenant's events only, and keeps another tenant's and operator_events", async () => {
    const today = await databaseToday();
    const due = await tenantWithEvents(endDateOnDay(today, deletionDay), 3);
    const other = await tenantWithEvents(endDateOnDay(today, deletionDay), 2);
    await member.query(
      `INSERT INTO operator_events (action, target_type, target_id, at)
       VALUES ('tenant.created', 'tenant', $1, $2)`,
      [due, DEMO_INSTANT],
    );
    const operatorBefore = await owner.query('SELECT 1 FROM operator_events');

    const result = await member.query<{ removed: string }>(
      'SELECT delete_tenant_audit_events($1) AS removed',
      [due],
    );

    expect(result.rows[0]?.removed).toBe('3');
    expect(await eventCount(due)).toBe(0);
    expect(await eventCount(other)).toBe(2);
    expect((await owner.query('SELECT 1 FROM operator_events')).rowCount).toBe(
      operatorBefore.rowCount,
    );
  });

  it('cannot update or truncate audit_events, before or after a run', async () => {
    const today = await databaseToday();
    const due = await tenantWithEvents(endDateOnDay(today, deletionDay + 2));
    await member.query('SELECT delete_tenant_audit_events($1)', [due]);
    for (const statement of ["UPDATE audit_events SET action = 'x'", 'TRUNCATE audit_events']) {
      await expect(member.query(statement), statement).rejects.toMatchObject(
        INSUFFICIENT_PRIVILEGE,
      );
    }
  });
});

describe('who may run the function', () => {
  it('gives a role outside watheeq_app 42501', async () => {
    const today = await databaseToday();
    const due = await tenantWithEvents(endDateOnDay(today, deletionDay));
    await owner.query('BEGIN');
    try {
      await owner.query('CREATE ROLE outsider NOLOGIN');
      await owner.query('GRANT USAGE ON SCHEMA public TO outsider');
      await owner.query('SET LOCAL ROLE outsider');
      await expect(
        owner.query('SELECT delete_tenant_audit_events($1)', [due]),
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    } finally {
      await owner.query('ROLLBACK');
    }
    expect(await eventCount(due)).toBe(2);
  });

  it('is owned by the migration owner, not by watheeq_app, and runs with the owner rights', async () => {
    const result = await owner.query<{ owner: string; definer: boolean; config: string[] }>(
      `SELECT pg_get_userbyid(proowner) AS owner, prosecdef AS definer, proconfig AS config
         FROM pg_proc WHERE proname = 'delete_tenant_audit_events'`,
    );
    const row = result.rows[0];
    expect(row?.owner).not.toBe('watheeq_app');
    expect(row?.definer).toBe(true);
    expect(row?.config).toContain('search_path=pg_catalog, public, pg_temp');
  });
});

describe('the function against an end date being cleared', () => {
  /** Waits until `pid` is blocked by `blockerPid` or `call` has settled, and says which. */
  async function blockedOrSettled(pid: number, blockerPid: number, call: Promise<unknown>) {
    let settled = false;
    call.then(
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
      const result = await member.query<{ blocked: boolean }>(
        'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
        [pid, blockerPid],
      );
      if (result.rows[0]?.blocked) return 'blocked';
    }
    throw new Error('the call neither waited on the blocker nor settled');
  }

  const backendPid = async (client: pg.Client) =>
    (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;

  it('waits for the uncommitted clear, then refuses the tenant (guard: FOR NO KEY UPDATE in migration 0043)', async () => {
    const today = await databaseToday();
    const due = await tenantWithEvents(endDateOnDay(today, deletionDay));
    // The owner is exempt from the end-date trigger, so it can clear a date that is already due.
    const clearing = new pg.Client({ connectionString: database.ownerUrl });
    const caller = new pg.Client({ connectionString: database.url });
    let call: Promise<unknown> | undefined;
    try {
      await Promise.all([clearing.connect(), caller.connect()]);
      const [clearingPid, callerPid] = [await backendPid(clearing), await backendPid(caller)];
      await clearing.query('BEGIN');
      await clearing.query('UPDATE tenants SET ends_on = NULL WHERE id = $1', [due]);

      call = caller.query('SELECT delete_tenant_audit_events($1)', [due]);
      expect(await blockedOrSettled(callerPid, clearingPid, call)).toBe('blocked');
      await clearing.query('COMMIT');

      await expect(call).rejects.toMatchObject(NOT_DUE);
      expect(await eventCount(due)).toBe(2);
    } finally {
      // Ending the blocker rolls back what it left open, so a waiting call can finish.
      await clearing.end();
      await call?.catch(() => {});
      await caller.end();
    }
  });
});

describe('a member shadowing what the function reads with temp objects', () => {
  // A fresh session each time: a session that already ran the function holds its cached plan,
  // which would hide a missing search_path.
  let attacker: pg.Client;
  beforeEach(async () => {
    attacker = new pg.Client({ connectionString: database.url });
    await attacker.connect();
  });
  afterEach(async () => {
    await attacker.end();
  });

  it('cannot make a live tenant look due with a temp tenants table', async () => {
    const live = await tenantWithEvents(null);
    try {
      await attacker.query('CREATE TEMP TABLE tenants (id uuid, ends_on date)');
      await attacker.query(`INSERT INTO tenants VALUES ($1, '2000-01-01')`, [live]);
      await expect(
        attacker.query('SELECT delete_tenant_audit_events($1)', [live]),
      ).rejects.toMatchObject(NOT_DUE);
    } finally {
      await attacker.query('DROP TABLE IF EXISTS pg_temp.tenants');
    }
    expect(await eventCount(live)).toBe(2);
  });

  it('still deletes from the real audit_events when a temp audit_events exists', async () => {
    const today = await databaseToday();
    const due = await tenantWithEvents(endDateOnDay(today, deletionDay));
    try {
      await attacker.query('CREATE TEMP TABLE audit_events (LIKE public.audit_events)');
      await attacker.query('SELECT delete_tenant_audit_events($1)', [due]);
    } finally {
      await attacker.query('DROP TABLE IF EXISTS pg_temp.audit_events');
    }
    expect(await eventCount(due)).toBe(0);
  });
});

describe('the bypass in the delete trigger is the function only', () => {
  async function ownerTransaction(work: () => Promise<void>) {
    await owner.query('BEGIN');
    try {
      await work();
    } finally {
      await owner.query('ROLLBACK');
    }
  }

  it("lets a mark for one tenant delete only that tenant's events", async () => {
    const today = await databaseToday();
    const marked = await tenantWithEvents(endDateOnDay(today, deletionDay));
    const other = await tenantWithEvents(endDateOnDay(today, deletionDay));
    await ownerTransaction(async () => {
      await owner.query(`SELECT set_config('watheeq.deleting_audit_tenant', $1, true)`, [marked]);
      await expect(
        owner.query('DELETE FROM audit_events WHERE tenant_id = $1', [other]),
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    });
  });

  it('is cleared when the function returns, in the same transaction', async () => {
    const today = await databaseToday();
    const first = await tenantWithEvents(endDateOnDay(today, deletionDay));
    await ownerTransaction(async () => {
      await owner.query('SELECT delete_tenant_audit_events($1)', [first]);
      await owner.query(
        `INSERT INTO audit_events (tenant_id, action, target_type, target_id, at)
         VALUES ($1, 'tenant.created', 'tenant', $1, $2)`,
        [first, DEMO_INSTANT],
      );
      await expect(
        owner.query('DELETE FROM audit_events WHERE tenant_id = $1', [first]),
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    });
  });

  it('does not work for a role other than the function owner, even with the mark and DELETE', async () => {
    const today = await databaseToday();
    const due = await tenantWithEvents(endDateOnDay(today, deletionDay));
    await ownerTransaction(async () => {
      await owner.query('CREATE ROLE deleter NOLOGIN');
      await owner.query('GRANT USAGE ON SCHEMA public TO deleter');
      await owner.query('GRANT SELECT, DELETE ON audit_events TO deleter');
      await owner.query(`SELECT set_config('watheeq.deleting_audit_tenant', $1, true)`, [due]);
      await owner.query('SET LOCAL ROLE deleter');
      await expect(
        owner.query('DELETE FROM audit_events WHERE tenant_id = $1', [due]),
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    });
  });
});

describe('the end date of a tenant, written as a member', () => {
  const CHECK_VIOLATION = { code: '23514' };
  const setEndsOn = (tenantId: string, endsOn: string | null) =>
    member.query('UPDATE public.tenants SET ends_on = $2 WHERE id = $1', [tenantId, endsOn]);

  it('refuses to backdate an end date, so a live tenant cannot be made due', async () => {
    const live = await tenantWithEvents(null);
    await member.query('BEGIN');
    try {
      await expect(setEndsOn(live, '2000-01-01')).rejects.toMatchObject({
        ...CHECK_VIOLATION,
        constraint: 'tenants_ends_on_not_past',
      });
    } finally {
      await member.query('ROLLBACK');
    }
    await expect(
      member.query('SELECT delete_tenant_audit_events($1)', [live]),
    ).rejects.toMatchObject(NOT_DUE);
    expect(await eventCount(live)).toBe(2);
  });

  it('refuses to backdate a set end date, and to insert a tenant with a past one', async () => {
    const today = await databaseToday();
    const live = await tenantWithEvents(shift(today, 5));
    await expect(setEndsOn(live, shift(today, -1))).rejects.toMatchObject(CHECK_VIOLATION);
    await expect(
      member.query(`INSERT INTO tenants (name, created_at, ends_on) VALUES ('Late', $1, $2)`, [
        DEMO_INSTANT,
        shift(today, -1),
      ]),
    ).rejects.toMatchObject(CHECK_VIOLATION);
  });

  it('refuses to clear or move an end date whose deletion day has come', async () => {
    const today = await databaseToday();
    const due = await tenantWithEvents(endDateOnDay(today, deletionDay));
    await expect(setEndsOn(due, null)).rejects.toMatchObject({
      ...CHECK_VIOLATION,
      constraint: 'tenants_ends_on_due',
    });
    await expect(setEndsOn(due, shift(today, 10))).rejects.toMatchObject({
      ...CHECK_VIOLATION,
      constraint: 'tenants_ends_on_due',
    });
    const stored = await owner.query('SELECT ends_on FROM tenants WHERE id = $1', [due]);
    expect(stored.rowCount).toBe(1);
    expect(await eventCount(due)).toBe(2);
  });

  it('still moves and clears an end date on its last read-only day', async () => {
    const today = await databaseToday();
    const id = await tenantWithEvents(endDateOnDay(today, lastReadOnlyDay));
    await setEndsOn(id, shift(today, 10));
    await owner.query('UPDATE tenants SET ends_on = $2 WHERE id = $1', [
      id,
      endDateOnDay(today, lastReadOnlyDay),
    ]);
    await setEndsOn(id, null);
    const stored = await owner.query<{ ends_on: string | null }>(
      'SELECT ends_on FROM tenants WHERE id = $1',
      [id],
    );
    expect(stored.rows[0]?.ends_on).toBeNull();
  });

  it('still sets a future or today end date, moves it, and cancels one that is not due', async () => {
    const today = await databaseToday();
    const id = await tenantWithEvents(null);
    await setEndsOn(id, today);
    await setEndsOn(id, shift(today, 30));
    await setEndsOn(id, null);
    const stored = await owner.query<{ ends_on: string | null }>(
      'SELECT ends_on FROM tenants WHERE id = $1',
      [id],
    );
    expect(stored.rows[0]?.ends_on).toBeNull();
  });

  it('lets the owner seed a past end date, which is how a test starts from one', async () => {
    const today = await databaseToday();
    const id = await tenantWithEvents(shift(today, -3));
    expect(await eventCount(id)).toBe(2);
  });
});

describe('the SQL date rule and deletesOnOf agree with a table written by hand', () => {
  // An end date of 2027-03-01 has its deletion day on 2027-03-31 (1 + 30).
  // Riyadh is UTC+3, so its midnight of 2027-03-31 is 2027-03-30 21:00 UTC.
  const endsOn = '2027-03-01';
  const cases = [
    { instant: '2027-03-29T12:00:00.000Z', due: false },
    { instant: '2027-03-30T20:59:59.000Z', due: false },
    { instant: '2027-03-30T20:59:59.999Z', due: false },
    { instant: '2027-03-30T21:00:00.000Z', due: true },
    { instant: '2027-03-30T21:00:00.001Z', due: true },
    { instant: '2027-03-31T00:00:00.000Z', due: true },
    { instant: '2027-03-31T20:59:59.999Z', due: true },
    { instant: '2027-03-31T21:00:00.000Z', due: true },
    { instant: '2027-04-01T12:00:00.000Z', due: true },
  ];

  it('puts the deletion day of 2027-03-01 on 2027-03-31', () => {
    expect(deletesOnOf(endsOn)).toBe('2027-03-31');
  });

  it.each(cases)('at $instant the tenant is due: $due', async ({ instant, due }) => {
    const sql = await member.query<{ due: boolean }>(
      'SELECT tenant_deletion_due($1::date, $2::timestamptz) AS due',
      [endsOn, instant],
    );
    expect(sql.rows[0]?.due).toBe(due);
    expect(deletesOnOf(endsOn) <= riyadhDate(new Date(instant))).toBe(due);
  });
});
