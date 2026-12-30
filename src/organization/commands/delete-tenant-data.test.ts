import { randomUUID } from 'node:crypto';
import { ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { type KyselyPlugin, type RootOperationNode, sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { builtInDay, insertChangedYear, insertDay } from '../../../test/support/calendar-days.ts';
import { columnsHolding, rowCountsOf } from '../../../test/support/column-walk.ts';
import { DEMO_INSTANT, liveDay, useTestDeps } from '../../../test/support/deps.ts';
import {
  blockedOrSettled,
  heldOpen,
  waitForLockWaiters,
} from '../../../test/support/lock-waiters.ts';
import { addActiveOperator } from '../../../test/support/operators.ts';
import { addRequester, addUser, makeTenant, TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { TENANT_KEPT_TABLES } from '../../../test/support/tenant-kept-tables.ts';
import {
  addCustomerContact,
  deletionDay,
  endDateOnDay,
  lastReadOnlyDay,
  setEndsOn,
} from '../../../test/support/tenant-lifecycle.ts';
import { insertAttachment } from '../../attachments/queries.ts';
import { login } from '../../auth/commands/login.ts';
import { requestPasswordReset } from '../../auth/commands/request-password-reset.ts';
import { resendVerification } from '../../auth/commands/resend-verification.ts';
import { signup } from '../../auth/commands/signup.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import type { Deps } from '../../deps.ts';
import { buildSectionAtSetup } from '../../legal-team/commands/build-section-at-setup.ts';
import { decideErasureRequest } from '../../privacy/commands/decide-erasure-request.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import { createRequest } from '../../requests/commands/create-request.ts';
import { postMessage } from '../../requests/commands/post-message.ts';
import { deactivateUser } from '../../users/commands/deactivate-user.ts';
import { inviteUser } from '../../users/commands/invite-user.ts';
import { ERASURE_COLUMNS } from '../../users/core/erasure-columns.ts';
import { addDays, deriveTenantLifecycle } from '../core/tenant-lifecycle.ts';
import { findTenantDeletionFacts, findTenantRow, findTenantRowForUpdate } from '../queries.ts';
import { findTenantAccess } from '../tenant-access.ts';
import { cancelTenantEnd } from './cancel-tenant-end.ts';
import { createTenant } from './create-tenant.ts';
import { deleteTenantData, TENANT_DATA_TABLES } from './delete-tenant-data.ts';
import { recordDeletionFailure } from './record-deletion-failure.ts';

/**
 * The deletion run (FR-O6.5, FR-8.12c) against a real database and store. End dates are set
 * relative to the database's own Riyadh date, since `delete_tenant_audit_events` and the command's
 * due check read the database clock (ADR 0016); the app clock stays pinned.
 */
const quietLog = { error: () => {} };
const t = useTestDeps();
const RETENTION_DAYS = 25;
const options = { backupRetentionDays: RETENTION_DAYS };

async function databaseToday(): Promise<string> {
  const { rows } = await sql<{ today: string }>`
    SELECT to_char((now() AT TIME ZONE 'Asia/Riyadh')::date, 'YYYY-MM-DD') AS today`.execute(
    t.deps.db,
  );
  return rows[0]?.today ?? '';
}

/** An end date whose deletion day is the database's today. */
async function dueEndDate() {
  return endDateOnDay(await databaseToday(), deletionDay);
}

async function keysUnder(prefix: string): Promise<string[]> {
  const { client, bucket } = t.deps.storage;
  const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
  return (page.Contents ?? []).flatMap((object) => (object.Key ? [object.Key] : []));
}

async function putObject(key: string) {
  const { client, bucket } = t.deps.storage;
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: 'file bytes' }));
}

type Seeded = Awaited<ReturnType<typeof seed>>;

/**
 * A tenant made by the operator command `createTenant`, as production makes one, so its
 * `tenant.created` operator event (name and domain in its data) is real; then its people and a
 * section on top, as the demo roster has them. The tenant admin the command invites is the
 * tombstone's Tenant-Admin pointer (`watheeq_admin_id`).
 */
async function seedTenant(mark: string) {
  const domain = `${mark.toLowerCase()}.sa`;
  const { operatorId } = await addActiveOperator(t.deps, { at: t.deps.now(), role: 'owner' });
  const tenantId = await createTenant(
    t.deps,
    { operatorId, role: 'owner' },
    { name: `${mark} Co`, adminEmail: `admin@${domain}`, adminName: `Admin ${mark}`, domain },
  );
  const tenant = { tenantId, domain };
  const tenantAdmin = await addUser(t.deps, tenant, 'Taylor', 'tenant_admin');
  const itAdmin = await addUser(t.deps, tenant, 'Ivy', 'it_admin');
  const gc = await addUser(t.deps, tenant, 'Gale', 'gc');
  const handlerOne = await addUser(t.deps, tenant, 'Hana', 'handler');
  const manager = await addUser(t.deps, tenant, 'Mona', 'section_manager');
  const commercial = await addUser(t.deps, tenant, 'Cora', 'handler');
  await t.deps.db
    .transaction()
    .execute((tx) =>
      buildSectionAtSetup(
        tx,
        tenantId,
        { name: 'Commercial', managerId: manager.id, handlerIds: [commercial.id] },
        t.deps.now(),
      ),
    );
  return { tenantId, domain, tenantAdmin, itAdmin, gc, handlerOne };
}

