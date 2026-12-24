import { randomUUID } from 'node:crypto';
import { ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { sql } from 'kysely';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { liveDay, useLiveDay, useTestDeps } from '../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../test/support/lock-waiters.ts';
import { clearMailTo, mailTo } from '../../test/support/mailpit.ts';
import { addActiveOperator } from '../../test/support/operators.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import {
  deletionDay,
  endDateOnDay,
  lastReadOnlyDay,
  startOfDay,
} from '../../test/support/tenant-lifecycle.ts';
import type { Deps } from '../deps.ts';
import { deleteTenantData } from '../organization/commands/delete-tenant-data.ts';
import { recordDeletionFailure } from '../organization/commands/record-deletion-failure.ts';
import { addDays, riyadhDate } from '../organization/core/tenant-lifecycle.ts';
import { replaceCustomerContacts } from '../organization/queries.ts';
import { fixedNow } from '../platform/time/now.ts';
import { createSweep } from './sweep.ts';

/**
 * The sweep's deletion step (T20, ADR 0017). End dates are set against the database's own Riyadh
 * date, because "due" is decided by the database's clock (ADR 0016); the app clock is pinned to
 * 09:00Z of that day, or moved by whole hours and days from it.
 */
const day = useLiveDay(() => t.deps.db);
const t = useTestDeps();

const logged: { fields: object; message: string }[] = [];
const log = {
  info: () => {},
  warn: () => {},
  error: (fields: object, message: string) => logged.push({ fields, message }),
};
const HOUR = 3_600_000;
const atOffset = (ms: number) => new Date(day.instant.getTime() + ms);
/** 00:00 Riyadh, `n` days after the deletion day of a tenant for which today is that day. */
const midnight = (n: number) => startOfDay(endDateOnDay(day.date, deletionDay), deletionDay + n);
const justBefore = (at: Date) => new Date(at.getTime() - 1000);

let owners: { a: string; b: string; deactivated: string; invited: string; billing: string };
let ownerMail: { a: string; b: string };

async function addOperator(role: 'owner' | 'billing', status: 'invited' | 'deactivated') {
  const email = `op-${randomUUID()}@watheeq.sa`;
  const row = await t.deps.db
    .insertInto('operators')
    .values({
      email,
      name: 'Operator',
      role,
      status,
      created_at: day.instant,
      deactivated_at: status === 'deactivated' ? day.instant : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

beforeAll(async () => {
  const at = new Date();
  const a = await addActiveOperator(t.deps, { at, role: 'owner' });
  const b = await addActiveOperator(t.deps, { at, role: 'owner' });
  const billing = await addActiveOperator(t.deps, { at, role: 'billing' });
  owners = {
    a: a.operatorId,
    b: b.operatorId,
    billing: billing.operatorId,
    deactivated: await addOperator('owner', 'deactivated'),
    invited: await addOperator('owner', 'invited'),
  };
  ownerMail = { a: a.email, b: b.email };
});

beforeEach(async () => {
  logged.length = 0;
  await t.deps.db.deleteFrom('operator_outbox_emails').execute();
  await t.deps.db.deleteFrom('contact_outbox_emails').execute();
  // The app has no delete on the run records; an open one would be closed by this case's pass.
  await t.ownerDb.deleteFrom('tenant_deletion_runs').where('finished_at', 'is', null).execute();
  // Other tenants of this file are not part of the case: no end date, nothing due.
  await t.ownerDb
    .updateTable('tenants')
    .set({ ends_on: null })
    .where('deleted_at', 'is', null)
    .execute();
  await clearMailTo(ownerMail.a);
  await clearMailTo(ownerMail.b);
});

/** A tenant with two contacts, a file under each prefix, and an end date that makes today day `endDay`. */
async function newTenant(endDay: number, name = `Deleting ${randomUUID()}`) {
  const tenant = await makeTenant(t.deps, { domain: `del-${randomUUID()}.sa`, name });
  const contacts = [
    { name: 'Alpha', email: `alpha-${randomUUID()}@customer.example`, locale: 'en' as const },
    { name: 'Beta', email: `beta-${randomUUID()}@customer.example`, locale: 'ar' as const },
  ];
  await replaceCustomerContacts(t.deps.db, tenant.tenantId, contacts, day.instant);
  for (const contact of contacts) await clearMailTo(contact.email);
  await setEnd(tenant.tenantId, endDay);
  const key = `attachments/${tenant.tenantId}/${randomUUID()}`;
  const { client, bucket } = t.deps.storage;
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: 'file bytes' }));
  return { ...tenant, name, contacts, key };
}

/** The end date that makes the database call today day `endDay`. */
async function setEnd(tenantId: string, endDay: number) {
  const today = (await liveDay(t.deps.db)).date;
  await t.ownerDb
    .updateTable('tenants')
    .set({ ends_on: endDateOnDay(today, endDay) })
    .where('id', '=', tenantId)
    .execute();
}

async function objectsOf(tenantId: string) {
  const { client, bucket } = t.deps.storage;
  const page = await client.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: `attachments/${tenantId}/` }),
  );
  return page.KeyCount ?? 0;
}

function sweepAt(at: Date, overrides: Partial<Deps> = {}) {
  return createSweep({ ...t.deps, now: fixedNow(at), ...overrides }, { log });
}

const refusingStorage = () => ({
  storage: { ...t.deps.storage, bucket: `no-such-bucket-${randomUUID()}` },
});

