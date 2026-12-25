import { randomUUID } from 'node:crypto';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { cancelTenantEnd } from '../src/organization/commands/cancel-tenant-end.ts';
import { setTenantEndDate } from '../src/organization/commands/set-tenant-end-date.ts';
import { addDays } from '../src/organization/core/tenant-lifecycle.ts';
import { findTenantDeletionFacts, replaceCustomerContacts } from '../src/organization/queries.ts';
import { fixedNow } from '../src/platform/time/now.ts';
import { createSweep } from '../src/sweep/sweep.ts';
import { useLiveDay, useTestDeps } from './support/deps.ts';
import { mailTo } from './support/mailpit.ts';
import { addActiveOperator } from './support/operators.ts';
import { makeTenant, TEST_PASSWORD } from './support/tenant.ts';
import { endsOnOf, setEndsOn } from './support/tenant-lifecycle.ts';

/**
 * Tenants ended under the old rule (read-only through day 28, deletion from day 29) move to the
 * new days with no data migration (phase 12 T9). Their stored facts are old data, so this file
 * writes their end dates as literal offsets from the database's date, not through the day helpers
 * (codebase.md section 8): a helper would move with the rule and pin nothing.
 */
const day = useLiveDay(() => t.deps.db);
const quietLog = { error: () => {} };
const t = useTestDeps({ now: () => day.instant });

const log = { info: () => {}, warn: () => {}, error: () => {} };
const HOUR = 3_600_000;

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

/** Tenants of earlier cases are not part of the next one: no end date, nothing due. */
beforeEach(async () => {
  await t.ownerDb
    .updateTable('tenants')
    .set({ ends_on: null })
    .where('deleted_at', 'is', null)
    .execute();
});

/** A tenant with one customer contact and one stored file, ended `daysBack` days before today. */
async function endedTenant(daysBack: number) {
  const tenant = await makeTenant(t.deps, { domain: `old-rule-${randomUUID()}.sa` });
  const contact = `old-rule-${randomUUID()}@customer.example`;
  await replaceCustomerContacts(
    t.deps.db,
    tenant.tenantId,
    [{ name: 'Alpha Example', email: contact, locale: 'en' }],
    day.instant,
  );
  const key = `attachments/${tenant.tenantId}/${randomUUID()}`;
  const { client, bucket } = t.deps.storage;
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: 'file bytes' }));
  const endsOn = addDays(day.date, -daysBack);
  await setEndsOn(t.ownerDb, tenant.tenantId, endsOn);
  return { ...tenant, contact, key, endsOn };
}

/** The end 29 days back of a tenant whose first runs failed under the old hourly retry. */
async function oldRetryTenant() {
  const tenant = await endedTenant(29);
  await t.ownerDb
    .updateTable('tenants')
    .set({
      deletion_attempts: 2,
      deletion_failed_at: day.instant,
      deletion_next_at: new Date(day.instant.getTime() + HOUR),
    })
    .where('id', '=', tenant.tenantId)
    .execute();
  return tenant;
}

async function ownerActor() {
  const { operatorId } = await addActiveOperator(t.deps, { at: day.instant, role: 'owner' });
  return { operatorId, role: 'owner' as const };
}

const sweepAt = (at: Date) => createSweep({ ...t.deps, now: fixedNow(at) }, { log }).tick();

const tenantRow = (tenantId: string) =>
  t.deps.db.selectFrom('tenants').selectAll().where('id', '=', tenantId).executeTakeFirstOrThrow();

const usersOf = async (tenantId: string) =>
  (await t.deps.db.selectFrom('users').select('id').where('tenant_id', '=', tenantId).execute())
    .length;

const hasObject = (key: string) =>
  t.deps.storage.client
    .send(new HeadObjectCommand({ Bucket: t.deps.storage.bucket, Key: key }))
    .then(
      () => true,
      (error: Error) => {
        if (error.name === 'NotFound') return false;
        throw error;
      },
    );

const eventsOf = async (table: 'audit_events' | 'operator_events', tenantId: string) =>
  t.deps.db
    .selectFrom(table)
    .select(['action', 'data'])
    .where('tenant_id', '=', tenantId)
    .orderBy('id')
    .execute();

const certificatesOf = (tenantId: string) =>
  t.deps.db
    .selectFrom('contact_outbox_emails')
    .select(['recipient_email', 'ends_on', 'status'])
    .where('tenant_id', '=', tenantId)
    .where('template', '=', 'tenant_deletion_certificate')
    .execute();

/** Every row a cancel or a set could write or remove: the tenant, both records, and the emails. */
async function written(tenantId: string) {
  const of = (table: 'outbox_emails' | 'contact_outbox_emails' | 'tenant_exports') =>
    t.deps.db
      .selectFrom(table)
      .selectAll()
      .where('tenant_id', '=', tenantId)
      // The whole row as text: a unique order for each of the three tables.
      .orderBy(sql`${sql.table(table)}::text`)
      .execute();
  return {
    tenant: await tenantRow(tenantId),
    audit: await eventsOf('audit_events', tenantId),
    operatorEvents: await eventsOf('operator_events', tenantId),
    emails: await of('outbox_emails'),
    contactEmails: await of('contact_outbox_emails'),
    exports: await of('tenant_exports'),
    operatorEmails: await t.deps.db
      .selectFrom('operator_outbox_emails')
      .selectAll()
      .orderBy('id')
      .execute(),
  };
}

