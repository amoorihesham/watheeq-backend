import { randomUUID } from 'node:crypto';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordOperatorEvent } from '../../src/operators/commands/record-operator-event.ts';
import { TENANT_DATA_TABLES } from '../../src/organization/commands/delete-tenant-data.ts';
import { tenantCreated } from '../../src/organization/core/tenant-events.ts';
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
import { clearMailTo, mailTo } from '../support/mailpit.ts';
import { addActiveOperator, authenticatorCode } from '../support/operators.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from '../support/tenant.ts';
import { TENANT_KEPT_TABLES } from '../support/tenant-kept-tables.ts';
import {
  dateOfDay,
  deletionDay,
  endDateOnDay,
  lastReadOnlyDay,
  reminderFirstDay,
} from '../support/tenant-lifecycle.ts';
import { readZip } from '../support/zip-reader.ts';

/**
 * The phase 11 exit demo (phase-11.md T22): a tenant is suspended, resumed, ended, exported, and
 * deleted, against a listening server at full password cost, over HTTP on the two hosts. Made-up
 * names and reserved domains only (`example.test`, `customer.example`).
 *
 * Time. The database decides when a tenant is due (`tenant_deletion_due(ends_on, now())`, ADR
 * 0016), and the end-date trigger of migration 0041 refuses a date in the past or one already due,
 * except from the table owner. So day 1 is real: the Owner sets the end date to the database's
 * Riyadh date through the API, and the app clock is pinned to the database's `now()`, read once in
 * `beforeAll` with that date. The instant must be near the real time because the export link is
 * signed at the app clock and the object store checks the signing time against its real clock (a
 * link signed at a fixed 09:00Z was refused from 10:00Z on). The reminder's first day and the
 * deletion day cannot be reached by moving the app clock alone, so the demo moves the end date back
 * from the owner connection (`t.ownerDb`), as the command tests do, and with it the dates of the
 * rows that name that end date (the export and its notice), which is what they would hold had the
 * end date been that day from the start. No guard is changed.
 *
 * The sweep's pass, which builds the export, queues and sends the emails, and deletes, is called
 * from here; the server runs without a sweep so nothing else holds the pass lock.
 * Because `liveDay` is read once in `beforeAll`, a run that crosses 21:00Z (Riyadh midnight)
 * breaks steps 4 to 8: the end date it sets is then a past date. A run must also end within an
 * hour of `beforeAll`, when the export link expires. Both windows are short (seconds), and the old
 * 09:00Z instant had the same midnight window.
 * Operator authenticator codes: the clock is pinned, so each operator signs in once and keeps the session.
 */
const t = useTestDeps();
let server: DemoServer | undefined;

const NAME = 'Palm Grove Trading';
const DOMAIN = 'palmgrove.example.test';
const CONTACT = `legal.${randomUUID().slice(0, 8)}@customer.example`;
const RETENTION_DAYS = 25;
const COST_MARK = randomUUID().slice(0, 8);

let day: { date: string; instant: Date };
let world: Awaited<ReturnType<typeof newWorld>>;
let billing: { email: string; secret: string };
let owner: { email: string; secret: string };

beforeAll(async () => {
  day = await liveDay(t.deps.db, { atDatabaseNow: true });
  const early = { db: t.deps.db, now: () => day.instant };
  world = await newWorld(early);
  // makeTenant writes no `tenant.created`; this is the event `createTenant` writes, with the ID and domain.
  await t.deps.db.transaction().execute((tx) =>
    recordOperatorEvent(
      { db: tx, now: early.now },
      {
        operatorId: null,
        tenantId: world.tenant.tenantId,
        ...tenantCreated({ id: world.tenant.tenantId, name: NAME, domain: DOMAIN }),
      },
    ),
  );
  billing = await addActiveOperator(t.deps, { at: day.instant, role: 'billing' });
  owner = await addActiveOperator(t.deps, { at: day.instant, role: 'owner' });
  await clearMailTo(CONTACT);
  server = await startDemoServer(t.url, day.instant.toISOString(), { sweep: false, seed: false });
}, 30_000);
afterAll(() => server?.stop());

