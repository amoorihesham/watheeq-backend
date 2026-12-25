import { randomUUID } from 'node:crypto';
import { DeleteObjectsCommand, ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../../src/deps.ts';
import { TENANT_DATA_TABLES } from '../../src/organization/commands/delete-tenant-data.ts';
import { addDays } from '../../src/organization/core/tenant-lifecycle.ts';
import { fixedNow } from '../../src/platform/time/now.ts';
import { createSweep } from '../../src/sweep/sweep.ts';
import { columnsHolding, rowCountsOf } from '../support/column-walk.ts';
import {
  browser as browserOn,
  DEMO_TEST_TIMEOUT,
  type DemoServer,
  operatorBrowser,
  startDemoServer,
} from '../support/demo-server.ts';
import { liveDay, useTestDeps } from '../support/deps.ts';
import { mailTo } from '../support/mailpit.ts';
import { addActiveOperator, authenticatorCode } from '../support/operators.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from '../support/tenant.ts';
import { TENANT_KEPT_TABLES } from '../support/tenant-kept-tables.ts';
import { dateOfDay, endDateOnDay, startOfDay } from '../support/tenant-lifecycle.ts';
import { readZip } from '../support/zip-reader.ts';

/**
 * The phase 12 exit demo (phase-12.md T22): the whole timeline of a tenant's end, against a
 * listening server at full password cost, over HTTP on the two hosts. Tenant A's deletion keeps
 * failing until it stops, tenant B is deleted on the first try, and tenant C's end is cancelled.
 * Made-up names and reserved domains only (`example.test`, `customer.example`). The day numbers are
 * written here on purpose: this is the owner's timeline made visible.
 *
 * Time, as in the phase 11 demo. The app clock is pinned to the database's `now()`, read once in
 * `beforeAll`, and an Owner ends each tenant on the database's Riyadh date through the API. A later
 * day is reached by moving, from the owner connection, the end date back together with every stored
 * date and instant that names it (`moveToDay`), so the rows hold what they would hold had the end
 * date been that day from the start. No guard is changed.
 *
 * Any time of day. Every expected date and instant derives from that one reading. The database's
 * own date (the end-date trigger, "due", the date of a deletion) must stay the date that was read,
 * so a run that would start within a minute before Riyadh midnight first waits for the midnight to
 * pass (`dayClearOfMidnight`). The retry times hold at any hour: a run made now is next tried at
 * the coming midnight, which the move to the following day turns into the one just past.
 *
 * The sweep's pass is called from here; the server runs without a sweep so nothing else holds the
 * pass lock. Only tenant A's deletes are refused, by a wrapper around the real store.
 * Operator authenticator codes: the clock is pinned, so each operator signs in once and keeps the
 * session.
 */
const t = useTestDeps();
let server: DemoServer | undefined;

const RUN = randomUUID().slice(0, 8);
const RETENTION_DAYS = 25;
/** A run takes a few seconds; one started this close to midnight waits for it to pass. */
const MIDNIGHT_MARGIN_MS = 60_000;
const contactOf = (tenant: string) => `legal-${tenant}-${RUN}@customer.example`;

let day: { date: string; instant: Date };
type World = Awaited<ReturnType<typeof newTenant>>;
let a: World;
let b: World;
let c: World;
type Operator = { email: string; secret: string };
let owner: Operator;
let secondOwner: Operator;
let billing: Operator;
const INVITED = `invited-${RUN}@watheeq.sa`;

async function dayClearOfMidnight() {
  return vi.waitFor(
    async () => {
      const read = await liveDay(t.deps.db, { atDatabaseNow: true });
      const left = startOfDay(read.date, 2).getTime() - read.instant.getTime();
      if (left < MIDNIGHT_MARGIN_MS) throw new Error('Waiting for Riyadh midnight to pass');
      return read;
    },
    { timeout: MIDNIGHT_MARGIN_MS + 5_000, interval: 1_000 },
  );
}

async function newTenant(key: 'a' | 'b' | 'c', name: string) {
  const early = { db: t.deps.db, now: () => day.instant };
  const tenant = await makeTenant(early, { name, domain: `${key}-${RUN}.example.test` });
  const requester = await addRequester(early, tenant, `Sara-${key}-${RUN}`);
  return { ...tenant, name, requester, contact: contactOf(key) };
}

beforeAll(async () => {
  day = await dayClearOfMidnight();
  a = await newTenant('a', 'Cedar Grove Trading');
  b = await newTenant('b', 'Olive Court Logistics');
  c = await newTenant('c', 'Fig Harbour Foods');
  const at = { at: day.instant };
  owner = await addActiveOperator(t.deps, { ...at, role: 'owner' });
  secondOwner = await addActiveOperator(t.deps, { ...at, role: 'owner' });
  billing = await addActiveOperator(t.deps, { ...at, role: 'billing' });
  server = await startDemoServer(t.url, day.instant.toISOString(), { sweep: false, seed: false });
}, MIDNIGHT_MARGIN_MS + 30_000);
afterAll(() => server?.stop());

function base() {
  if (!server) throw new Error('No server');
  return server.base;
}

/** The real store, except that it refuses to delete anything of tenant A, and counts each refusal. */
let refusals = 0;
function storeRefusingA(): Deps['storage'] {
  const client = {
    send: async (...args: Parameters<S3Client['send']>) => {
      const [command] = args;
      if (
        command instanceof DeleteObjectsCommand &&
        command.input.Delete?.Objects?.some((o) => o.Key?.includes(a.tenantId))
      ) {
        refusals += 1;
        throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
      }
      return t.deps.storage.client.send(...args);
    },
  } as S3Client;
  return { ...t.deps.storage, client };
}

/** One pass of the sweep, and the errors it logged. */
async function sweepOnce(): Promise<string[]> {
  const errors: string[] = [];
  const sweep = createSweep(
    { ...t.deps, now: fixedNow(day.instant), storage: storeRefusingA() },
    {
      log: {
        info: () => {},
        warn: () => {},
        error: (_fields, message) => void errors.push(message),
      },
    },
  );
  if (!(await sweep.tick()).ran) throw new Error('The sweep lock was taken');
  return errors;
}

const FAILED_RUN = ['sweep: deleting a tenant failed'];

async function signInStatus(email: string) {
  const person = browserOn(base());
  const res = await person.call(
    'login',
    '/auth/login',
    person.json('POST', { email, password: TEST_PASSWORD }),
  );
  return { person, status: res.status };
}

async function tenantSignIn(email: string) {
  const { person, status } = await signInStatus(email);
  expect(status).toBe(200);
  return person;
}

/** One session per operator: the pinned clock allows each authenticator code once. */
const operatorSessions = new Map<string, ReturnType<typeof operatorBrowser>>();
async function operatorSignIn(who: Operator) {
  const open = operatorSessions.get(who.email);
  if (open) return open;
  const ops = operatorBrowser(base());
  const res = await ops.call(
    'operatorLogin',
    '/auth/login',
    ops.json('POST', {
      email: who.email,
      password: TEST_PASSWORD,
      code: authenticatorCode(who.secret, day.instant),
    }),
  );
  expect(res.status).toBe(200);
  operatorSessions.set(who.email, ops);
  return ops;
}

/** A request with one attached file, filed by the tenant's requester. */
async function fileRequest(tenant: World, subject: string, filename: string) {
  const requester = await tenantSignIn(tenant.requester.email);
  const form = new FormData();
  form.append(
    'file',
    new Blob([`%PDF-1.7\n${subject}\n%%EOF\n`], { type: 'application/pdf' }),
    filename,
  );
  const uploaded = await requester.call('uploadAttachment', '/attachments', {
    method: 'POST',
    body: form,
  });
  expect(uploaded.status).toBe(201);
  const filed = await requester.call(
    'createRequest',
    '/requests',
    requester.json('POST', {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject,
      description: `Please review: ${subject}.`,
      attachmentIds: [uploaded.json().id],
      onBehalfOf: null,
      acceptNow: null,
    }),
  );
  expect(filed.status).toBe(201);
  return filed.json().reference as string;
}

/** The Owner records the customer contact and ends the tenant today, which is day 1. */
async function endToday(tenant: World) {
  const ops = await operatorSignIn(owner);
  const path = `/tenants/${tenant.tenantId}`;
  const contacts = await ops.call(
    'setTenantContacts',
    `${path}/contacts`,
    ops.json('PUT', {
      contacts: [{ name: 'Alpha Example', email: tenant.contact, locale: 'en' }],
    }),
  );
  expect(contacts.status).toBe(200);
  const ended = await ops.call(
    'setTenantEndDate',
    `${path}/end`,
    ops.json('POST', { endsOn: day.date }),
  );
  expect(ended.status).toBe(200);
  expect(ended.json()).toMatchObject({
    state: 'read_only',
    endsOn: day.date,
    readOnlyUntil: dateOfDay(day.date, 30),
    deletesOn: dateOfDay(day.date, 31),
  });
}

/**
 * Makes today day `toDay` of the tenant's end, as the table owner: the end date moves back, and
 * with it every row that names it and every instant of its deletion runs, by the same number of
 * days. This is the demo's only time travel (see the header).
 */
async function moveToDay(tenant: World, toDay: number) {
  const id = tenant.tenantId;
  const endsOn = endDateOnDay(day.date, toDay);
  await t.ownerDb.transaction().execute(async (tx) => {
    const { rows } = await sql<{ days: number }>`
      SELECT ends_on - ${endsOn}::date AS days FROM tenants WHERE id = ${id}`.execute(tx);
    const hours = Number(rows[0]?.days) * 24;
    const back = sql`make_interval(hours => ${hours}::int)`;
    await sql`UPDATE tenants SET ends_on = ${endsOn},
        deletion_failed_at = deletion_failed_at - ${back},
        deletion_next_at = deletion_next_at - ${back}
      WHERE id = ${id}`.execute(tx);
    await sql`UPDATE tenant_exports SET ends_on = ${endsOn} WHERE tenant_id = ${id}`.execute(tx);
    await sql`UPDATE contact_outbox_emails SET ends_on = ${endsOn} WHERE tenant_id = ${id}`.execute(
      tx,
    );
    await sql`UPDATE tenant_deletion_runs
        SET started_at = started_at - ${back}, finished_at = finished_at - ${back}
      WHERE tenant_id = ${id}`.execute(tx);
  });
  return endsOn;
}

async function keysUnder(prefix: string): Promise<string[]> {
  const { client, bucket } = t.deps.storage;
  const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
  return (page.Contents ?? []).flatMap((object) => (object.Key ? [object.Key] : []));
}

/** Every address of the demo: the contacts, the operators, and people of the three tenants. */
function everyAddress() {
  return [
    ...[a, b, c].flatMap((tenant) => [tenant.contact, tenant.gc.email, tenant.requester.email]),
    owner.email,
    secondOwner.email,
    billing.email,
    INVITED,
  ];
}

/** Every email the demo's addresses hold whose subject has `part`, with who received it. */
async function emailsWith(part: string) {
  const inboxes = await Promise.all(
    everyAddress().map(async (to) => (await mailTo(to)).map((mail) => ({ to, ...mail }))),
  );
  return inboxes.flat().filter((mail) => mail.subject.includes(part));
}

const recipientsOf = (emails: { to: string }[]) => emails.map((mail) => mail.to).sort();

async function tenantPage(tenant: World) {
  const ops = await operatorSignIn(owner);
  const shown = await ops.call('getTenant', `/tenants/${tenant.tenantId}`);
  expect(shown.status).toBe(200);
  return shown.json();
}

async function deletionRuns(tenant: World) {
  const ops = await operatorSignIn(owner);
  const listed = await ops.call(
    'listTenantDeletionRuns',
    `/tenants/${tenant.tenantId}/deletion-runs`,
  );
  expect(listed.status).toBe(200);
  return listed.json().items as { startedAt: string; finishedAt: string; result: string }[];
}

/** The deletion actions in the operator record about the tenant, oldest first. */
async function deletionEvents(tenant: World) {
  const ops = await operatorSignIn(owner);
  const listed = await ops.call(
    'listOperatorEvents',
    `/operator-events?tenantId=${tenant.tenantId}&limit=100`,
  );
  expect(listed.status).toBe(200);
  return (listed.json().items as { action: string }[])
    .map((event) => event.action)
    .filter((action) => action.startsWith('tenant.delet'))
    .reverse();
}

const daysBefore = (days: number) =>
  new Date(day.instant.getTime() - days * 86_400_000).toISOString();

describe('phase 12 exit demo, against a running server at full password cost', {
  timeout: DEMO_TEST_TIMEOUT,
}, () => {
  let reference = '';

  it('day 1: an Owner ends tenant A today, and its export is built and announced', async () => {
    const ops = await operatorSignIn(owner);
    const invited = await ops.call(
      'inviteOperator',
      '/operators',
      ops.json('POST', { email: INVITED, name: 'Nora', role: 'owner' }),
    );
    expect(invited.status).toBe(201);
    reference = await fileRequest(a, `Lease review ${RUN}`, `lease-${RUN}.pdf`);
    await endToday(a);

    expect(await sweepOnce()).toEqual([]);

    // The invited Owner's mail is read, so its silence later means something.
    expect(recipientsOf(await emailsWith('You are invited'))).toEqual([INVITED]);
    const notices = await emailsWith('Your data export is ready');
    expect(recipientsOf(notices)).toEqual([a.contact]);
    expect(notices[0]?.subject).toContain(a.name);
    expect(notices[0]?.text).toContain(dateOfDay(day.date, 30));
    expect(await keysUnder(`exports/${a.tenantId}/`)).toHaveLength(1);
  });

  it('day 24: the contact gets the reminder', async () => {
    const endsOn = await moveToDay(a, 24);
    expect(await sweepOnce()).toEqual([]);

    const reminders = await emailsWith('Your data is deleted on');
    expect(recipientsOf(reminders)).toEqual([a.contact]);
    expect(reminders[0]?.subject).toContain(dateOfDay(endsOn, 31));
    expect(reminders[0]?.text).toContain(a.name);
    expect(reminders[0]?.text).toContain(dateOfDay(endsOn, 31));
  });

  it('day 30: the GC still signs in and downloads the export', async () => {
    const endsOn = await moveToDay(a, 30);
    const gc = await tenantSignIn(a.gc.email);
    const link = await gc.call('getTenantExport', '/tenant-export');
    expect(link.status).toBe(200);
    expect(link.json().deletesOn).toBe(dateOfDay(endsOn, 31));
    const file = await fetch(link.json().url, { signal: AbortSignal.timeout(20_000) });
    expect(file.status).toBe(200);
    const zip = await readZip(Buffer.from(await file.arrayBuffer()));
    const request = zip.get(`requests/${reference}/request.json`)?.toString('utf8') ?? 'null';
    expect(JSON.parse(request)).toMatchObject({ subject: `Lease review ${RUN}` });
    expect([...zip.keys()].some((name) => name.endsWith(`/lease-${RUN}.pdf`))).toBe(true);
  });

  it('day 31: sign-in is 401, the first run fails, and every active Owner is alerted', async () => {
    await moveToDay(a, 31);
    expect((await signInStatus(a.gc.email)).status).toBe(401);

    expect(await sweepOnce()).toEqual(FAILED_RUN);

    expect(refusals).toBe(1);
    const alerts = await emailsWith('A tenant deletion failed');
    expect(recipientsOf(alerts)).toEqual([owner.email, secondOwner.email].sort());
    for (const alert of alerts) {
      expect(alert.text).toContain('retries once a day for 5 days');
      expect(alert.text).toContain('within 35 days of the end date');
      expect(alert.text).toContain(`/tenants/${a.tenantId}`);
      expect(alert.text).not.toContain(a.name);
    }
  });

  it('days 32 to 35: one retry a day and no email; on day 33 the tenant page says when the next is', async () => {
    const mailBefore = (await emailsWith('')).length;

    await moveToDay(a, 32);
    expect(await sweepOnce()).toEqual(FAILED_RUN);
    expect(await sweepOnce()).toEqual([]);
    expect(refusals).toBe(2);

    const endsOn = await moveToDay(a, 33);
    expect(await sweepOnce()).toEqual(FAILED_RUN);
    expect(await tenantPage(a)).toMatchObject({
      state: 'deleting',
      deletion: {
        result: 'failed',
        attempts: 3,
        lastRunAt: day.instant.toISOString(),
        nextRunAt: startOfDay(endsOn, 34).toISOString(),
        stopped: false,
      },
    });

    for (const toDay of [34, 35]) {
      await moveToDay(a, toDay);
      expect(await sweepOnce(), `day ${toDay}`).toEqual(FAILED_RUN);
    }
    expect(refusals).toBe(5);
    expect(await emailsWith('')).toHaveLength(mailBefore);
    expect(await deletionEvents(a)).toEqual(['tenant.deletion_failed']);
  });

  it('day 36: the fifth retry fails, the deletion stops, every active Owner gets the urgent email, and nothing runs on day 37', async () => {
    await moveToDay(a, 36);
    expect(await sweepOnce()).toEqual(FAILED_RUN);

    const urgent = await emailsWith('URGENT');
    expect(recipientsOf(urgent)).toEqual([owner.email, secondOwner.email].sort());
    for (const email of urgent) {
      expect(email.subject).toContain('عاجل');
      expect(email.text).toContain('the automatic retries have stopped');
      expect(email.text).toContain('35 days after the end date');
      expect(email.text).toContain(`/tenants/${a.tenantId}`);
      expect(email.text).not.toContain(a.name);
    }
    const stopped = {
      state: 'deleting',
      deletion: { result: 'failed', attempts: 6, nextRunAt: null, stopped: true },
    };
    expect(await tenantPage(a)).toMatchObject(stopped);
    // Newest first: today's run, then one for each of the five days before it.
    const sixDailyFailures = [0, 1, 2, 3, 4, 5].map((ago) => ({
      startedAt: daysBefore(ago),
      finishedAt: daysBefore(ago),
      result: 'failed',
    }));
    expect(await deletionRuns(a)).toMatchObject(sixDailyFailures);
    expect(await deletionRuns(a)).toHaveLength(6);
    expect(await deletionEvents(a)).toEqual(['tenant.deletion_failed', 'tenant.deletion_stopped']);

    const mailBefore = (await emailsWith('')).length;
    await moveToDay(a, 37);
    expect(await sweepOnce()).toEqual([]);
    expect(refusals).toBe(6);
    expect(await tenantPage(a)).toMatchObject(stopped);
    expect(await deletionRuns(a)).toHaveLength(6);
    expect(await emailsWith('')).toHaveLength(mailBefore);
  });

  it('tenant B, due on day 31, is deleted with no trace, gets its certificate, and keeps its run record', async () => {
    const subject = `Supplier terms ${RUN}`;
    const filename = `terms-${RUN}.pdf`;
    await fileRequest(b, subject, filename);
    await endToday(b);
    expect(await sweepOnce()).toEqual([]);

    const needles = [
      b.requester.name,
      b.requester.email,
      ...['Admin', 'IT', 'GC', 'Handler 1', 'Handler 2', 'Manager', 'Commercial'].map(
        (role) => `${b.name} ${role}`,
      ),
      b.gc.email,
      b.handlerOne.email,
      subject,
      filename,
    ];
    const leftovers = () =>
      columnsHolding(t.deps.db, needles, (column) => column === 'operator_events.data');
    // The walk, the store listing, and the row counts see the tenant before the run.
    expect(await leftovers()).toEqual(
      expect.arrayContaining([
        'users.email',
        'users.name',
        'requests.requested_subject',
        'attachments.filename',
      ]),
    );
    expect(await keysUnder(`attachments/${b.tenantId}/`)).toHaveLength(1);
    expect(await keysUnder(`exports/${b.tenantId}/`)).toHaveLength(1);
    const before = await rowCountsOf(t.deps.db, b.tenantId);
    for (const table of ['users', 'requests', 'attachments', 'audit_events', 'tenant_exports']) {
      expect(before[table], `${table} rows before the run`).toBeGreaterThan(0);
    }

    await moveToDay(b, 31);
    expect(await sweepOnce()).toEqual([]);

    const after = await rowCountsOf(t.deps.db, b.tenantId);
    const kept = new Set<string>(TENANT_KEPT_TABLES);
    expect(Object.entries(after).filter(([table, n]) => n > 0 && !kept.has(table))).toEqual([]);
    expect(TENANT_DATA_TABLES.filter((table) => after[table])).toEqual([]);
    expect(await leftovers()).toEqual([]);
    expect(await keysUnder(`attachments/${b.tenantId}/`)).toEqual([]);
    expect(await keysUnder(`exports/${b.tenantId}/`)).toEqual([]);

    const certificates = await emailsWith('Deletion certificate');
    expect(recipientsOf(certificates)).toEqual([b.contact]);
    expect(certificates[0]?.subject).toContain(b.name);
    expect(certificates[0]?.text).toContain(`deleted from Watheeq on ${day.date}`);
    expect(certificates[0]?.text).toContain(`removed by ${addDays(day.date, RETENTION_DAYS)}`);

    expect((await signInStatus(b.gc.email)).status).toBe(401);
    expect(await tenantPage(b)).toMatchObject({
      state: 'deleted',
      deletedOn: day.date,
      backupsExpireOn: addDays(day.date, RETENTION_DAYS),
      deletion: { result: 'succeeded', attempts: 1, nextRunAt: null, stopped: false },
    });
    expect(await deletionRuns(b)).toMatchObject([{ result: 'succeeded' }]);
    expect(await deletionRuns(b)).toHaveLength(1);
  });

  it("tenant C's end is cancelled after its export was built, and no file of it is left", async () => {
    await endToday(c);
    expect(await sweepOnce()).toEqual([]);
    expect(await keysUnder(`exports/${c.tenantId}/`)).toHaveLength(1);

    const ops = await operatorSignIn(owner);
    const cancelled = await ops.call('cancelTenantEnd', `/tenants/${c.tenantId}/end/cancel`, {
      method: 'POST',
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.json()).toMatchObject({ state: 'ready', endsOn: null });

    // No pass has run since the cancel: its own call removed the file.
    expect(await keysUnder(`exports/${c.tenantId}/`)).toEqual([]);
    const discards = await t.deps.db
      .selectFrom('tenant_export_discards')
      .select('storage_key')
      .where('tenant_id', '=', c.tenantId)
      .execute();
    expect(discards).toEqual([]);
  });
});