/**
 * One tenant with a row in every table of TENANT_DATA_TABLES (the first test checks that), built
 * by the real commands where one exists, and files under both prefixes. `needles` are the texts of
 * its people, its requests, its files, and its domain that must be gone afterwards.
 */
async function seed(label: string) {
  const mark = `${label}${randomUUID().slice(0, 8)}`;
  const tn = await seedTenant(mark);
  const gc = testActor(tn.tenantId, tn.gc.id, ['gc']);
  const handler = testActor(tn.tenantId, tn.handlerOne.id, ['handler']);
  const itAdmin = testActor(tn.tenantId, tn.itAdmin.id, ['it_admin']);
  const tenantAdmin = testActor(tn.tenantId, tn.tenantAdmin.id, ['tenant_admin']);
  const at = t.deps.now();

  // A day of its own, so the calendar days do not depend on what a new tenant starts with.
  await insertDay(t.deps.db, tn.tenantId, { startDate: '2031-05-04' });
  // A yearly entry with one year changed.
  const eid = await builtInDay(t.deps, tn, 'eid_al_fitr');
  await insertChangedYear(t.deps.db, tn.tenantId, eid, {
    repeatYear: 1448,
    startDate: '2027-03-10',
    lengthDays: 4,
  });

  // A person who signs up, asks for a resend, and logs in; one failed sign-in is last.
  const zainabName = `Zainab ${mark}`;
  const zainabEmail = `zainab.${mark.toLowerCase()}@${tn.domain}`;
  await signup(t.deps, { email: zainabEmail, name: zainabName, locale: 'en' });
  await resendVerification(t.deps, { email: zainabEmail });
  await requestPasswordReset(t.deps, { email: tn.gc.email });
  await login(t.deps, { email: tn.gc.email, password: TEST_PASSWORD, ip: '10.0.0.1' });
  const ghost = `ghost.${mark.toLowerCase()}@${tn.domain}`;
  await sql`INSERT INTO login_failures (email, ip, failed_at) VALUES (${ghost}, '10.0.0.2', ${at})`.execute(
    t.deps.db,
  );

  // A person whose address is on no domain of the tenant, who mistyped a sign-in once.
  const outside = await addRequester(
    t.deps,
    { tenantId: tn.tenantId, domain: `outside-${mark.toLowerCase()}.example` },
    `Omar${mark}`,
  );
  await sql`INSERT INTO login_failures (email, ip, failed_at) VALUES (${outside.email}, '10.0.0.3', ${at})`.execute(
    t.deps.db,
  );

  // A requester with a request, a file on it, a question and its answer, and a note.
  const sara = await addRequester(t.deps, tn, `Sara${mark}`);
  const requester = testActor(tn.tenantId, sara.id, ['requester']);
  const upload = async (uploadedBy: string, filename: string) => {
    const storageKey = `attachments/${tn.tenantId}/${randomUUID()}`;
    await putObject(storageKey);
    return (
      await insertAttachment(t.deps.db, {
        tenantId: tn.tenantId,
        uploadedBy,
        filename,
        contentType: 'application/pdf',
        sizeBytes: 10,
        storageKey,
        uploadedAt: at,
      })
    ).id;
  };
  const subject = `Subject ${mark}`;
  const description = `Description ${mark} - هل تتوافق السياسة؟`;
  const fileOne = `contract-${mark}.pdf`;
  const fileTwo = `passport-${mark}.pdf`;
  const { id: requestId } = await createRequest(t.deps, requester, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject,
    description,
    attachmentIds: [await upload(sara.id, fileOne)],
    onBehalfOf: null,
    acceptNow: null,
  });
  await acceptRequest(t.deps, gc, requestId, { handlerId: tn.handlerOne.id });
  const body = `Question body ${mark}`;
  const question = await postMessage(t.deps, handler, requestId, {
    kind: 'question',
    body,
    attachmentIds: [],
    answersMessageId: null,
  });
  await postMessage(t.deps, requester, requestId, {
    kind: 'answer',
    body: `Answer body ${mark}`,
    attachmentIds: [await upload(sara.id, `answer-${mark}.pdf`)],
    answersMessageId: question,
  });
  await postMessage(t.deps, handler, requestId, {
    kind: 'internal_note',
    body: `Note body ${mark}`,
    attachmentIds: [],
    answersMessageId: null,
  });
  await upload(sara.id, fileTwo); // never attached

  await sql`INSERT INTO escalations (tenant_id, request_id, level, fired_at)
            VALUES (${tn.tenantId}, ${requestId}, 'notice_at_risk', ${at})`.execute(t.deps.db);
  await sql`INSERT INTO requester_lookups (tenant_id, user_id, called_at)
            VALUES (${tn.tenantId}, ${tn.gc.id}, ${at})`.execute(t.deps.db);

  // A person erased, and one invited.
  const huda = await addRequester(t.deps, tn, `Huda${mark}`);
  await deactivateUser(t.deps, itAdmin, huda.id);
  await decideErasureRequest(t.deps, gc, {
    userId: huda.id,
    decision: 'carry_out',
    reason: null,
  });
  const inviteeEmail = `invitee.${mark.toLowerCase()}@${tn.domain}`;
  await inviteUser(t.deps, tenantAdmin, {
    email: inviteeEmail,
    name: `Invitee ${mark}`,
    roles: [],
  });

  // A stored export, the Tenant-Admin pointer of the tombstone, a contact, a suspension.
  const endsOn = await dueEndDate();
  await setEndsOn(t.ownerDb, tn.tenantId, endsOn);
  const exportKey = `exports/${tn.tenantId}/${endsOn}/export.zip`;
  await putObject(exportKey);
  await sql`INSERT INTO tenant_exports (tenant_id, ends_on, status, storage_key, size_bytes, built_at, attempts, next_attempt_at, created_at)
            VALUES (${tn.tenantId}, ${endsOn}, 'ready', ${exportKey}, 10, ${at}, 1, ${at}, ${at})`.execute(
    t.deps.db,
  );
  // A discarded export not yet removed; its object is under the same folder as the others.
  await sql`INSERT INTO tenant_export_discards (tenant_id, storage_key, created_at)
            VALUES (${tn.tenantId}, ${`exports/${tn.tenantId}/${endsOn}/discarded/export.zip`}, ${at})`.execute(
    t.deps.db,
  );
  await addCustomerContact(t.deps.db, tn.tenantId, at);
  await sql`INSERT INTO tenant_suspensions (tenant_id, started_at, ended_at)
            VALUES (${tn.tenantId}, ${at}, ${at})`.execute(t.deps.db);
  await sql`INSERT INTO operator_events (action, tenant_id, target_type, target_id, at)
            VALUES ('tenant.suspended', ${tn.tenantId}, 'tenant', ${tn.tenantId}, ${at})`.execute(
    t.deps.db,
  );
  await sql`INSERT INTO contact_outbox_emails (tenant_id, recipient_email, locale, template, ends_on, status, attempts, next_attempt_at, created_at)
            VALUES (${tn.tenantId}, 'alpha@customer.example', 'en', 'tenant_export_ready', ${endsOn}, 'pending', 0, ${at}, ${at})`.execute(
    t.deps.db,
  );

  const needles = [
    zainabName,
    zainabEmail,
    ghost,
    outside.email,
    sara.name,
    sara.email,
    inviteeEmail,
    `Invitee ${mark}`,
    subject,
    description,
    body,
    `Answer body ${mark}`,
    `Note body ${mark}`,
    fileOne,
    fileTwo,
    `answer-${mark}.pdf`,
    tn.domain,
    tn.gc.email,
    tn.handlerOne.email,
  ];
  return { ...tn, mark, endsOn, requestId, needles };
}