function tenantRow(tenantId: string) {
  return t.deps.db
    .selectFrom('tenants')
    .select([
      'deleted_at',
      'backups_expire_on',
      'deletion_attempts',
      'deletion_failed_at',
      'deletion_next_at',
      'deletion_stopped_at',
    ])
    .where('id', '=', tenantId)
    .executeTakeFirstOrThrow();
}

function runsOf(tenantId: string) {
  return t.deps.db
    .selectFrom('tenant_deletion_runs')
    .select(['started_at', 'finished_at', 'result'])
    .where('tenant_id', '=', tenantId)
    .orderBy('started_at')
    .orderBy('id')
    .execute();
}

const resultsOf = async (tenantId: string) => (await runsOf(tenantId)).map((run) => run.result);

/** A run whose process died after it began: the real command, and nobody records its failure. */
async function crashedRun(tenantId: string, at: Date) {
  await expect(
    deleteTenantData({ ...t.deps, now: fixedNow(at), ...refusingStorage() }, tenantId, {
      backupRetentionDays: 25,
    }),
  ).rejects.toThrow();
}

/** The outbox is emptied before each case, and each case has one failing tenant. */
function alerts(template = 'tenant_deletion_failed') {
  return t.deps.db
    .selectFrom('operator_outbox_emails')
    .select(['operator_id', 'template', 'status'])
    .where('template', '=', template)
    .orderBy('id')
    .execute();
}

async function deletedEventData(tenantId: string) {
  const row = await t.deps.db
    .selectFrom('operator_events')
    .select('data')
    .where('tenant_id', '=', tenantId)
    .where('action', '=', 'tenant.deleted')
    .executeTakeFirstOrThrow();
  return row.data;
}

const urgentAlerts = () => alerts('tenant_deletion_stopped');

const urgentMailTo = async (address: string) =>
  (await mailTo(address)).filter((mail) => mail.subject.startsWith('URGENT'));

/** The operator record refuses `action`, so recording a failure itself fails. */
async function withRefusedFailureEvents(
  run: () => Promise<void>,
  action = 'tenant.deletion_failed',
) {
  await sql`
    create function refuse_deletion_failed_event() returns trigger language plpgsql as
    $$ begin
      if new.action = '${sql.raw(action)}' then
        raise exception 'event refused for the test';
      end if;
      return new;
    end $$
  `.execute(t.ownerDb);
  await sql`
    create trigger refuse_deletion_failed_event before insert on operator_events
    for each row execute function refuse_deletion_failed_event()
  `.execute(t.ownerDb);
  try {
    await run();
  } finally {
    await sql`drop trigger refuse_deletion_failed_event on operator_events`.execute(t.ownerDb);
    await sql`drop function refuse_deletion_failed_event()`.execute(t.ownerDb);
  }
}

function failureEvents(tenantId: string, action = 'tenant.deletion_failed') {
  return t.deps.db
    .selectFrom('operator_events')
    .select(['operator_id', 'data'])
    .where('tenant_id', '=', tenantId)
    .where('action', '=', action)
    .orderBy('id')
    .execute();
}

function certificates(tenantId: string) {
  return t.deps.db
    .selectFrom('contact_outbox_emails')
    .select(['recipient_email', 'ends_on', 'status'])
    .where('tenant_id', '=', tenantId)
    .where('template', '=', 'tenant_deletion_certificate')
    .orderBy('id')
    .execute();
}

const ACTIVE_OWNERS = () => [owners.a, owners.b].sort();

describe('the due decision (database clock)', () => {
  it('does nothing on the last read-only day', async () => {
    const tenant = await newTenant(lastReadOnlyDay);
    await sweepAt(day.instant).tick();

    expect((await tenantRow(tenant.tenantId)).deleted_at).toBeNull();
    expect((await tenantRow(tenant.tenantId)).deletion_attempts).toBe(0);
    expect(await objectsOf(tenant.tenantId)).toBe(1);
    expect(await certificates(tenant.tenantId)).toEqual([]);
    expect(await failureEvents(tenant.tenantId)).toEqual([]);
  });

  it('judges due on the database date, not the app clock: an app clock 40 days ahead deletes nothing on the last read-only day', async () => {
    const tenant = await newTenant(lastReadOnlyDay);
    await sweepAt(atOffset(40 * 24 * HOUR)).tick();
    expect((await tenantRow(tenant.tenantId)).deleted_at).toBeNull();
  });

  it('judges due on the database date: an app clock 6 weeks behind still deletes on the deletion day', async () => {
    const tenant = await newTenant(deletionDay);
    const config = { ...t.deps.config, BACKUP_RETENTION_DAYS: 25 };
    await sweepAt(atOffset(-42 * 24 * HOUR), { config }).tick();

    const row = await tenantRow(tenant.tenantId);
    expect(row.deleted_at).not.toBeNull();
    // The dates come from the database's clock too: today's Riyadh date and 25 days on, never
    // the date 6 weeks back that the app clock reads.
    expect(row.backups_expire_on).toBe(addDays(day.date, 25));
    expect(await deletedEventData(tenant.tenantId)).toEqual({
      deletedOn: day.date,
      backupsExpireOn: addDays(day.date, 25),
    });
  });
});