async function expectUntouchedByDeletion(tenant: { tenantId: string; key: string }) {
  const row = await tenantRow(tenant.tenantId);
  expect([row.deleted_at, row.backups_expire_on]).toEqual([null, null]);
  expect(await usersOf(tenant.tenantId)).toBe(7);
  expect(await hasObject(tenant.key)).toBe(true);
  expect(await certificatesOf(tenant.tenantId)).toEqual([]);
}

/** The run deleted the tenant: tombstone dated today, its certificate sent with the same dates. */
async function expectDeletedToday(tenant: {
  tenantId: string;
  key: string;
  contact: string;
  endsOn: string;
}) {
  const backupsExpireOn = addDays(day.date, 25);
  const row = await tenantRow(tenant.tenantId);
  // The database's Riyadh date of the run.
  expect(row.deleted_at && new Date(row.deleted_at.getTime() + 3 * HOUR).toISOString()).toMatch(
    new RegExp(`^${day.date}T`),
  );
  expect(row.backups_expire_on).toBe(backupsExpireOn);
  expect(await usersOf(tenant.tenantId)).toBe(0);
  expect(await hasObject(tenant.key)).toBe(false);
  expect((await eventsOf('operator_events', tenant.tenantId)).at(-1)).toEqual({
    action: 'tenant.deleted',
    data: { deletedOn: day.date, backupsExpireOn },
  });
  expect(await certificatesOf(tenant.tenantId)).toEqual([
    { recipient_email: tenant.contact, ends_on: tenant.endsOn, status: 'sent' },
  ]);
  const certificate = (await mailTo(tenant.contact)).find((m) =>
    m.subject.startsWith('Deletion certificate'),
  );
  expect(certificate?.text).toContain(`deleted from Watheeq on ${day.date}.`);
  expect(certificate?.text).toContain(`removed by ${backupsExpireOn}.`);
}

describe('a tenant ended under the old rule', () => {
  it('that the old rule was deleting is read-only again, and its end can be cancelled', async () => {
    const tenant = await endedTenant(28);

    await sweepAt(day.instant);

    await expectUntouchedByDeletion(tenant);
    expect((await tenantRow(tenant.tenantId)).deletion_attempts).toBe(0);
    const app = buildApp(t.deps);
    apps.push(app);
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: t.deps.config.APP_BASE_URL },
      payload: { email: tenant.gc.email, password: TEST_PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    const session = login.cookies[0];
    const link = await app.inject({
      method: 'GET',
      url: '/api/tenant-export',
      headers: { cookie: `${session?.name}=${session?.value}` },
    });
    expect(link.statusCode).toBe(200);
    expect(link.json().deletesOn).toBe(addDays(day.date, 2));
    expect(new URL(link.json().url).pathname).toContain(
      `/exports/${tenant.tenantId}/${tenant.endsOn}/`,
    );

    await cancelTenantEnd(t.deps, await ownerActor(), tenant.tenantId, quietLog);

    expect(await endsOnOf(t.deps.db, tenant.tenantId)).toBeNull();
    await expectUntouchedByDeletion(tenant);
    for (const table of ['audit_events', 'operator_events'] as const) {
      expect((await eventsOf(table, tenant.tenantId)).at(-1)?.action).toBe('tenant.end_cancelled');
    }
  });

  it('whose run had begun is not retried before its deletion day, and its end stays', async () => {
    const tenant = await oldRetryTenant();
    const actor = await ownerActor();

    // Before and after the hour the old retry set: it is the day rule that holds the run back.
    await sweepAt(day.instant);
    await sweepAt(new Date(day.instant.getTime() + 2 * HOUR));

    await expectUntouchedByDeletion(tenant);
    const before = await written(tenant.tenantId);
    // There is something a cancel would remove: the built export and the queued notices.
    expect(before.exports).toHaveLength(1);
    expect(before.contactEmails.length).toBeGreaterThan(0);
    expect(before.tenant).toMatchObject({
      deletion_attempts: 2,
      deletion_failed_at: day.instant,
      deletion_next_at: new Date(day.instant.getTime() + HOUR),
    });

    const refused = { kind: 'conflict', code: 'invalid_transition' };
    await expect(cancelTenantEnd(t.deps, actor, tenant.tenantId, quietLog)).rejects.toMatchObject(
      refused,
    );
    await expect(
      setTenantEndDate(t.deps, actor, tenant.tenantId, { endsOn: addDays(day.date, 5) }),
    ).rejects.toMatchObject(refused);

    expect(await written(tenant.tenantId)).toEqual(before);
  });

  it('that ended 30 days back is due by the database and is deleted with its certificate', async () => {
    const tenant = await endedTenant(30);
    expect((await findTenantDeletionFacts(t.deps.db, tenant.tenantId))?.due).toBe(true);

    await sweepAt(day.instant);

    await expectDeletedToday(tenant);
    expect((await tenantRow(tenant.tenantId)).deletion_attempts).toBe(1);
  });

  it('whose run had begun is run again and deleted on its deletion day', async () => {
    const tenant = await oldRetryTenant();
    await sweepAt(day.instant);
    await expectUntouchedByDeletion(tenant);

    // A day later: the end date moves one day back, and the app clock is past the old retry time.
    const endsOn = addDays(day.date, -30);
    await setEndsOn(t.ownerDb, tenant.tenantId, endsOn);
    await sweepAt(new Date(day.instant.getTime() + 24 * HOUR));

    await expectDeletedToday({ ...tenant, endsOn });
    expect((await tenantRow(tenant.tenantId)).deletion_attempts).toBe(3);
  });
});