/**
 * The text columns outside the company record that hold any of the tenant's texts or its ID.
 * `operator_events.data` is left out on purpose: the operator record is append-only and is
 * Watheeq's own record of which customer it served and when, so the tenant's name and domain in
 * `tenant.created` stay (phase 11 plan, "What survives deletion").
 */
async function leftovers(seeded: Seeded) {
  return columnsHolding(
    t.deps.db,
    [...seeded.needles, seeded.tenantId],
    (key) => ERASURE_COLUMNS[key] === 'company_record' || key === 'operator_events.data',
  );
}

/**
 * The one column `leftovers` skips, walked alone: the operator record may keep the tenant's name
 * and domain, but nothing else of the tenant, so no person's text or file name may be in it.
 */
async function operatorRecordLeftovers(seeded: Seeded) {
  const kept = [seeded.domain];
  return columnsHolding(
    t.deps.db,
    seeded.needles.filter((needle) => !kept.includes(needle)),
    (key) => key !== 'operator_events.data',
  );
}

async function attemptsOf(tenantId: string) {
  return (await findTenantDeletionFacts(t.deps.db, tenantId))?.deletion_attempts;
}

function runsOf(tenantId: string) {
  return t.deps.db
    .selectFrom('tenant_deletion_runs')
    .select(['finished_at', 'result'])
    .where('tenant_id', '=', tenantId)
    .orderBy('started_at')
    .orderBy('id')
    .execute();
}

const resultsOf = async (tenantId: string) => (await runsOf(tenantId)).map((run) => run.result);