describe('a due tenant', () => {
  it('is deleted on the deletion day, and the certificate states the run date and that date plus the retention', async () => {
    const tenant = await newTenant(deletionDay);
    const config = { ...t.deps.config, BACKUP_RETENTION_DAYS: 14 };

    await sweepAt(day.instant, { config }).tick();

    const row = await tenantRow(tenant.tenantId);
    // The database's own now(), on the database's Riyadh day, not the app clock's 09:00Z.
    expect(row.deleted_at).not.toBeNull();
    expect(row.backups_expire_on).toBe(addDays(day.date, 14));
    expect(await deletedEventData(tenant.tenantId)).toEqual({
      deletedOn: day.date,
      backupsExpireOn: addDays(day.date, 14),
    });
    expect(await objectsOf(tenant.tenantId)).toBe(0);
    expect(await certificates(tenant.tenantId)).toHaveLength(2);

    // Sent in the same pass, to both contacts, with both dates and the tenant's name.
    for (const contact of tenant.contacts) {
      const mail = await mailTo(contact.email);
      expect(mail).toHaveLength(1);
      expect(mail[0]?.text).toContain(day.date);
      expect(mail[0]?.text).toContain(addDays(day.date, 14));
      expect(mail[0]?.text).toContain(tenant.name);
    }
    expect(await certificates(tenant.tenantId)).toEqual([
      expect.objectContaining({ status: 'sent' }),
      expect.objectContaining({ status: 'sent' }),
    ]);
    expect(await alerts()).toEqual([]);
  });

  it('deletes one tenant per pass, and the next on the following pass', async () => {
    const first = await newTenant(deletionDay);
    const second = await newTenant(deletionDay);

    await sweepAt(day.instant).tick();
    const states = await Promise.all(
      [first, second].map(async (x) => (await tenantRow(x.tenantId)).deleted_at !== null),
    );
    expect(states.filter(Boolean)).toHaveLength(1);

    await sweepAt(day.instant).tick();
    const after = await Promise.all(
      [first, second].map(async (x) => (await tenantRow(x.tenantId)).deleted_at !== null),
    );
    expect(after).toEqual([true, true]);
  });
});

describe('the deletion step timing', () => {
  it('logs the run at warn when it takes over 30 seconds, at info otherwise', async () => {
    const lines: { level: string; fields: object; message: string }[] = [];
    const timedLog = {
      info: (fields: object, message: string) => lines.push({ level: 'info', fields, message }),
      warn: (fields: object, message: string) => lines.push({ level: 'warn', fields, message }),
      error: () => {},
    };
    // Every step reads the clock twice, start then end, so the reads alternate: the test owns the
    // clock, and a loaded machine cannot make a run slow.
    const timed = (durationMs: number) => {
      let reads = 0;
      return createSweep(
        { ...t.deps, now: fixedNow(day.instant) },
        { log: timedLog, elapsedClock: () => (reads++ % 2 === 0 ? 0 : durationMs) },
      );
    };
    const deletions = () => lines.filter((l) => l.message === 'sweep: tenant deletion');

    await newTenant(deletionDay);
    await timed(30_000).tick();
    expect(deletions()).toEqual([
      {
        level: 'info',
        fields: expect.objectContaining({ durationMs: 30_000 }),
        message: 'sweep: tenant deletion',
      },
    ]);

    lines.length = 0;
    await newTenant(deletionDay);
    await timed(30_001).tick();
    expect(deletions()).toEqual([
      {
        level: 'warn',
        fields: expect.objectContaining({ durationMs: 30_001 }),
        message: 'sweep: tenant deletion',
      },
    ]);
  });
});