async function newWorld(deps: { db: typeof t.deps.db; now: () => Date }) {
  const tenant = await makeTenant(deps, { name: NAME, domain: DOMAIN });
  const requester = await addRequester(deps, tenant, `Sara-${COST_MARK}`);
  return { tenant, requester };
}

function base() {
  if (!server) throw new Error('No server');
  return server.base;
}

async function sweepOnce() {
  const sweep = createSweep(
    { ...t.deps, now: fixedNow(day.instant) },
    { log: { info: () => {}, warn: () => {}, error: () => {} } },
  );
  if (!(await sweep.tick()).ran) throw new Error('The sweep lock was taken');
}

async function tenantSignIn(email: string) {
  const person = browserOn(base());
  const res = await person.call(
    'login',
    '/auth/login',
    person.json('POST', { email, password: TEST_PASSWORD }),
  );
  expect(res.status).toBe(200);
  return person;
}

/** One session per operator: the pinned clock allows each authenticator code once. */
const operatorSessions = new Map<string, ReturnType<typeof operatorBrowser>>();
async function operatorSignIn(who: { email: string; secret: string }) {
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

type Person = Awaited<ReturnType<typeof tenantSignIn>>;

async function upload(person: Person, filename: string, text: string): Promise<string> {
  const form = new FormData();
  form.append(
    'file',
    new Blob([`%PDF-1.7\n${text}\n%%EOF\n`], { type: 'application/pdf' }),
    filename,
  );
  const res = await person.call('uploadAttachment', '/attachments', { method: 'POST', body: form });
  expect(res.status).toBe(201);
  return res.json().id;
}

function newRequest(subject: string, description: string, attachmentIds: string[]) {
  return {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject,
    description,
    attachmentIds,
    onBehalfOf: null,
    acceptNow: null,
  };
}

async function keysUnder(prefix: string): Promise<string[]> {
  const { client, bucket } = t.deps.storage;
  const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
  return (page.Contents ?? []).flatMap((object) => (object.Key ? [object.Key] : []));
}

/** The newest email to the contact whose subject holds `part`, the sweep sends inline, so it is read without waiting. */
async function contactMail(part: string) {
  const found = (await mailTo(CONTACT)).filter((m) => m.subject.includes(part));
  expect(found, `an email to the contact with "${part}" in its subject`).toHaveLength(1);
  return found[0] as { subject: string; text: string };
}

/**
 * Moves the end date to `endsOn` as the table owner, and the rows that name the end date with it.
 * This is the demo's only time travel (see the header).
 */
async function moveEndDateTo(endsOn: string) {
  await t.ownerDb.transaction().execute(async (tx) => {
    await sql`UPDATE tenants SET ends_on = ${endsOn} WHERE id = ${world.tenant.tenantId}`.execute(
      tx,
    );
    await sql`UPDATE tenant_exports SET ends_on = ${endsOn} WHERE tenant_id = ${world.tenant.tenantId}`.execute(
      tx,
    );
    await sql`UPDATE contact_outbox_emails SET ends_on = ${endsOn} WHERE tenant_id = ${world.tenant.tenantId} AND template = 'tenant_export_ready'`.execute(
      tx,
    );
  });
}

// What the demo's people write, so the no-trace walk has real text to look for.
const A = {
  subject: `Lease review ${COST_MARK}`,
  description: `Please review the Dammam warehouse lease ${COST_MARK}.`,
  file: `lease-${COST_MARK}.pdf`,
  question: `Which entity signs ${COST_MARK}?`,
  answer: `Palm Grove Holding signs ${COST_MARK}.`,
  note: `Internal: landlord is slow to reply ${COST_MARK}.`,
};
const B = {
  subject: `Supplier terms ${COST_MARK}`,
  description: `Net 60 or net 30 ${COST_MARK}?`,
  file: `terms-${COST_MARK}.pdf`,
};
const ids: { a: string; b: string; aRef: string; bRef: string } = {
  a: '',
  b: '',
  aRef: '',
  bRef: '',
};

describe('phase 11 exit demo, against a running server at full password cost', {
  timeout: DEMO_TEST_TIMEOUT,
}, () => {
  it('has a request in progress before anything happens: filed, accepted, questioned, answered, noted', async () => {
    const requester = await tenantSignIn(world.requester.email);
    const fileId = await upload(requester, A.file, 'Lease text '.repeat(50));
    const filed = await requester.call(
      'createRequest',
      '/requests',
      requester.json('POST', newRequest(A.subject, A.description, [fileId])),
    );
    expect(filed.status).toBe(201);
    ids.a = filed.json().id;
    ids.aRef = filed.json().reference;

    const gc = await tenantSignIn(world.tenant.gc.email);
    const accepted = await gc.call(
      'acceptRequest',
      `/requests/${ids.a}/accept`,
      gc.json('POST', { handlerId: world.tenant.handlerOne.id }),
    );
    expect(accepted.status).toBe(200);

    const handler = await tenantSignIn(world.tenant.handlerOne.email);
    const post = (person: Person, body: object) =>
      person.call('postMessage', `/requests/${ids.a}/messages`, person.json('POST', body));
    const asked = await post(handler, {
      kind: 'question',
      body: A.question,
      attachmentIds: [],
      answersMessageId: null,
    });
    expect(asked.status).toBe(201);
    const answered = await post(requester, {
      kind: 'answer',
      body: A.answer,
      attachmentIds: [],
      answersMessageId: asked.json().id,
    });
    expect(answered.status).toBe(201);
    const noted = await post(handler, {
      kind: 'internal_note',
      body: A.note,
      attachmentIds: [],
      answersMessageId: null,
    });
    expect(noted.status).toBe(201);
  });

  it('1-3: a Billing operator suspends the tenant; its requester reads but cannot file; after the resume it files', async () => {
    const ops = await operatorSignIn(billing);
    const requester = await tenantSignIn(world.requester.email);
    const tenantPath = `/tenants/${world.tenant.tenantId}`;

    const suspended = await ops.call('suspendTenant', `${tenantPath}/suspend`, { method: 'POST' });
    expect(suspended.status).toBe(200);
    expect(suspended.json()).toMatchObject({ name: NAME, state: 'suspended' });

    // The requester still opens the request it has (every read answers)...
    const opened = await requester.call('getRequest', `/requests/${ids.a}`);
    expect(opened.status).toBe(200);
    expect(opened.json().subject).toBe(A.subject);
    // ...but a new one is refused, and nothing is written.
    const before = await rowCountsOf(t.deps.db, world.tenant.tenantId);
    const refused = await requester.call(
      'createRequest',
      '/requests',
      requester.json('POST', newRequest(B.subject, B.description, [])),
    );
    expect(refused.status).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'tenant_suspended' });
    expect(await rowCountsOf(t.deps.db, world.tenant.tenantId)).toEqual(before);

    const resumed = await ops.call('resumeTenant', `${tenantPath}/resume`, { method: 'POST' });
    expect(resumed.status).toBe(200);
    expect(resumed.json().state).toBe('ready');

    const fileId = await upload(requester, B.file, 'Terms text '.repeat(50));
    const filed = await requester.call(
      'createRequest',
      '/requests',
      requester.json('POST', newRequest(B.subject, B.description, [fileId])),
    );
    expect(filed.status).toBe(201);
    ids.b = filed.json().id;
    ids.bRef = filed.json().reference;
  });

  it('4-5: an Owner records a customer contact and ends the tenant today; it is read-only and the contact is told', async () => {
    const ops = await operatorSignIn(owner);
    const tenantPath = `/tenants/${world.tenant.tenantId}`;
    const contacts = await ops.call(
      'setTenantContacts',
      `${tenantPath}/contacts`,
      ops.json('PUT', { contacts: [{ name: 'Alpha Example', email: CONTACT, locale: 'en' }] }),
    );
    expect(contacts.status).toBe(200);

    const ended = await ops.call(
      'setTenantEndDate',
      `${tenantPath}/end`,
      ops.json('POST', { endsOn: day.date }),
    );
    expect(ended.status).toBe(200);
    expect(ended.json()).toMatchObject({
      state: 'read_only',
      endsOn: day.date,
      readOnlyUntil: dateOfDay(day.date, lastReadOnlyDay),
      deletesOn: dateOfDay(day.date, deletionDay),
    });

    // Read-only: a change is refused with the ended code, a read answers.
    const requester = await tenantSignIn(world.requester.email);
    const refused = await requester.call(
      'createRequest',
      '/requests',
      requester.json('POST', newRequest('Late', 'Late', [])),
    );
    expect(refused.status).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'tenant_ended' });
    expect((await requester.call('getRequest', `/requests/${ids.a}`)).status).toBe(200);

    // The pass builds the export, queues the notice, and sends it.
    await sweepOnce();
    const notice = await contactMail('Your data export is ready');
    expect(notice.subject).toContain(NAME);
    expect(notice.text).toContain(dateOfDay(day.date, lastReadOnlyDay));
  });

  it('6: the GC downloads an export holding every request with its history, thread, notes, files, and the record of changes', async () => {
    const gc = await tenantSignIn(world.tenant.gc.email);
    const link = await gc.call('getTenantExport', '/tenant-export');
    expect(link.status).toBe(200);
    expect(link.json().deletesOn).toBe(dateOfDay(day.date, deletionDay));
    // The store checks the signature against its real clock, so the link must be signed near it.
    const signedAt = new URL(link.json().url).searchParams.get('X-Amz-Date') ?? '';
    const signedMs = Date.parse(
      signedAt.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'),
    );
    expect(Math.abs(Date.now() - signedMs)).toBeLessThan(5 * 60_000);
    const file = await fetch(link.json().url, { signal: AbortSignal.timeout(20_000) });
    expect(file.status).toBe(200);
    const zip = await readZip(Buffer.from(await file.arrayBuffer()));
    const names = [...zip.keys()];
    const json = (name: string) => JSON.parse(zip.get(name)?.toString('utf8') ?? 'null');

    expect(json('export.json')).toEqual({ formatVersion: 1 });
    expect(names.filter((n) => n.endsWith('/request.json')).sort()).toEqual(
      [`requests/${ids.aRef}/request.json`, `requests/${ids.bRef}/request.json`].sort(),
    );

    // Request A: its history, its thread with the question, the answer and the internal note, its file.
    const a = json(`requests/${ids.aRef}/request.json`);
    expect(a).toMatchObject({ subject: A.subject, description: A.description });
    expect(a.history.map((e: { action: string }) => e.action)).toEqual([
      'request.submitted',
      'request.accepted',
      'message.posted',
      'message.posted',
      'message.posted',
    ]);
    expect(a.messages.map((m: { kind: string; body: string }) => [m.kind, m.body])).toEqual([
      ['question', A.question],
      ['answer', A.answer],
      ['internal_note', A.note],
    ]);
    const aFile = names.find((n) => n.startsWith(`requests/${ids.aRef}/files/`));
    expect(aFile?.endsWith(`/${A.file}`)).toBe(true);
    expect(zip.get(aFile ?? '')?.toString('utf8')).toContain('Lease text');

    // Request B, filed after the resume, is there with its file.
    expect(json(`requests/${ids.bRef}/request.json`)).toMatchObject({ subject: B.subject });
    expect(
      names.some((n) => n.startsWith(`requests/${ids.bRef}/files/`) && n.endsWith(B.file)),
    ).toBe(true);

    // The record of changes holds the suspension, the resumption, and the end, shown as Watheeq's.
    const record = json('record-of-changes.json') as { action: string; actorKind: string }[];
    for (const action of ['tenant.suspended', 'tenant.resumed', 'tenant.end_set']) {
      expect(record.find((e) => e.action === action)?.actorKind, action).toBe('watheeq');
    }
    expect(json('people.json').length).toBeGreaterThanOrEqual(8);
  });

  it("7: on the reminder's first day the contact gets the reminder", async () => {
    const endsOn = endDateOnDay(day.date, reminderFirstDay);
    await moveEndDateTo(endsOn);
    await sweepOnce();
    const reminder = await contactMail('Your data is deleted on');
    expect(reminder.subject).toContain(dateOfDay(endsOn, deletionDay));
    expect(reminder.text).toContain(NAME);
    await contactMail('Your data export is ready');
  });

  it('8: on the deletion day the sweep deletes the tenant, leaves no trace, and the contact gets the certificate', async () => {
    const { tenantId } = world.tenant;
    const needles = [
      world.requester.name,
      ...['Admin', 'IT', 'GC', 'Handler 1', 'Handler 2', 'Manager', 'Commercial'].map(
        (role) => `${NAME} ${role}`,
      ),
      world.requester.email,
      world.tenant.gc.email,
      world.tenant.handlerOne.email,
      A.subject,
      A.description,
      A.question,
      A.answer,
      A.note,
      A.file,
      B.subject,
      B.description,
      B.file,
      DOMAIN,
    ];
    const leftovers = () =>
      columnsHolding(t.deps.db, [...needles, tenantId], (k) => k === 'operator_events.data');

    // The operator record walk sees real input: the tenant's ID and domain sit in its data.
    expect(
      await columnsHolding(t.deps.db, [tenantId, DOMAIN], (k) => k !== 'operator_events.data'),
    ).toEqual(['operator_events.data']);

    // The walk sees the tenant before the run, so an empty answer afterwards means something.
    const seen = await leftovers();
    expect(seen).toEqual(
      expect.arrayContaining([
        'users.email',
        'users.name',
        'requests.requested_subject',
        'messages.body',
        'attachments.filename',
      ]),
    );
    expect(seen.length).toBeGreaterThan(8);
    expect(await keysUnder(`attachments/${tenantId}/`)).toHaveLength(2);
    expect(await keysUnder(`exports/${tenantId}/`)).toHaveLength(1);
    const before = await rowCountsOf(t.deps.db, tenantId);
    expect(TENANT_DATA_TABLES.filter((table) => before[table])).not.toHaveLength(0);
    for (const table of [
      'users',
      'requests',
      'messages',
      'attachments',
      'audit_events',
      'sessions',
      'tenant_exports',
      'role_grants',
    ]) {
      expect(before[table], `${table} rows before the run`).toBeGreaterThan(0);
    }

    await moveEndDateTo(endDateOnDay(day.date, deletionDay));
    await sweepOnce();

    const after = await rowCountsOf(t.deps.db, tenantId);
    const kept = new Set<string>(TENANT_KEPT_TABLES);
    expect(Object.entries(after).filter(([table, n]) => n > 0 && !kept.has(table))).toEqual([]);
    expect(await leftovers()).toEqual([]);
    expect(await keysUnder(`attachments/${tenantId}/`)).toEqual([]);
    expect(await keysUnder(`exports/${tenantId}/`)).toEqual([]);
    // The operator record keeps the domain and nothing else of the tenant's people or requests.
    expect(
      await columnsHolding(
        t.deps.db,
        needles.filter((n) => n !== DOMAIN),
        (k) => k !== 'operator_events.data',
      ),
    ).toEqual([]);

    // The certificate carries the deletion date and the backup expiry date (the database's day).
    const certificate = await contactMail('Deletion certificate');
    await contactMail('Your data export is ready');
    expect(certificate.text).toContain(`deleted from Watheeq on ${day.date}`);
    expect(certificate.text).toContain(`removed by ${addDays(day.date, RETENTION_DAYS)}`);

    // Nobody of the tenant signs in, and the operator sees the tombstone.
    const gone = browserOn(base());
    const login = await gone.call(
      'login',
      '/auth/login',
      gone.json('POST', { email: world.tenant.gc.email, password: TEST_PASSWORD }),
    );
    expect(login.status).toBe(401);
    const ops = await operatorSignIn(owner);
    const shown = await ops.call('getTenant', `/tenants/${tenantId}`);
    expect(shown.status).toBe(200);
    expect(shown.json()).toMatchObject({
      state: 'deleted',
      name: NAME,
      deletedOn: day.date,
      backupsExpireOn: addDays(day.date, RETENTION_DAYS),
    });
  });
});