/** The store's first call waits until released, so a run can be held between its two transactions. */
function heldStorage() {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = () => {};
  const inStore = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const real = t.deps.storage.client;
  const storage = {
    bucket: t.deps.storage.bucket,
    client: {
      send: async (...args: unknown[]) => {
        reached();
        await released;
        return (real.send as (...a: unknown[]) => Promise<unknown>).apply(real, args);
      },
    },
  } as unknown as Deps['storage'];
  return { storage, inStore, release: () => release() };
}

/** Pauses a run in its last transaction, after it wrote its operator event and before it commits. */
function pausedBeforeCommit() {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = () => {};
  const atPause = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const eventInserts = new Set<unknown>();
  const plugin: KyselyPlugin = {
    transformQuery({ node, queryId }): RootOperationNode {
      if (
        node.kind === 'InsertQueryNode' &&
        node.into?.table.identifier.name === 'operator_events'
      ) {
        eventInserts.add(queryId);
      }
      return node;
    },
    async transformResult({ queryId, result }) {
      if (eventInserts.has(queryId)) {
        reached();
        await released;
      }
      return result;
    },
  };
  return { db: t.deps.db.withPlugin(plugin), atPause, release: () => release() };
}

const deletedEventsOf = (tenantId: string) =>
  t.deps.db
    .selectFrom('operator_events')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('action', '=', 'tenant.deleted')
    .execute();

/**
 * Records the failed run, as the sweep does before it retries, and then removes the Owners'
 * alert: its link holds the tenant's ID by design (FR-O0.2), and the leftover walk would see it.
 */
async function recordFailureAsTheSweepDoes(tenantId: string) {
  await recordDeletionFailure(t.deps, tenantId);
  await t.deps.db
    .deleteFrom('operator_outbox_emails')
    .where('link_path', '=', `/tenants/${tenantId}`)
    .execute();
}

async function tenantRow(tenantId: string) {
  const row = await findTenantRow(t.deps.db, tenantId);
  if (!row) throw new Error('no tenant');
  return row;
}

const neverCalled = () => Promise.reject(new Error('the store was called'));