describe('a failed deletion', () => {
  it('alerts every active Owner once in that pass, never a deactivated, invited, or Billing operator, and queues no certificate', async () => {
    const tenant = await newTenant(deletionDay);

    await sweepAt(day.instant, refusingStorage()).tick();

    const row = await tenantRow(tenant.tenantId);
    expect(row.deleted_at).toBeNull();
    expect(row.deletion_attempts).toBe(1);
    expect(row.deletion_failed_at).toEqual(day.instant);
    expect(row.deletion_next_at).toEqual(midnight(1));
    expect(await objectsOf(tenant.tenantId)).toBe(1);
    expect(await certificates(tenant.tenantId)).toEqual([]);
    expect(await failureEvents(tenant.tenantId)).toEqual([
      { operator_id: null, data: { attempts: 1 } },
    ]);

    const queued = await alerts();
    expect(queued.map((a) => a.operator_id).sort()).toEqual(ACTIVE_OWNERS());
    expect(queued.map((a) => a.operator_id)).not.toContain(owners.deactivated);
    expect(queued.map((a) => a.operator_id)).not.toContain(owners.invited);
    expect(queued.map((a) => a.operator_id)).not.toContain(owners.billing);

    // Sent in the same pass, in both languages, with the tenant's ID in a link only: no name.
    for (const address of [ownerMail.a, ownerMail.b]) {
      const mail = await mailTo(address);
      expect(mail).toHaveLength(1);
      expect(mail[0]?.text).not.toContain(tenant.name);
      expect(mail[0]?.text).not.toContain('customer.example');
    }
    expect(logged.map((l) => l.message)).toContain('sweep: deleting a tenant failed');
  });

  it('retries at the next 00:00 Riyadh and not before, records each failure on the tenant, and writes an event and alerts only on the first', async () => {
    const tenant = await newTenant(deletionDay);
    await sweepAt(day.instant, refusingStorage()).tick();

    await sweepAt(justBefore(midnight(1)), refusingStorage()).tick();
    expect((await tenantRow(tenant.tenantId)).deletion_attempts).toBe(1);

    await sweepAt(midnight(1), refusingStorage()).tick();
    const row = await tenantRow(tenant.tenantId);
    expect(row.deletion_attempts).toBe(2);
    expect(row.deletion_failed_at).toEqual(midnight(1));
    expect(row.deletion_next_at).toEqual(midnight(2));
    // The operator record cannot be deleted, so only the failure that alerts is written to it; the
    // attempt count and the failure time are in the tenant row.
    expect((await failureEvents(tenant.tenantId)).map((e) => e.data)).toEqual([{ attempts: 1 }]);
    expect(await alerts()).toHaveLength(2);
  });

  it('is deleted by the retry the day after the deletion day, and the certificate then goes out', async () => {
    const tenant = await newTenant(deletionDay);
    await sweepAt(day.instant, refusingStorage()).tick();
    expect(await certificates(tenant.tenantId)).toEqual([]);

    // A day later by the database's reckoning.
    await setEnd(tenant.tenantId, deletionDay + 1);
    await sweepAt(atOffset(24 * HOUR)).tick();

    const row = await tenantRow(tenant.tenantId);
    // Dated by the database's clock, not the app clock a day on.
    expect(row.deleted_at).not.toBeNull();
    expect(row.deleted_at).not.toEqual(atOffset(24 * HOUR));
    expect(row.deletion_attempts).toBe(2);
    expect(await objectsOf(tenant.tenantId)).toBe(0);
    expect(await certificates(tenant.tenantId)).toHaveLength(2);
    for (const contact of tenant.contacts) expect(await mailTo(contact.email)).toHaveLength(1);
  });

  it('alerts the Owners on the first failure only, not again on a later day', async () => {
    const tenant = await newTenant(deletionDay);
    await sweepAt(day.instant, refusingStorage()).tick();
    expect(await alerts()).toHaveLength(2);

    await setEnd(tenant.tenantId, deletionDay + 1);
    await sweepAt(atOffset(24 * HOUR), refusingStorage()).tick();

    expect((await tenantRow(tenant.tenantId)).deletion_attempts).toBe(2);
    expect(await alerts()).toHaveLength(2);
    expect(await failureEvents(tenant.tenantId)).toHaveLength(1);
  });

  it('alerts no one when a tenant that failed before its deletion day fails again from it', async () => {
    const tenant = await newTenant(deletionDay);
    // The marks of a run begun under an earlier day rule: it failed before this end date's
    // deletion day started.
    await t.ownerDb
      .updateTable('tenants')
      .set({
        deletion_attempts: 1,
        deletion_failed_at: new Date(Date.parse(`${day.date}T00:00:00+03:00`) - 1000),
      })
      .where('id', '=', tenant.tenantId)
      .execute();

    await sweepAt(day.instant, refusingStorage()).tick();

    const row = await tenantRow(tenant.tenantId);
    expect(row.deletion_attempts).toBe(2);
    expect(row.deletion_failed_at).toEqual(day.instant);
    expect(await alerts()).toEqual([]);
    expect(await failureEvents(tenant.tenantId)).toEqual([]);
  });

  it('does not stop the others: a tenant waiting for its retry is skipped and the next one is deleted', async () => {
    const failing = await newTenant(deletionDay);
    await sweepAt(day.instant, refusingStorage()).tick();
    const other = await newTenant(deletionDay);
    await setEnd(failing.tenantId, deletionDay + 1);

    await sweepAt(atOffset(5 * 60_000)).tick();

    expect((await tenantRow(failing.tenantId)).deleted_at).toBeNull();
    expect((await tenantRow(other.tenantId)).deleted_at).not.toBeNull();
  });

  it('stays contained when recording the failure fails too, and the pass still sends its emails', async () => {
    const tenant = await newTenant(deletionDay);
    await withRefusedFailureEvents(async () => {
      await expect(sweepAt(day.instant, refusingStorage()).tick()).resolves.toEqual({ ran: true });
    });

    expect(logged.map((l) => l.message)).toEqual(
      expect.arrayContaining([
        'sweep: deleting a tenant failed',
        'sweep: recording a failed deletion failed',
      ]),
    );
    // Nothing was recorded and the run record stays open, but the tenant waits for the next 00:00
    // Riyadh by the database's clock.
    const row = await tenantRow(tenant.tenantId);
    expect(row.deletion_failed_at).toBeNull();
    expect(row.deletion_next_at).toEqual(midnight(1));
    expect(await resultsOf(tenant.tenantId)).toEqual([null]);

    // The next pass closes it as a failure, and the retry is the day after.
    const nextPass = atOffset(60_000);
    await sweepAt(nextPass).tick();
    expect(await runsOf(tenant.tenantId)).toEqual([
      { started_at: day.instant, finished_at: nextPass, result: 'failed' },
    ]);
    expect((await tenantRow(tenant.tenantId)).deletion_next_at).toEqual(midnight(1));
    expect(await alerts()).toHaveLength(2);
    await sweepAt(midnight(1)).tick();
    expect((await tenantRow(tenant.tenantId)).deleted_at).not.toBeNull();
  });

  it('does not let a tenant whose failure cannot be recorded hold the next due tenant', async () => {
    const stuck = await newTenant(deletionDay);
    const other = await newTenant(deletionDay);

    await withRefusedFailureEvents(async () => {
      await sweepAt(day.instant, refusingStorage()).tick();
    });
    expect((await tenantRow(stuck.tenantId)).deleted_at).toBeNull();

    // An app clock a day back: the stuck tenant's wait (to the database's next midnight) has not
    // passed, so this pass skips it and deletes the other. The database says both are due.
    await sweepAt(atOffset(-24 * HOUR)).tick();

    expect((await tenantRow(stuck.tenantId)).deleted_at).toBeNull();
    expect((await tenantRow(other.tenantId)).deleted_at).not.toBeNull();
  });
});

/** `DELETION_MAX_ATTEMPTS`, written by hand: the first run and 5 daily retries. */
describe('the stop after the last retry', () => {
  const eventsOf = async (tenantId: string) =>
    (
      await t.deps.db
        .selectFrom('operator_events')
        .select('action')
        .where('tenant_id', '=', tenantId)
        .execute()
    ).map((e) => e.action);

  /** The first run on the deletion day and the first four retries, all refused by the store. */
  async function failedUpToTheLastRetry() {
    const tenant = await newTenant(deletionDay);
    await sweepAt(day.instant, refusingStorage()).tick();
    for (let n = 1; n <= 4; n++) await sweepAt(midnight(n), refusingStorage()).tick();
    return tenant;
  }

  it('stops when the fifth retry fails (cap in record-deletion-failure.ts, stop filter in queries.ts): no run after it, and the retries alert no one', async () => {
    const tenant = await failedUpToTheLastRetry();
    const retried = await tenantRow(tenant.tenantId);
    expect(retried.deletion_attempts).toBe(5);
    expect(retried.deletion_stopped_at).toBeNull();
    expect(await alerts()).toHaveLength(2);
    expect(await eventsOf(tenant.tenantId)).toEqual(['tenant.deletion_failed']);

    await sweepAt(midnight(5), refusingStorage()).tick();
    expect((await tenantRow(tenant.tenantId)).deletion_attempts).toBe(6);

    // A day on, with a store that works again: a seventh run would delete the tenant.
    await sweepAt(midnight(6)).tick();
    const after = await tenantRow(tenant.tenantId);
    expect(after.deletion_attempts).toBe(6);
    expect(after.deletion_stopped_at).toEqual(midnight(5));
    expect(after.deleted_at).toBeNull();
    expect(await objectsOf(tenant.tenantId)).toBe(1);
  });

  const stopEvents = (tenantId: string) => failureEvents(tenantId, 'tenant.deletion_stopped');

  it('sends each active Owner one urgent email at the stop, and none after it (the not-yet-stopped check in record-deletion-failure.ts)', async () => {
    const tenant = await failedUpToTheLastRetry();
    expect(await urgentAlerts()).toEqual([]);
    expect(await stopEvents(tenant.tenantId)).toEqual([]);

    await sweepAt(midnight(5), refusingStorage()).tick();

    const queued = await urgentAlerts();
    expect(queued.map((a) => a.operator_id).sort()).toEqual(ACTIVE_OWNERS());
    expect(queued.map((a) => a.status)).toEqual(['sent', 'sent']);
    expect(await stopEvents(tenant.tenantId)).toEqual([
      { operator_id: null, data: { attempts: 6 } },
    ]);
    for (const address of [ownerMail.a, ownerMail.b]) {
      const mail = await urgentMailTo(address);
      expect(mail).toHaveLength(1);
      expect(mail[0]?.text).toContain(`/tenants/${tenant.tenantId}`);
      expect(mail[0]?.text).not.toContain(tenant.name);
      expect(mail[0]?.text).not.toContain('customer.example');
    }

    // A second pass runs nothing, and a failure recorded again for the stopped tenant adds nothing.
    await sweepAt(midnight(6), refusingStorage()).tick();
    await recordDeletionFailure({ ...t.deps, now: fixedNow(midnight(6)) }, tenant.tenantId);
    expect((await tenantRow(tenant.tenantId)).deletion_attempts).toBe(6);
    expect(await runsOf(tenant.tenantId)).toHaveLength(6);
    // A run begun outside the sweep leaves an open record, whose failure must not stop it again.
    await crashedRun(tenant.tenantId, midnight(6));
    await recordDeletionFailure({ ...t.deps, now: fixedNow(midnight(6)) }, tenant.tenantId);
    expect(await resultsOf(tenant.tenantId)).toEqual(Array<string>(7).fill('failed'));
    expect(await urgentAlerts()).toHaveLength(2);
    expect(await stopEvents(tenant.tenantId)).toHaveLength(1);
    expect((await tenantRow(tenant.tenantId)).deletion_stopped_at).toEqual(midnight(5));
    for (const address of [ownerMail.a, ownerMail.b]) {
      expect(await urgentMailTo(address)).toHaveLength(1);
    }
  });

  it('stops, records the stop, and queues the urgent email together or not at all', async () => {
    const tenant = await failedUpToTheLastRetry();

    await withRefusedFailureEvents(async () => {
      await sweepAt(midnight(5), refusingStorage()).tick();
    }, 'tenant.deletion_stopped');

    expect((await tenantRow(tenant.tenantId)).deletion_stopped_at).toBeNull();
    expect(await urgentAlerts()).toEqual([]);
    expect(await stopEvents(tenant.tenantId)).toEqual([]);
  });

  it('that comes with the first failure sends both emails and writes both events', async () => {
    // Five runs begun and none recorded as failed: the sixth is the first failure and the stop.
    const tenant = await newTenant(deletionDay);
    await t.ownerDb
      .updateTable('tenants')
      .set({ deletion_attempts: 5 })
      .where('id', '=', tenant.tenantId)
      .execute();

    await sweepAt(day.instant, refusingStorage()).tick();

    for (const queued of [await alerts(), await urgentAlerts()]) {
      expect(queued.map((a) => a.operator_id).sort()).toEqual(ACTIVE_OWNERS());
    }
    const event = [{ operator_id: null, data: { attempts: 6 } }];
    expect(await failureEvents(tenant.tenantId)).toEqual(event);
    expect(await stopEvents(tenant.tenantId)).toEqual(event);
  });

  it('runs once more when the stop and the retry time are cleared, and a failure stops it again', async () => {
    const tenant = await failedUpToTheLastRetry();
    await sweepAt(midnight(5), refusingStorage()).tick();
    const clear = () =>
      t.ownerDb
        .updateTable('tenants')
        .set({ deletion_stopped_at: null, deletion_next_at: null })
        .where('id', '=', tenant.tenantId)
        .execute();

    await clear();
    await sweepAt(midnight(6), refusingStorage()).tick();
    const again = await tenantRow(tenant.tenantId);
    expect(again.deletion_attempts).toBe(7);
    expect(again.deletion_stopped_at).toEqual(midnight(6));
    // The second stop alerts again; the first-failure alert does not come back.
    expect(await urgentAlerts()).toHaveLength(4);
    expect(await alerts()).toHaveLength(2);
    expect((await stopEvents(tenant.tenantId)).map((e) => e.data)).toEqual(
      expect.arrayContaining([{ attempts: 6 }, { attempts: 7 }]),
    );
    expect(await stopEvents(tenant.tenantId)).toHaveLength(2);

    await clear();
    await sweepAt(midnight(6)).tick();
    expect((await tenantRow(tenant.tenantId)).deleted_at).not.toBeNull();
  });

  it('is deleted with its certificate by a retry that succeeds before the stop', async () => {
    const tenant = await newTenant(deletionDay);
    await sweepAt(day.instant, refusingStorage()).tick();
    await sweepAt(midnight(1), refusingStorage()).tick();

    await sweepAt(midnight(2)).tick();

    const row = await tenantRow(tenant.tenantId);
    expect(row.deleted_at).not.toBeNull();
    expect(row.deletion_attempts).toBe(3);
    expect(row.deletion_stopped_at).toBeNull();
    expect(await certificates(tenant.tenantId)).toHaveLength(2);
  });

  it('stops a tenant that failed twice under the old hourly retry after 4 more failures', async () => {
    const tenant = await newTenant(deletionDay);
    await t.ownerDb
      .updateTable('tenants')
      .set({
        deletion_attempts: 2,
        deletion_failed_at: day.instant,
        deletion_next_at: atOffset(HOUR),
      })
      .where('id', '=', tenant.tenantId)
      .execute();

    await sweepAt(atOffset(HOUR), refusingStorage()).tick();
    for (let n = 1; n <= 2; n++) await sweepAt(midnight(n), refusingStorage()).tick();
    expect((await tenantRow(tenant.tenantId)).deletion_stopped_at).toBeNull();

    await sweepAt(midnight(3), refusingStorage()).tick();
    const row = await tenantRow(tenant.tenantId);
    expect(row.deletion_attempts).toBe(6);
    expect(row.deletion_stopped_at).toEqual(midnight(3));
  });
});