describe('deleteTenantData', () => {
  it('has a row in every table of the list to delete, so the proof below is not empty', async () => {
    const seeded = await seed('Seen');
    const counts = await rowCountsOf(t.deps.db, seeded.tenantId);
    const empty = TENANT_DATA_TABLES.filter((table) => !counts[table]);
    expect(empty).toEqual([]);
    expect(await keysUnder(`attachments/${seeded.tenantId}/`)).toHaveLength(3);
    expect(await keysUnder(`exports/${seeded.tenantId}/`)).toHaveLength(1);
    // The walk sees the tenant before the run: it finds the needles in many columns.
    expect((await leftovers(seeded)).length).toBeGreaterThan(8);
  });

  it('leaves no row, text, or stored object of the tenant, and nothing of a second tenant', async () => {
    const gone = await seed('Gone');
    const other = await seed('Other');
    const otherCounts = await rowCountsOf(t.deps.db, other.tenantId);
    const otherLeft = await leftovers(other);
    const otherKeys = await keysUnder(`attachments/${other.tenantId}/`);
    const contactsBefore = (await rowCountsOf(t.deps.db, gone.tenantId)).customer_contacts;

    const result = await deleteTenantData(t.deps, gone.tenantId, options);

    // The dates are the database's Riyadh day and 25 days on, not the pinned app clock's.
    const today = (await liveDay(t.deps.db)).date;
    expect(result).toEqual({
      deleted: true,
      deletedOn: today,
      backupsExpireOn: addDays(today, 25),
    });
    // No table outside the kept list holds the tenant's ID.
    const counts = await rowCountsOf(t.deps.db, gone.tenantId);
    const kept = new Set<string>(TENANT_KEPT_TABLES);
    expect(Object.entries(counts).filter(([table, n]) => !kept.has(table) && n > 0)).toEqual([]);
    expect(Object.keys(counts).length).toBeGreaterThan(20);
    // No text column holds its people, requests, files, or domain, nor its ID.
    expect(await leftovers(gone)).toEqual([]);
    // The operator record keeps the name and domain, and nothing else of the tenant.
    expect(await operatorRecordLeftovers(gone)).toEqual([]);
    // No object under either prefix.
    expect(await keysUnder(`attachments/${gone.tenantId}/`)).toEqual([]);
    expect(await keysUnder(`exports/${gone.tenantId}/`)).toEqual([]);
    // The second tenant is untouched.
    expect(await rowCountsOf(t.deps.db, other.tenantId)).toEqual(otherCounts);
    expect(await leftovers(other)).toEqual(otherLeft);
    expect(await keysUnder(`attachments/${other.tenantId}/`)).toEqual(otherKeys);
    expect(await keysUnder(`exports/${other.tenantId}/`)).toHaveLength(1);
    // The kept list survives, and the tombstone reads deleted.
    expect(counts.customer_contacts).toBe(contactsBefore);
    // The seeded row, and the run's own certificate for each contact (queued in its transaction).
    expect(counts.contact_outbox_emails).toBe(1 + (contactsBefore ?? 0));
    expect(counts.tenant_suspensions).toBe(1);
    expect(counts.operator_events).toBe(3); // created, suspended, deleted
    const row = await tenantRow(gone.tenantId);
    expect(row.name).toBe(`${gone.mark} Co`);
    expect(row.ends_on).toBe(gone.endsOn);
    expect(row.backups_expire_on).toBe(addDays(today, 25));
    expect(
      deriveTenantLifecycle(
        { ready: true, suspended: false, endsOn: row.ends_on, deletedAt: row.deleted_at },
        t.deps.now(),
      ).state,
    ).toBe('deleted');
    const event = await t.deps.db
      .selectFrom('operator_events')
      .select(['operator_id', 'data', 'at'])
      .where('tenant_id', '=', gone.tenantId)
      .where('action', '=', 'tenant.deleted')
      .execute();
    expect(event).toEqual([
      {
        operator_id: null,
        data: { deletedOn: today, backupsExpireOn: addDays(today, 25) },
        at: row.deleted_at,
      },
    ]);
  });

  it("keeps another tenant's sign-in failures when a domain holds an underscore (an exact domain match, not LIKE)", async () => {
    // `_` is a one-character wildcard in LIKE: `ac_me.sa` would also match `acxme.sa`.
    const id = randomUUID().slice(0, 8);
    const doomed = await makeTenant(t.deps, { name: `Under ${id}`, domain: `ac_${id}.sa` });
    const neighbour = await makeTenant(t.deps, { name: `Near ${id}`, domain: `acx${id}.sa` });
    await setEndsOn(t.ownerDb, doomed.tenantId, await dueEndDate());
    const at = t.deps.now();
    for (const email of [`typo@ac_${id}.sa`, `typo@acx${id}.sa`]) {
      await sql`INSERT INTO login_failures (email, ip, failed_at) VALUES (${email}, '10.0.0.9', ${at})`.execute(
        t.deps.db,
      );
    }

    await deleteTenantData(t.deps, doomed.tenantId, options);

    const left = await sql<{ email: string }>`
      SELECT email FROM login_failures WHERE email LIKE ${`%${id}.sa`}`.execute(t.deps.db);
    expect(left.rows.map((row) => row.email)).toEqual([`typo@acx${id}.sa`]);
    expect((await tenantRow(neighbour.tenantId)).deleted_at).toBeNull();
  });

  it('frees every domain of the tenant', async () => {
    const seeded = await seed('Free');
    await deleteTenantData(t.deps, seeded.tenantId, options);
    const domains = await t.deps.db
      .selectFrom('email_domains')
      .select('domain')
      .where('domain', '=', seeded.domain)
      .execute();
    expect(domains).toEqual([]);
  });

  it('answers a second run with the same dates and changes nothing', async () => {
    const seeded = await seed('Twice');
    const first = await deleteTenantData(t.deps, seeded.tenantId, options);
    const snapshot = {
      counts: await rowCountsOf(t.deps.db, seeded.tenantId),
      row: await tenantRow(seeded.tenantId),
    };
    // A later clock must not move the stored dates.
    const later = {
      ...t.deps,
      now: () => new Date(DEMO_INSTANT.getTime() + 3 * 86_400_000),
      // A run that finds the tenant deleted makes no store call at all.
      storage: {
        bucket: t.deps.storage.bucket,
        client: { send: neverCalled },
      } as unknown as Deps['storage'],
    };

    const second = await deleteTenantData(later, seeded.tenantId, { backupRetentionDays: 7 });

    expect(second).toEqual({ ...first, deleted: false });
    expect(await rowCountsOf(t.deps.db, seeded.tenantId)).toEqual(snapshot.counts);
    expect(await tenantRow(seeded.tenantId)).toEqual(snapshot.row);
  });

  it('refuses a second run while one is in progress (index tenant_deletion_runs_one_open, migration 0045), and counts no attempt for it', async () => {
    const seeded = await seed('Race');
    const held = heldStorage();
    const first = deleteTenantData({ ...t.deps, storage: held.storage }, seeded.tenantId, options);
    await held.inStore;

    await expect(deleteTenantData(t.deps, seeded.tenantId, options)).rejects.toMatchObject({
      constraint: 'tenant_deletion_runs_one_open',
    });
    // The attempt and its record are one transaction: the refused record took the attempt back.
    expect(await attemptsOf(seeded.tenantId)).toBe(1);
    expect(await resultsOf(seeded.tenantId)).toEqual([null]);

    held.release();
    expect((await first).deleted).toBe(true);
    expect(await resultsOf(seeded.tenantId)).toEqual(['succeeded']);
  });

  // A run taken for dead while it still works, which only a lost sweep lock could cause.
  it('records one deletion when a run finishes after another already did (the re-read in step 3 of delete-tenant-data.ts)', async () => {
    const seeded = await seed('Late');
    const held = heldStorage();
    const late = deleteTenantData({ ...t.deps, storage: held.storage }, seeded.tenantId, options);
    await held.inStore;
    await recordDeletionFailure(t.deps, seeded.tenantId);
    expect((await deleteTenantData(t.deps, seeded.tenantId, options)).deleted).toBe(true);

    held.release();

    expect((await late).deleted).toBe(false);
    expect(await deletedEventsOf(seeded.tenantId)).toHaveLength(1);
    expect(await resultsOf(seeded.tenantId)).toEqual(['failed', 'succeeded']);
  });

  it('makes a run wait while another is deleting, then records nothing more (guard: the tenant row lock in step 3 of delete-tenant-data.ts)', async () => {
    const seeded = await seed('Both');
    const contacts = (await rowCountsOf(t.deps.db, seeded.tenantId)).customer_contacts ?? 0;
    const queued = (await rowCountsOf(t.deps.db, seeded.tenantId)).contact_outbox_emails ?? 0;
    // Both runs get past the store: the first one's record is closed, as for a run taken for dead.
    const firstStore = heldStorage();
    const secondStore = heldStorage();
    const pause = pausedBeforeCommit();
    const first = deleteTenantData(
      { ...t.deps, db: pause.db, storage: firstStore.storage },
      seeded.tenantId,
      options,
    );
    await firstStore.inStore;
    await recordDeletionFailure(t.deps, seeded.tenantId);
    const second = deleteTenantData(
      { ...t.deps, storage: secondStore.storage },
      seeded.tenantId,
      options,
    );
    await secondStore.inStore;

    firstStore.release();
    await pause.atPause;
    secondStore.release();
    expect(await blockedOrSettled(t.deps.db, 1, second)).toBe('blocked');
    pause.release();

    expect((await first).deleted).toBe(true);
    expect((await second).deleted).toBe(false);
    expect(await deletedEventsOf(seeded.tenantId)).toHaveLength(1);
    expect(contacts).toBeGreaterThan(0);
    expect((await rowCountsOf(t.deps.db, seeded.tenantId)).contact_outbox_emails).toBe(
      queued + contacts,
    );
  });

  it("leaves one succeeded record, started and ended on the app's clock, after every tenant row is gone", async () => {
    const seeded = await seed('Recorded');

    await deleteTenantData(t.deps, seeded.tenantId, options);

    const row = await tenantRow(seeded.tenantId);
    // The tombstone is dated by the database's clock, the record by the app's (pinned) clock.
    expect(row.deleted_at).not.toBeNull();
    expect(row.deleted_at).not.toEqual(DEMO_INSTANT);
    const records = await t.deps.db
      .selectFrom('tenant_deletion_runs')
      .select(['started_at', 'finished_at', 'result'])
      .where('tenant_id', '=', seeded.tenantId)
      .execute();
    expect(records).toEqual([
      { started_at: DEMO_INSTANT, finished_at: DEMO_INSTANT, result: 'succeeded' },
    ]);
    const counts = await rowCountsOf(t.deps.db, seeded.tenantId);
    expect(TENANT_DATA_TABLES.filter((table) => counts[table])).toEqual([]);
  });

  it('leaves a deleted tenant neither stopped nor waiting for a retry', async () => {
    const seeded = await seed('Unstopped');
    // What a live run finds when another instance took it for dead and stopped the deletion.
    await t.deps.db
      .updateTable('tenants')
      .set({ deletion_stopped_at: DEMO_INSTANT, deletion_next_at: DEMO_INSTANT })
      .where('id', '=', seeded.tenantId)
      .execute();

    await deleteTenantData(t.deps, seeded.tenantId, options);

    const row = await t.deps.db
      .selectFrom('tenants')
      .select(['deletion_stopped_at', 'deletion_next_at'])
      .where('id', '=', seeded.tenantId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ deletion_stopped_at: null, deletion_next_at: null });
  });

  it('refuses a tenant whose deletion day has not come, and touches nothing (the due check in the command)', async () => {
    const seeded = await seed('Early');
    await setEndsOn(
      t.ownerDb,
      seeded.tenantId,
      endDateOnDay(await databaseToday(), lastReadOnlyDay),
    );
    const before = await rowCountsOf(t.deps.db, seeded.tenantId);

    await expect(deleteTenantData(t.deps, seeded.tenantId, options)).rejects.toMatchObject({
      kind: 'conflict',
      code: 'invalid_transition',
    });

    expect(await rowCountsOf(t.deps.db, seeded.tenantId)).toEqual(before);
    expect(await keysUnder(`attachments/${seeded.tenantId}/`)).toHaveLength(3);
    expect(await keysUnder(`exports/${seeded.tenantId}/`)).toHaveLength(1);
    expect((await tenantRow(seeded.tenantId)).deleted_at).toBeNull();
  });

  describe('against an Owner cancelling the end at the same time', () => {
    // The app clock is pinned weeks behind the database's, as a cancel that read it just before
    // midnight would be: by the app's clock the tenant is not at its deletion day, by the
    // database's it is.
    async function setUpRace(label: string) {
      const seeded = await seed(label);
      const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
      const actor = { operatorId: operator.operatorId, role: 'owner' as const };
      expect(await findTenantAccess(t.deps.db, seeded.tenantId, t.deps.now())).not.toBe('closed');
      return { seeded, actor };
    }

    /** Starts the two commands in `order` behind a held tenant row lock, then lets them go. */
    async function race(order: 'run first' | 'cancel first', seeded: Seeded, actor: OperatorActor) {
      const holder = await heldOpen(t.deps.db, (tx) => findTenantRowForUpdate(tx, seeded.tenantId));
      const run = (): Promise<unknown> => deleteTenantData(t.deps, seeded.tenantId, options);
      const cancel = (): Promise<unknown> =>
        cancelTenantEnd(t.deps, actor, seeded.tenantId, quietLog);
      const settle = <T>(started: Promise<T>) =>
        started.then(
          (value) => ({ value, error: null }),
          (error: unknown) => ({ value: null, error }),
        );
      const first = settle(order === 'run first' ? run() : cancel());
      await waitForLockWaiters(t.deps.db, 1);
      const second = settle(order === 'run first' ? cancel() : run());
      await waitForLockWaiters(t.deps.db, 2);
      holder.release();
      await holder.done;
      const [one, two] = await Promise.all([first, second]);
      return order === 'run first' ? { run: one, cancel: two } : { run: two, cancel: one };
    }

    it.each(['run first', 'cancel first'] as const)(
      'refuses the cancel and finishes the deletion, the %s (guards: requireDeletionNotStarted, the due check and mark under the lock)',
      async (order) => {
        const { seeded, actor } = await setUpRace(`Race${order[0]}`);

        const result = await race(order, seeded, actor);

        expect(result.cancel.error).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
        expect(result.run.error).toBeNull();
        expect(result.run.value).toMatchObject({ deleted: true });
        expect((await tenantRow(seeded.tenantId)).deleted_at).not.toBeNull();
        expect(await keysUnder(`attachments/${seeded.tenantId}/`)).toEqual([]);
        expect(await leftovers(seeded)).toEqual([]);
      },
    );

    // A stand-in, because no test can move the database's clock across midnight while a real
    // cancel is mid-flight: this transaction is what such a cancel looks like (it holds the tenant
    // row and has cleared the end date, uncommitted). The run must wait for it, then refuse.
    it('waits for a cancel in flight and then refuses before the store (guard: the tenant row lock in the first step)', async () => {
      const { seeded } = await setUpRace('InFlight');
      // As the owner: the end-date trigger refuses a member clearing a due date, which is what
      // makes this race unreachable for a real cancel; the lock wait is what is under test.
      const holder = await heldOpen(t.ownerDb, async (tx) => {
        await findTenantRowForUpdate(tx, seeded.tenantId);
        await setEndsOn(tx, seeded.tenantId, null);
      });
      const untouched = {
        ...t.deps,
        storage: {
          bucket: t.deps.storage.bucket,
          client: { send: neverCalled },
        } as unknown as Deps['storage'],
      };

      const running = deleteTenantData(untouched, seeded.tenantId, options).then(
        () => null,
        (error: unknown) => error,
      );
      await waitForLockWaiters(t.deps.db, 1);
      holder.release();
      await holder.done;

      expect(await running).toMatchObject({ code: 'invalid_transition' });
      expect(await attemptsOf(seeded.tenantId)).toBe(0);
      expect(await keysUnder(`attachments/${seeded.tenantId}/`)).toHaveLength(3);
    });

    it('lets a cancel that came first win on a tenant not yet due, and the run then refuses before the store', async () => {
      const { seeded, actor } = await setUpRace('CancelWins');
      await setEndsOn(
        t.ownerDb,
        seeded.tenantId,
        endDateOnDay(await databaseToday(), lastReadOnlyDay),
      );
      const before = await rowCountsOf(t.deps.db, seeded.tenantId);

      await cancelTenantEnd(t.deps, actor, seeded.tenantId, quietLog);
      const untouched = {
        ...t.deps,
        storage: {
          bucket: t.deps.storage.bucket,
          client: { send: neverCalled },
        } as unknown as Deps['storage'],
      };

      await expect(deleteTenantData(untouched, seeded.tenantId, options)).rejects.toMatchObject({
        code: 'invalid_transition',
      });
      expect((await tenantRow(seeded.tenantId)).ends_on).toBeNull();
      expect(await attemptsOf(seeded.tenantId)).toBe(0);
      expect(await keysUnder(`attachments/${seeded.tenantId}/`)).toHaveLength(3);
      const after = await rowCountsOf(t.deps.db, seeded.tenantId);
      for (const table of ['users', 'requests', 'messages', 'attachments'] as const) {
        expect(after[table], table).toBe(before[table]);
      }
    });
  });

  it('adds one deletion attempt per run that begins, and none for a refused or a finished tenant', async () => {
    const seeded = await seed('Attempts');
    const failing = {
      bucket: t.deps.storage.bucket,
      client: { send: () => Promise.reject(new Error('the store is down')) },
    } as unknown as Deps['storage'];

    await expect(
      deleteTenantData({ ...t.deps, storage: failing }, seeded.tenantId, options),
    ).rejects.toThrow('the store is down');
    expect(await attemptsOf(seeded.tenantId)).toBe(1);
    await recordDeletionFailure(t.deps, seeded.tenantId);

    await deleteTenantData(t.deps, seeded.tenantId, options);
    expect(await attemptsOf(seeded.tenantId)).toBe(2);
    await deleteTenantData(t.deps, seeded.tenantId, options);
    expect(await attemptsOf(seeded.tenantId)).toBe(2);
  });

  it('refuses a tenant with no end date, and an unknown tenant', async () => {
    const seeded = await seed('NoEnd');
    await setEndsOn(t.ownerDb, seeded.tenantId, null);
    await expect(deleteTenantData(t.deps, seeded.tenantId, options)).rejects.toMatchObject({
      code: 'invalid_transition',
    });
    expect(await keysUnder(`attachments/${seeded.tenantId}/`)).toHaveLength(3);
    await expect(deleteTenantData(t.deps, randomUUID(), options)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('leaves every row in place when the store fails, then deletes on the retry (storage before rows)', async () => {
    const seeded = await seed('Store');
    const before = await rowCountsOf(t.deps.db, seeded.tenantId);
    // The attachments folder goes, the exports folder fails: a store failing halfway.
    const real = t.deps.storage.client;
    const failing = {
      bucket: t.deps.storage.bucket,
      client: {
        send: (command: { input: { Prefix?: string } }, ...rest: unknown[]) =>
          command.input.Prefix?.startsWith('exports/')
            ? Promise.reject(new Error('the store is down'))
            : (real.send as (...args: unknown[]) => Promise<unknown>)(command, ...rest),
      },
    } as unknown as Deps['storage'];

    await expect(
      deleteTenantData({ ...t.deps, storage: failing }, seeded.tenantId, options),
    ).rejects.toThrow('the store is down');

    // The run's own record is all a failed run adds.
    expect(await rowCountsOf(t.deps.db, seeded.tenantId)).toEqual({
      ...before,
      tenant_deletion_runs: 1,
    });
    expect((await tenantRow(seeded.tenantId)).deleted_at).toBeNull();
    expect(await keysUnder(`exports/${seeded.tenantId}/`)).toHaveLength(1);
    await recordFailureAsTheSweepDoes(seeded.tenantId);

    const result = await deleteTenantData(t.deps, seeded.tenantId, options);
    expect(result.deleted).toBe(true);
    expect(await leftovers(seeded)).toEqual([]);
    expect(await keysUnder(`attachments/${seeded.tenantId}/`)).toEqual([]);
    expect(await keysUnder(`exports/${seeded.tenantId}/`)).toEqual([]);
  });

  it('rolls every row back when one delete fails, audit events included (one transaction)', async () => {
    const seeded = await seed('Atomic');
    const before = await rowCountsOf(t.deps.db, seeded.tenantId);
    // A trigger only the owner can add makes the last table of the list fail.
    await sql`
      CREATE FUNCTION fail_tenant_exports_delete() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'forced failure'; END $$`.execute(t.ownerDb);
    await sql`CREATE TRIGGER fail_tenant_exports_delete BEFORE DELETE ON tenant_exports
              FOR EACH ROW WHEN (OLD.tenant_id = ${sql.lit(seeded.tenantId)}::uuid)
              EXECUTE FUNCTION fail_tenant_exports_delete()`.execute(t.ownerDb);
    try {
      await expect(deleteTenantData(t.deps, seeded.tenantId, options)).rejects.toThrow(
        'forced failure',
      );
      // The run's own record is all a failed run adds.
      expect(await rowCountsOf(t.deps.db, seeded.tenantId)).toEqual({
        ...before,
        tenant_deletion_runs: 1,
      });
      expect((await tenantRow(seeded.tenantId)).deleted_at).toBeNull();
      // The success record is part of that transaction (delete-tenant-data.ts, step 3).
      expect(await runsOf(seeded.tenantId)).toEqual([{ finished_at: null, result: null }]);
    } finally {
      await sql`DROP TRIGGER fail_tenant_exports_delete ON tenant_exports`.execute(t.ownerDb);
      await sql`DROP FUNCTION fail_tenant_exports_delete()`.execute(t.ownerDb);
    }
    // The retry finds the files gone and the rows whole, and finishes.
    await recordFailureAsTheSweepDoes(seeded.tenantId);
    expect((await deleteTenantData(t.deps, seeded.tenantId, options)).deleted).toBe(true);
    expect(await leftovers(seeded)).toEqual([]);
  });
});