describe('a failure recorded for a deleted tenant', () => {
  it('writes nothing (the deleted check in record-deletion-failure.ts)', async () => {
    const tenant = await newTenant(deletionDay);
    await sweepAt(day.instant).tick();
    const written = async () => ({
      row: await tenantRow(tenant.tenantId),
      runs: await runsOf(tenant.tenantId),
      events: await t.deps.db
        .selectFrom('operator_events')
        .select(['action', 'data'])
        .where('tenant_id', '=', tenant.tenantId)
        .orderBy('id')
        .execute(),
      emails: await t.deps.db
        .selectFrom('operator_outbox_emails')
        .select(['operator_id', 'template'])
        .orderBy('id')
        .execute(),
    });
    const before = await written();
    expect(before.row.deleted_at).not.toBeNull();

    await recordDeletionFailure({ ...t.deps, now: fixedNow(midnight(1)) }, tenant.tenantId);

    expect(await written()).toEqual(before);
  });
});

/** The database refuses to open a run record, so the run's first transaction rolls back whole. */
async function withRefusedRunStart(run: () => Promise<void>) {
  await sql`
    create function refuse_open_run() returns trigger language plpgsql as
    $$ begin
      if new.finished_at is null then
        raise exception 'run refused for the test';
      end if;
      return new;
    end $$
  `.execute(t.ownerDb);
  await sql`
    create trigger refuse_open_run before insert on tenant_deletion_runs
    for each row execute function refuse_open_run()
  `.execute(t.ownerDb);
  try {
    await run();
  } finally {
    await sql`drop trigger refuse_open_run on tenant_deletion_runs`.execute(t.ownerDb);
    await sql`drop function refuse_open_run()`.execute(t.ownerDb);
  }
}

describe('a run that never began', () => {
  it('is counted and recorded as failed, so it stops after 6 like any other (the count in record-deletion-failure.ts)', async () => {
    const tenant = await newTenant(deletionDay);

    await withRefusedRunStart(async () => {
      await sweepAt(day.instant).tick();
      for (let n = 1; n <= 6; n++) await sweepAt(midnight(n)).tick();
    });

    const row = await tenantRow(tenant.tenantId);
    expect(row.deletion_attempts).toBe(6);
    expect(row.deletion_stopped_at).toEqual(midnight(5));
    expect(await runsOf(tenant.tenantId)).toEqual(
      [day.instant, midnight(1), midnight(2), midnight(3), midnight(4), midnight(5)].map((at) => ({
        started_at: at,
        finished_at: at,
        result: 'failed',
      })),
    );
    expect(await alerts()).toHaveLength(2);
    expect(await urgentAlerts()).toHaveLength(2);
    expect(await failureEvents(tenant.tenantId)).toHaveLength(1);
    expect(await failureEvents(tenant.tenantId, 'tenant.deletion_stopped')).toHaveLength(1);
    expect(await objectsOf(tenant.tenantId)).toBe(1);
  });

  // A stand-in for the cancel: a real one commits after the list only if it began before Riyadh
  // midnight, and no test can move the database's clock there.
  it('records nothing when the end is cancelled between the due list and the lock (the due check in record-deletion-failure.ts), and a later end still alerts', async () => {
    const tenant = await newTenant(deletionDay);
    const cancel = await heldOpen(t.ownerDb, (tx) =>
      tx.updateTable('tenants').set({ ends_on: null }).where('id', '=', tenant.tenantId).execute(),
    );
    const pass = sweepAt(day.instant).tick();
    expect(await blockedOrSettled(t.deps.db, 1, pass)).toBe('blocked');
    cancel.release();
    await cancel.done;
    await pass;

    // The run was really tried and refused.
    expect(logged.map((l) => l.message)).toContain('sweep: deleting a tenant failed');
    const row = await tenantRow(tenant.tenantId);
    expect(row.deletion_attempts).toBe(0);
    expect(row.deletion_failed_at).toBeNull();
    expect(row.deletion_next_at).toBeNull();
    expect(await runsOf(tenant.tenantId)).toEqual([]);
    expect(await failureEvents(tenant.tenantId)).toEqual([]);
    expect(await alerts()).toEqual([]);

    await setEnd(tenant.tenantId, deletionDay);
    await sweepAt(day.instant, refusingStorage()).tick();
    expect(await alerts()).toHaveLength(2);
    expect(await failureEvents(tenant.tenantId)).toEqual([
      { operator_id: null, data: { attempts: 1 } },
    ]);
  });
});

/** The run records (migration 0045): one for each attempt, never two for one failure. */
describe('the record of each run', () => {
  const attemptsOf = async (tenantId: string) => (await tenantRow(tenantId)).deletion_attempts;

  it('is one failed record for each failed pass, ended when the failure is recorded, and as many as the attempts', async () => {
    const tenant = await newTenant(deletionDay);

    await sweepAt(day.instant, refusingStorage()).tick();
    await sweepAt(midnight(1), refusingStorage()).tick();
    await sweepAt(midnight(2), refusingStorage()).tick();

    expect(await runsOf(tenant.tenantId)).toEqual(
      [day.instant, midnight(1), midnight(2)].map((at) => ({
        started_at: at,
        finished_at: at,
        result: 'failed',
      })),
    );
    expect(await attemptsOf(tenant.tenantId)).toBe(3);
  });

  it('of a run that died is closed as failed by the next pass (the open-record close in sweep.ts), which alerts and waits for the next 00:00 Riyadh', async () => {
    const tenant = await newTenant(deletionDay);
    await crashedRun(tenant.tenantId, day.instant);
    expect(await resultsOf(tenant.tenantId)).toEqual([null]);

    // An older due tenant takes this pass's one deletion, so only the close can reach the record.
    const older = await newTenant(deletionDay + 1);
    const nextPass = atOffset(60_000);
    await sweepAt(nextPass).tick();

    expect((await tenantRow(older.tenantId)).deleted_at).not.toBeNull();
    const row = await tenantRow(tenant.tenantId);
    expect(row.deleted_at).toBeNull();
    expect(row.deletion_attempts).toBe(1);
    expect(row.deletion_failed_at).toEqual(nextPass);
    expect(row.deletion_next_at).toEqual(midnight(1));
    expect(await runsOf(tenant.tenantId)).toEqual([
      { started_at: day.instant, finished_at: nextPass, result: 'failed' },
    ]);
    expect(await failureEvents(tenant.tenantId)).toHaveLength(1);
    expect((await alerts()).map((a) => a.operator_id).sort()).toEqual(ACTIVE_OWNERS());

    await sweepAt(justBefore(midnight(1))).tick();
    expect(await attemptsOf(tenant.tenantId)).toBe(1);
    await sweepAt(midnight(1)).tick();
    expect((await tenantRow(tenant.tenantId)).deleted_at).not.toBeNull();
    expect(await resultsOf(tenant.tenantId)).toEqual(['failed', 'succeeded']);
  });

  // Two instances: the second sweep has the lock the first one lost, and closes its live run.
  it('counts a live run once when another instance closed it as failed and it then fails the same day (the retry time check in record-deletion-failure.ts)', async () => {
    const tenant = await newTenant(deletionDay);
    const store = { reached: () => {}, fail: () => {} };
    const sending = new Promise<void>((resolve) => {
      store.reached = resolve;
    });
    const heldStorage = {
      bucket: t.deps.storage.bucket,
      client: {
        send: () =>
          new Promise((_resolve, reject) => {
            store.fail = () => reject(new Error('the store is down'));
            store.reached();
          }),
      },
    } as unknown as Deps['storage'];
    const run = deleteTenantData(
      { ...t.deps, now: fixedNow(day.instant), storage: heldStorage },
      tenant.tenantId,
      { backupRetentionDays: 25 },
    );
    const failed = expect(run).rejects.toThrow('the store is down');
    await sending;

    await recordDeletionFailure({ ...t.deps, now: fixedNow(atOffset(60_000)) }, tenant.tenantId);
    store.fail();
    await failed;
    await recordDeletionFailure({ ...t.deps, now: fixedNow(atOffset(HOUR)) }, tenant.tenantId);

    expect(await attemptsOf(tenant.tenantId)).toBe(1);
    expect(await runsOf(tenant.tenantId)).toEqual([
      { started_at: day.instant, finished_at: atOffset(60_000), result: 'failed' },
    ]);
    const row = await tenantRow(tenant.tenantId);
    expect(row.deletion_failed_at).toEqual(atOffset(60_000));
    expect(row.deletion_next_at).toEqual(midnight(1));
    expect(await failureEvents(tenant.tenantId)).toHaveLength(1);
    expect((await alerts()).map((a) => a.operator_id).sort()).toEqual(ACTIVE_OWNERS());
  });

  const startDaysOf = async (tenantId: string) =>
    (await runsOf(tenantId)).map((run) => riyadhDate(run.started_at));

  it('retries from the day it started, not the day its failure was recorded: a run that fails after midnight is retried at once', async () => {
    const tenant = await newTenant(deletionDay);
    let clock = justBefore(midnight(1));
    const failingAfterMidnight = {
      bucket: t.deps.storage.bucket,
      client: {
        send: () => {
          clock = new Date(midnight(1).getTime() + 1000);
          return Promise.reject(new Error('the store is down'));
        },
      },
    } as unknown as Deps['storage'];

    await createSweep(
      { ...t.deps, now: () => clock, storage: failingAfterMidnight },
      { log },
    ).tick();
    expect((await tenantRow(tenant.tenantId)).deletion_next_at).toEqual(midnight(1));

    await sweepAt(new Date(midnight(1).getTime() + 2000), refusingStorage()).tick();
    await sweepAt(justBefore(midnight(2)), refusingStorage()).tick();

    expect(await attemptsOf(tenant.tenantId)).toBe(2);
    expect((await tenantRow(tenant.tenantId)).deletion_next_at).toEqual(midnight(2));
    expect(await startDaysOf(tenant.tenantId)).toEqual([day.date, addDays(day.date, 1)]);
  });

  it('of a run that died is retried in the pass that closes it when that pass is a day later, and once only that day', async () => {
    const tenant = await newTenant(deletionDay);
    await crashedRun(tenant.tenantId, day.instant);
    const nextDay = new Date(midnight(1).getTime() + 9 * HOUR);

    await sweepAt(nextDay, refusingStorage()).tick();
    await sweepAt(justBefore(midnight(2)), refusingStorage()).tick();

    expect(await runsOf(tenant.tenantId)).toEqual([
      { started_at: day.instant, finished_at: nextDay, result: 'failed' },
      { started_at: nextDay, finished_at: nextDay, result: 'failed' },
    ]);
    expect((await tenantRow(tenant.tenantId)).deletion_next_at).toEqual(midnight(2));
    expect(await startDaysOf(tenant.tenantId)).toEqual([day.date, addDays(day.date, 1)]);
  });

  it('matches the attempts through failures, a died run, the stop, and one more run after the stop is cleared', async () => {
    const tenant = await newTenant(deletionDay);
    const agrees = async (attempts: number) => {
      expect(await attemptsOf(tenant.tenantId)).toBe(attempts);
      expect(await runsOf(tenant.tenantId)).toHaveLength(attempts);
    };
    await sweepAt(day.instant, refusingStorage()).tick();
    for (let n = 1; n <= 4; n++) await sweepAt(midnight(n), refusingStorage()).tick();
    await agrees(5);

    // The last allowed run dies, so the close of its record is what stops the tenant.
    await crashedRun(tenant.tenantId, midnight(5));
    await sweepAt(midnight(5)).tick();
    expect((await tenantRow(tenant.tenantId)).deletion_stopped_at).toEqual(midnight(5));
    await sweepAt(midnight(6)).tick();
    await agrees(6);

    await t.ownerDb
      .updateTable('tenants')
      .set({ deletion_stopped_at: null, deletion_next_at: null })
      .where('id', '=', tenant.tenantId)
      .execute();
    await sweepAt(midnight(6)).tick();

    await agrees(7);
    expect(await resultsOf(tenant.tenantId)).toEqual([
      ...Array<string>(6).fill('failed'),
      'succeeded',
    ]);
  });

  it('that cannot be closed stops no other close and no other deletion (each close in its own try, with the fallback wait)', async () => {
    const stuck = await newTenant(deletionDay);
    const closable = await newTenant(deletionDay);
    await crashedRun(stuck.tenantId, day.instant);
    await crashedRun(closable.tenantId, atOffset(1000));
    const due = await newTenant(deletionDay);
    // The stuck one has failed never, so closing it writes the event the trigger refuses; the
    // other has, so its close writes none.
    await t.ownerDb
      .updateTable('tenants')
      .set({ deletion_failed_at: day.instant })
      .where('id', '=', closable.tenantId)
      .execute();

    await withRefusedFailureEvents(async () => {
      await sweepAt(atOffset(60_000)).tick();
    });

    expect(await resultsOf(stuck.tenantId)).toEqual([null]);
    expect(await resultsOf(closable.tenantId)).toEqual(['failed']);
    expect((await tenantRow(due.tenantId)).deleted_at).not.toBeNull();
    expect((await tenantRow(stuck.tenantId)).deletion_next_at).toEqual(midnight(1));
  });
});
