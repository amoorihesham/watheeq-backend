import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import {
  DEMO_INSTANT,
  liveDay,
  localEnv,
  useLiveDay,
  useTestDeps,
} from '../../../test/support/deps.ts';
import { blockedOrSettled } from '../../../test/support/lock-waiters.ts';
import { addActiveOperator } from '../../../test/support/operators.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import {
  dateOfDay,
  deletionDay,
  endDateOnDay,
  lastReadOnlyDay,
  openSuspensionRow,
  setEndsOn,
} from '../../../test/support/tenant-lifecycle.ts';
import { readZip } from '../../../test/support/zip-reader.ts';
import { insertAttachment } from '../../attachments/queries.ts';
import type { Actor } from '../../core/actor.ts';
import type { Deps } from '../../deps.ts';
import { loadConfig } from '../../platform/config/config.ts';
import { s3 } from '../../platform/storage/s3.ts';
import { randomKey } from '../../platform/storage/upload.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { decideErasureRequest } from '../../privacy/commands/decide-erasure-request.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import { approveRequest } from '../../requests/commands/approve-request.ts';
import { closeRequest } from '../../requests/commands/close-request.ts';
import { createRequest } from '../../requests/commands/create-request.ts';
import { deleteRequest } from '../../requests/commands/delete-request.ts';
import { moveRequestStage } from '../../requests/commands/move-request-stage.ts';
import { postMessage } from '../../requests/commands/post-message.ts';
import { rejectRequest } from '../../requests/commands/reject-request.ts';
import { createSweep } from '../../sweep/sweep.ts';
import { deactivateUser } from '../../users/commands/deactivate-user.ts';
import { addDays } from '../core/tenant-lifecycle.ts';
import { deleteTenantExport, insertExportDiscard, replaceCustomerContacts } from '../queries.ts';
import { buildTenantExport, tenantExportEntries } from './build-tenant-export.ts';
import { cancelTenantEnd } from './cancel-tenant-end.ts';
import { deleteTenantData } from './delete-tenant-data.ts';
import { getTenantExport } from './get-tenant-export.ts';
import { setTenantEndDate } from './set-tenant-end-date.ts';

const quietLog = { error: () => {} };
const t = useTestDeps();
/**
 * The end date every tenant of this file shares: the database's own Riyadh date, read once the
 * seeding starts, so it is day 1 by both clocks and the database never calls these tenants due
 * (the sweep's deletion step, ADR 0016, would delete them and their files otherwise).
 */
let END = '';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Seeded = Awaited<ReturnType<typeof seed>>;

const bytesOf = new Map<string, Buffer>();

async function putFile(tenant: Tenant, uploaderId: string, filename: string, bytes: Buffer) {
  const storageKey = randomKey(`attachments/${tenant.tenantId}`);
  await t.deps.storage.client.send(
    new PutObjectCommand({
      Bucket: t.deps.storage.bucket,
      Key: storageKey,
      Body: bytes,
      ContentType: 'application/pdf',
    }),
  );
  const row = await insertAttachment(t.deps.db, {
    tenantId: tenant.tenantId,
    uploadedBy: uploaderId,
    filename,
    contentType: 'application/pdf',
    sizeBytes: bytes.length,
    storageKey,
    uploadedAt: DEMO_INSTANT,
  });
  bytesOf.set(row.id, bytes);
  return row.id;
}

/**
 * One tenant with a request in each of seven situations, built by the real commands: waiting in
 * triage, rejected, open at research, in approval, closed completed, withdrawn, and one the GC
 * then deleted; plus a requester who is erased. Every text has a marker of the tenant's name.
 */
async function seed(label: string) {
  const tenant = await makeTenant(t.deps, {
    name: `${label} Co`,
    domain: `${label.toLowerCase()}.sa`,
  });
  const gc = testActor(tenant.tenantId, tenant.gc.id, ['gc']);
  const handler = testActor(tenant.tenantId, tenant.handlerOne.id, ['handler']);
  const itAdmin = testActor(tenant.tenantId, tenant.itAdmin.id, ['it_admin']);

  const submit = async (who: { id: string; name: string }, tag: string, files: string[] = []) => {
    const requester: Actor = testActor(tenant.tenantId, who.id, ['requester']);
    const { id, reference } = await createRequest(t.deps, requester, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: `${label} subject ${tag}`,
      description: `${label} description ${tag} - هل تتوافق السياسة؟`,
      attachmentIds: files,
      onBehalfOf: null,
      acceptNow: null,
    });
    return { id, reference, requester, tag };
  };
  const say = (
    actor: Actor,
    id: string,
    kind: 'thread' | 'internal_note' | 'question' | 'answer',
    body: string,
    files: string[] = [],
    answers: string | null = null,
  ) =>
    postMessage(t.deps, actor, id, { kind, body, attachmentIds: files, answersMessageId: answers });

  const sara = await addRequester(t.deps, tenant, `Sara${label}`);
  const huda = await addRequester(t.deps, tenant, `Huda${label}`);

  const requestFile = randomBytes(300_000);
  const requestFileId = await putFile(tenant, sara.id, 'مذكرة.pdf', requestFile);
  const triage = await submit(sara, 'triage', [requestFileId]);

  const rejected = await submit(sara, 'rejected');
  await rejectRequest(t.deps, gc, rejected.id, { reason: `${label} not a legal matter` });

  const open = await submit(huda, 'open');
  await acceptRequest(t.deps, gc, open.id, { handlerId: tenant.handlerOne.id });
  await moveRequestStage(t.deps, handler, open.id, { toStageKey: 'research' });
  const note = `${label} internal note about the open request`;
  await say(handler, open.id, 'internal_note', note);
  const questionId = await say(handler, open.id, 'question', `${label} which contract?`);
  const noteFile = randomBytes(4_000);
  const answerFileId = await putFile(tenant, huda.id, 'answer.pdf', noteFile);
  await say(open.requester, open.id, 'answer', `${label} the lease`, [answerFileId], questionId);
  await say(handler, open.id, 'thread', `${label} thanks`);

  const approval = await submit(huda, 'approval');
  await acceptRequest(t.deps, gc, approval.id, { handlerId: tenant.handlerOne.id });
  for (const stage of ['research', 'drafting', 'approval']) {
    await moveRequestStage(t.deps, handler, approval.id, { toStageKey: stage });
  }

  const completed = await submit(huda, 'completed');
  await acceptRequest(t.deps, gc, completed.id, { handlerId: tenant.handlerOne.id });
  for (const stage of ['research', 'drafting', 'approval']) {
    await moveRequestStage(t.deps, handler, completed.id, { toStageKey: stage });
  }
  await approveRequest(t.deps, gc, completed.id);

  const withdrawn = await submit(huda, 'withdrawn');
  await acceptRequest(t.deps, gc, withdrawn.id, { handlerId: tenant.handlerOne.id });
  await closeRequest(t.deps, handler, withdrawn.id, { outcome: 'withdrawn' });

  // A request the GC deletes, with a file that is then discarded.
  const discardedBytes = randomBytes(2_000);
  const discardedFileId = await putFile(tenant, huda.id, `${label}-discarded.pdf`, discardedBytes);
  const doomed = await submit(huda, 'doomed', [discardedFileId]);
  await say(doomed.requester, doomed.id, 'thread', `${label} doomed thread`);
  await rejectRequest(t.deps, gc, doomed.id, { reason: `${label} doomed reason` });
  await deleteRequest(t.deps, gc, doomed.id);

  // Sara is erased after her requests exist; her name and email must not come back.
  await deactivateUser(t.deps, itAdmin, sara.id);
  await decideErasureRequest(t.deps, gc, { userId: sara.id, decision: 'carry_out', reason: null });

  return {
    tenant,
    sara,
    huda,
    triage,
    rejected,
    open,
    approval,
    completed,
    withdrawn,
    doomed,
    requestFileId,
    answerFileId,
    discardedFileId,
    note,
  };
}

/** The key on the export row, the only place a reader takes it from. */
async function storedKeyOf(tenantId: string, endsOn: string) {
  const row = await t.deps.db
    .selectFrom('tenant_exports')
    .select('storage_key')
    .where('tenant_id', '=', tenantId)
    .where('ends_on', '=', endsOn)
    .executeTakeFirstOrThrow();
  if (row.storage_key === null) throw new Error('The export row has no key');
  return row.storage_key;
}

async function objectAt(key: string) {
  const { Body } = await t.deps.storage.client.send(
    new GetObjectCommand({ Bucket: t.deps.storage.bucket, Key: key }),
  );
  if (!Body) throw new Error('No export object');
  return Buffer.from(await Body.transformToByteArray());
}

const archiveOf = async (tenantId: string, endsOn = END) =>
  readZip(await objectAt(await storedKeyOf(tenantId, endsOn)));

const discardedKeys = async (tenantId: string) =>
  (
    await t.deps.db
      .selectFrom('tenant_export_discards')
      .select('storage_key')
      .where('tenant_id', '=', tenantId)
      .orderBy('id')
      .execute()
  ).map((row) => row.storage_key);

/** The keys of everything stored under the tenant's exports folder. */
const exportObjects = async (tenantId: string) =>
  (
    await t.deps.storage.client.send(
      new ListObjectsV2Command({
        Bucket: t.deps.storage.bucket,
        Prefix: `exports/${tenantId}/`,
      }),
    )
  ).Contents?.map((object) => object.Key) ?? [];

/** A build's key: its own folder under the tenant's end date. */
const buildKey = (tenantId: string, endsOn: string) =>
  new RegExp(`^exports/${tenantId}/${endsOn}/[0-9a-f-]{36}/export\\.zip$`);

/**
 * The store, running `then` once a build's archive is stored (these archives are small, so one
 * plain put), before the build hears of it.
 */
function storeThatThen(tenantId: string, then: (key: string) => Promise<void>): Deps['storage'] {
  const real = t.deps.storage.client;
  return {
    ...t.deps.storage,
    client: {
      send: async (command: Parameters<typeof real.send>[0]) => {
        const result = await real.send(command);
        if (
          command instanceof PutObjectCommand &&
          command.input.Key?.startsWith(`exports/${tenantId}/`)
        ) {
          await then(command.input.Key);
        }
        return result;
      },
    },
  } as unknown as Deps['storage'];
}

const json = (zip: Map<string, Buffer>, name: string) => {
  const body = zip.get(name);
  if (!body) throw new Error(`The archive has no ${name}`);
  return JSON.parse(body.toString('utf8')) as Record<string, unknown> & unknown[];
};

let a: Seeded;
let b: Seeded;
let zip: Map<string, Buffer>;

beforeAll(async () => {
  END = (await liveDay(t.deps.db)).date;
  a = await seed('Alpha');
  b = await seed('Bravo');
  await t.ownerDb
    .updateTable('tenants')
    .set({ ends_on: END })
    .where('id', '=', a.tenant.tenantId)
    .execute();
  expect(await buildTenantExport(t.deps, { tenantId: a.tenant.tenantId, endsOn: END })).toBe(true);
  zip = await archiveOf(a.tenant.tenantId);
}, 60_000);

describe('buildTenantExport', () => {
  it('writes the version marker and the three tenant-wide files', () => {
    expect(json(zip, 'export.json')).toEqual({ formatVersion: 1 });
    expect(zip.has('people.json')).toBe(true);
    expect(zip.has('record-of-changes.json')).toBe(true);
  });

  it('holds every request that exists, one folder each, and nothing else under requests/', () => {
    const folders = new Set(
      [...zip.keys()].filter((n) => n.startsWith('requests/')).map((n) => n.split('/')[1]),
    );
    expect(folders.size).toBe(6);
    for (const r of [a.triage, a.rejected, a.open, a.approval, a.completed, a.withdrawn]) {
      expect(zip.has(`requests/${r.reference}/request.json`), r.tag).toBe(true);
    }
  });

  it('records each request in its state with its full history', () => {
    const read = (reference: string) =>
      json(zip, `requests/${reference}/request.json`) as never as {
        state: string;
        stageKey: string;
        subject: string;
        history: { action: string }[];
      };
    expect(read(a.triage.reference)).toMatchObject({
      state: 'waiting_triage',
      subject: 'Alpha subject triage',
    });
    expect(read(a.rejected.reference)).toMatchObject({ state: 'rejected' });
    expect(read(a.open.reference)).toMatchObject({ state: 'open', stageKey: 'research' });
    expect(read(a.approval.reference)).toMatchObject({ state: 'open', stageKey: 'approval' });
    expect(read(a.completed.reference)).toMatchObject({ state: 'closed', stageKey: 'closed' });
    expect(read(a.withdrawn.reference)).toMatchObject({ state: 'closed' });
    expect(read(a.open.reference).history.map((e) => e.action)).toEqual([
      'request.submitted',
      'request.accepted',
      'request.moved',
      'message.posted',
      'message.posted',
      'message.posted',
      'message.posted',
    ]);
  });

  it('holds the thread with internal notes, questions and answers, and the answer points at its question', () => {
    const open = json(zip, `requests/${a.open.reference}/request.json`) as never as {
      messages: { id: string; kind: string; body: string; answersMessageId: string | null }[];
    };
    expect(open.messages.map((m) => [m.kind, m.body])).toEqual([
      ['internal_note', a.note],
      ['question', 'Alpha which contract?'],
      ['answer', 'Alpha the lease'],
      ['thread', 'Alpha thanks'],
    ]);
    const question = open.messages.find((m) => m.kind === 'question');
    expect(open.messages.find((m) => m.kind === 'answer')?.answersMessageId).toBe(question?.id);
  });

  it('holds every file byte for byte, the request file and the file on an answer', () => {
    const onRequest = [...zip.keys()].find((n) =>
      n.startsWith(`requests/${a.triage.reference}/files/`),
    );
    expect(onRequest).toBe(`requests/${a.triage.reference}/files/${a.requestFileId}/مذكرة.pdf`);
    expect(zip.get(onRequest ?? '')?.equals(bytesOf.get(a.requestFileId) ?? Buffer.alloc(0))).toBe(
      true,
    );
    const onAnswer = `requests/${a.open.reference}/files/${a.answerFileId}/answer.pdf`;
    expect(zip.get(onAnswer)?.equals(bytesOf.get(a.answerFileId) ?? Buffer.alloc(0))).toBe(true);
    const record = json(zip, `requests/${a.open.reference}/request.json`) as never as {
      messages: { attachments: { id: string; path: string }[] }[];
    };
    expect(record.messages.flatMap((m) => m.attachments)).toEqual([
      expect.objectContaining({ id: a.answerFileId, path: `files/${a.answerFileId}/answer.pdf` }),
    ]);
    // Seven files in the store, two linked: the archive holds those two and no others.
    expect([...zip.keys()].filter((n) => n.includes('/files/'))).toHaveLength(2);
  });

  it('holds no deleted request and no discarded file (the phase 9 criterion)', () => {
    const everything =
      [...zip.values()].map((v) => v.toString('latin1')).join('\n') + [...zip.keys()].join('\n');
    const text = [...zip.entries()]
      .filter(([name]) => name.endsWith('.json'))
      .map(([, v]) => v.toString('utf8'))
      .join('\n');
    // The record of changes keeps that a deletion happened, with the reference and type only.
    const deleted = (
      json(zip, 'record-of-changes.json') as never as { action: string; data: unknown }[]
    ).find((e) => e.action === 'request.deleted');
    expect(deleted?.data).toEqual({ reference: a.doomed.reference, serviceType: 'legal_opinion' });
    expect([...zip.keys()].some((n) => n.includes(`requests/${a.doomed.reference}/`))).toBe(false);
    expect(text).not.toContain('Alpha subject doomed');
    expect(text).not.toContain('Alpha doomed');
    expect(text).not.toContain(a.discardedFileId);
    expect(text).not.toContain('Alpha-discarded.pdf');
    expect(everything.includes(bytesOf.get(a.discardedFileId)?.toString('latin1') ?? '?')).toBe(
      false,
    );
  });

  it('records the tenant-level changes, with the audit events of the erasure', () => {
    const events = json(zip, 'record-of-changes.json') as never as { action: string }[];
    expect(events.map((e) => e.action).sort()).toEqual([
      'privacy.erasure_carried_out',
      'request.deleted',
      'user.deactivated',
    ]);
    expect(events.map((e) => e.action)).toContain('privacy.erasure_carried_out');
    expect(events.map((e) => e.action)).toContain('request.deleted');
    expect(events.every((e) => !String(e.action).startsWith('message.'))).toBe(true);
  });

  it('shows the erased person as erased everywhere, with no name or email brought back', () => {
    const people = json(zip, 'people.json') as never as {
      id: string;
      name: string | null;
      email: string | null;
      erased: boolean;
    }[];
    expect(people.find((p) => p.id === a.sara.id)).toMatchObject({
      name: null,
      email: null,
      erased: true,
    });
    expect(people.find((p) => p.id === a.huda.id)).toMatchObject({
      name: 'HudaAlpha',
      erased: false,
    });
    const all = [...zip.entries()]
      .filter(([name]) => name.endsWith('.json'))
      .map(([, v]) => v.toString('utf8'))
      .join('\n');
    expect(all).not.toContain('SaraAlpha');
    expect(all).not.toContain(a.sara.email);
    const triage = json(zip, `requests/${a.triage.reference}/request.json`) as never as {
      requester: unknown;
    };
    expect(triage.requester).toEqual({ id: a.sara.id, name: null, erased: true });
  });

  // NFR-3: the export is built from one tenant's rows. Guard: the `tenant_id` filter of
  // `findUsersPage` (users/queries.ts), which `allPeople` reads; without it this test fails.
  it("holds nothing of a second tenant's people, requests, files, or events", () => {
    const names = [...zip.keys()].join('\n');
    const all = [...zip.entries()]
      .filter(([name]) => name.endsWith('.json'))
      .map(([, v]) => v.toString('utf8'))
      .join('\n');
    expect(all).not.toContain('Bravo');
    expect(all).not.toContain(b.huda.id);
    expect(all).not.toContain(b.tenant.tenantId);
    expect(all).not.toContain('bravo.sa');
    expect(names).not.toContain(b.requestFileId);
    expect(names).not.toContain(b.answerFileId);
    expect([...zip.keys()].filter((n) => n.includes('/files/'))).toHaveLength(2);
  });

  it('marks the export ready with its key and size, and builds it once', async () => {
    const row = await t.deps.db
      .selectFrom('tenant_exports')
      .selectAll()
      .where('tenant_id', '=', a.tenant.tenantId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      status: 'ready',
      ends_on: END,
      storage_key: expect.stringMatching(buildKey(a.tenant.tenantId, END)),
      attempts: 1,
    });
    expect(Number(row.size_bytes)).toBeGreaterThan(300_000);
    expect(await buildTenantExport(t.deps, { tenantId: a.tenant.tenantId, endsOn: END })).toBe(
      false,
    );
  });
});

describe('the sweep builds the export', () => {
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  // The app clock is moved from the database's day by whole days and minutes; the database keeps
  // calling every tenant here day 1 of its end, so the deletion step leaves them alone.
  const day = useLiveDay(() => t.deps.db);
  const pass = (at: Date, over: Partial<Deps> = {}) =>
    createSweep({ ...t.deps, ...over, now: fixedNow(at) }, { log }).tick();
  const afterMinutes = (minutes: number) => new Date(day.instant.getTime() + minutes * 60_000);
  const afterDays = (days: number) => afterMinutes(days * 1440);

  async function endedTenant(label: string, endsOn: string | null = END) {
    const tenant = await makeTenant(t.deps, { name: label, domain: `${label.toLowerCase()}.sa` });
    await replaceCustomerContacts(
      t.deps.db,
      tenant.tenantId,
      [
        {
          name: `Contact ${label}`,
          email: `${label.toLowerCase()}@customer.example`,
          locale: 'en',
        },
      ],
      day.instant,
    );
    await t.ownerDb
      .updateTable('tenants')
      .set({ ends_on: endsOn })
      .where('id', '=', tenant.tenantId)
      .execute();
    return tenant;
  }
  const exportRows = (tenantId: string) =>
    t.deps.db.selectFrom('tenant_exports').selectAll().where('tenant_id', '=', tenantId).execute();
  const notices = (tenantId: string) =>
    t.deps.db
      .selectFrom('contact_outbox_emails')
      .select(['recipient_email', 'ends_on'])
      .where('tenant_id', '=', tenantId)
      .where('template', '=', 'tenant_export_ready')
      .orderBy('recipient_email')
      .execute();

  it('builds one tenant per pass, and queues each notice only once its export is ready', async () => {
    const c = await endedTenant('Cedar');
    const d = await endedTenant('Dune');

    await pass(day.instant);
    const builtAfterOne = [...(await exportRows(c.tenantId)), ...(await exportRows(d.tenantId))];
    expect(builtAfterOne.map((row) => row.status)).toEqual(['ready']);
    const firstReady = builtAfterOne[0]?.tenant_id;
    expect(await notices(firstReady === c.tenantId ? c.tenantId : d.tenantId)).toEqual([
      {
        recipient_email:
          firstReady === c.tenantId ? 'cedar@customer.example' : 'dune@customer.example',
        ends_on: END,
      },
    ]);
    expect(await notices(firstReady === c.tenantId ? d.tenantId : c.tenantId)).toEqual([]);

    await pass(day.instant);
    expect((await exportRows(c.tenantId))[0]?.status).toBe('ready');
    expect((await exportRows(d.tenantId))[0]?.status).toBe('ready');
    expect(await notices(c.tenantId)).toHaveLength(1);
    expect(await notices(d.tenantId)).toHaveLength(1);

    // A third pass has nothing to build and queues nothing twice.
    await pass(day.instant);
    expect(await notices(c.tenantId)).toHaveLength(1);
    expect((await exportRows(c.tenantId))[0]?.attempts).toBe(1);
  });

  it('retries a storage failure at the next pass that is due, and queues no notice before it is stored', async () => {
    const e = await endedTenant('Elm');
    const refusing = { storage: { ...t.deps.storage, bucket: 'watheeq-no-such-bucket' } };

    await pass(day.instant, refusing);
    expect(await exportRows(e.tenantId)).toEqual([
      expect.objectContaining({
        status: 'building',
        attempts: 1,
        storage_key: expect.stringMatching(buildKey(e.tenantId, END)),
      }),
    ]);
    expect(await notices(e.tenantId)).toEqual([]);

    // Not due yet: the retry waits one minute, so a pass at the same instant does not try.
    await pass(day.instant);
    expect((await exportRows(e.tenantId))[0]).toMatchObject({ status: 'building', attempts: 1 });

    await pass(afterMinutes(1));
    expect((await exportRows(e.tenantId))[0]).toMatchObject({ status: 'ready', attempts: 2 });
    expect(await notices(e.tenantId)).toHaveLength(1);
    expect((await archiveOf(e.tenantId, END)).has('export.json')).toBe(true);
  });

  it('builds only inside the read-only window: not before day 1, not from the deletion day, not for a cancelled end', async () => {
    // The database cannot be moved, so the app clock is: on to the deletion day of a tenant that
    // ends today, where one that ends tomorrow is on its last read-only day, and the database still
    // calls both day 1 or day 0, so none is due for deletion.
    const later = afterDays(deletionDay - 1);
    const laterDate = dateOfDay(END, deletionDay);
    const fresh = await endedTenant('Fir', endDateOnDay(laterDate, 0)); // starts tomorrow
    const late = await endedTenant('Gum', endDateOnDay(laterDate, deletionDay));
    const cancelled = await endedTenant('Holly', null);
    const made = [fresh.tenantId, late.tenantId, cancelled.tenantId];
    try {
      await pass(later);
      for (const tenant of [fresh, late, cancelled])
        expect(await exportRows(tenant.tenantId)).toEqual([]);

      // The last read-only day is still in the window.
      const lastDay = await endedTenant('Ivy', endDateOnDay(laterDate, lastReadOnlyDay));
      made.push(lastDay.tenantId);
      await pass(later);
      expect((await exportRows(lastDay.tenantId))[0]?.status).toBe('ready');
    } finally {
      // At the database's day these tenants are in or near the window; the next cases must not
      // find them.
      await t.ownerDb
        .updateTable('tenants')
        .set({ ends_on: null })
        .where('id', 'in', made)
        .execute();
    }
  });

  it('skips a deleted tenant, and builds for a tenant that is suspended and ended', async () => {
    const gone = await endedTenant('Juniper');
    await t.deps.db
      .updateTable('tenants')
      .set({ deleted_at: DEMO_INSTANT })
      .where('id', '=', gone.tenantId)
      .execute();
    const both = await endedTenant('Kauri');
    await openSuspensionRow(t.deps.db, both.tenantId, DEMO_INSTANT);

    await pass(day.instant);
    expect(await exportRows(gone.tenantId)).toEqual([]);
    expect((await exportRows(both.tenantId))[0]?.status).toBe('ready');
  });

  it('sends the notice to a contact added after the first one, and to no one twice', async () => {
    const g = await endedTenant('Larch');
    await pass(day.instant);
    expect(await notices(g.tenantId)).toHaveLength(1);

    await replaceCustomerContacts(
      t.deps.db,
      g.tenantId,
      [
        { name: 'Contact Larch', email: 'larch@customer.example', locale: 'en' },
        { name: 'New Contact', email: 'new@customer.example', locale: 'ar' },
      ],
      DEMO_INSTANT,
    );
    await pass(day.instant);
    await pass(day.instant);
    expect((await notices(g.tenantId)).map((n) => n.recipient_email)).toEqual([
      'larch@customer.example',
      'new@customer.example',
    ]);
  });
});

describe('a cancelled end', () => {
  // The set and cancel commands also read the database's own date, so this block runs on its day.
  const day = useLiveDay(() => t.deps.db);
  const live = () => ({ ...t.deps, now: fixedNow(day.instant) });
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const pass = (over: Partial<Deps> = {}) =>
    createSweep({ ...t.deps, ...over, now: fixedNow(day.instant) }, { log }).tick();
  const rows = (tenantId: string) =>
    t.deps.db.selectFrom('tenant_exports').selectAll().where('tenant_id', '=', tenantId).execute();
  const notices = (tenantId: string) =>
    t.deps.db
      .selectFrom('contact_outbox_emails')
      .select(['recipient_email', 'ends_on'])
      .where('tenant_id', '=', tenantId)
      .where('template', '=', 'tenant_export_ready')
      .execute();
  /** A store that refuses every upload. */
  const refusing = () => ({ ...t.deps.storage, bucket: 'watheeq-no-such-bucket' });

  async function endedTenant(label: string) {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const actor = { operatorId: operator.operatorId, role: 'owner' as const };
    const tenant = await makeTenant(t.deps, { name: label, domain: `${label.toLowerCase()}.sa` });
    await replaceCustomerContacts(
      t.deps.db,
      tenant.tenantId,
      [
        {
          name: `Contact ${label}`,
          email: `${label.toLowerCase()}@customer.example`,
          locale: 'en',
        },
      ],
      DEMO_INSTANT,
    );
    await setTenantEndDate(live(), actor, tenant.tenantId, { endsOn: day.date });
    return { tenant, actor };
  }

  const newRequest = async (tenant: Tenant, subject: string) => {
    const who = await addRequester(t.deps, tenant, `Req${subject}`);
    return createRequest(t.deps, testActor(tenant.tenantId, who.id, ['requester']), {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject,
      description: `${subject} description`,
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
  };

  // Guard: the export row and notice deletes in cancelTenantEnd (cancel-tenant-end.ts).
  it('builds a new export and queues a new notice when the same date is set again', async () => {
    const { tenant, actor } = await endedTenant('Mimosa');
    await pass();
    expect((await rows(tenant.tenantId))[0]?.status).toBe('ready');
    expect(await notices(tenant.tenantId)).toHaveLength(1);

    await cancelTenantEnd(live(), actor, tenant.tenantId, quietLog);
    expect(await rows(tenant.tenantId)).toEqual([]);
    expect(await notices(tenant.tenantId)).toEqual([]);

    const added = await newRequest(tenant, 'Added after the cancel');
    await setTenantEndDate(live(), actor, tenant.tenantId, { endsOn: day.date });
    await pass();

    const archive = await archiveOf(tenant.tenantId, day.date);
    expect(archive.has(`requests/${added.reference}/request.json`)).toBe(true);
    expect((await rows(tenant.tenantId))[0]).toMatchObject({ status: 'ready', attempts: 1 });
    expect(await notices(tenant.tenantId)).toEqual([
      { recipient_email: 'mimosa@customer.example', ends_on: day.date },
    ]);
  });

  // Guard: the `storage_key` condition of markExportReady (organization/queries.ts).
  // Guard: the orphan discard in buildTenantExport (build-tenant-export.ts).
  it('does not mark ready a build whose export row a cancel deleted while it ran, and discards its file', async () => {
    const { tenant, actor } = await endedTenant('Nettle');
    let built = '';
    const cancelling = storeThatThen(tenant.tenantId, async (key) => {
      built = key;
      await cancelTenantEnd(live(), actor, tenant.tenantId, quietLog);
    });

    await buildTenantExport(
      { ...live(), storage: cancelling },
      { tenantId: tenant.tenantId, endsOn: day.date },
    );

    expect(await rows(tenant.tenantId)).toEqual([]);
    expect(built).toMatch(buildKey(tenant.tenantId, day.date));
    expect(await discardedKeys(tenant.tenantId)).toEqual([built]);
  });

  // Guard: the orphan discard in buildTenantExport (build-tenant-export.ts).
  it('leaves a discard for an upload that lands after the cancel deleted its key', async () => {
    const { tenant, actor } = await endedTenant('Hazel');
    const real = t.deps.storage.client;
    let built = '';
    // The cancel runs, its delete included, before the archive reaches the store.
    const late = {
      ...t.deps.storage,
      client: {
        send: async (command: Parameters<typeof real.send>[0]) => {
          if (command instanceof PutObjectCommand && command.input.Key) {
            built = command.input.Key;
            await cancelTenantEnd(live(), actor, tenant.tenantId, quietLog);
            expect(await discardedKeys(tenant.tenantId)).toEqual([]);
          }
          return real.send(command);
        },
      },
    } as unknown as Deps['storage'];

    await buildTenantExport(
      { ...live(), storage: late },
      { tenantId: tenant.tenantId, endsOn: day.date },
    );

    expect(await exportObjects(tenant.tenantId)).toEqual([built]);
    expect(await discardedKeys(tenant.tenantId)).toEqual([built]);
  });

  // Guard: the discard of a failed upload in buildTenantExport (build-tenant-export.ts).
  it.each([
    ['cancelled', 'Teak'],
    ['taken over', 'Banyan'],
  ] as const)(
    'records the file of an upload that fails though stored, after its build was %s',
    async (how, label) => {
      const { tenant, actor } = await endedTenant(label);
      const id = { tenantId: tenant.tenantId, endsOn: day.date };
      const real = t.deps.storage.client;
      let built = '';
      // The row lets go of the key, then the store keeps the file and the answer is lost.
      const lost = {
        ...t.deps.storage,
        client: {
          send: async (command: Parameters<typeof real.send>[0]) => {
            if (!(command instanceof PutObjectCommand)) return real.send(command);
            built = command.input.Key as string;
            if (how === 'cancelled') {
              await cancelTenantEnd(live(), actor, tenant.tenantId, quietLog);
            } else {
              await buildTenantExport(live(), id);
            }
            await real.send(command);
            throw new Error('the answer never came');
          },
        },
      } as unknown as Deps['storage'];

      await expect(buildTenantExport({ ...live(), storage: lost }, id)).rejects.toThrow(
        'the answer never came',
      );

      expect(await exportObjects(tenant.tenantId)).toContain(built);
      // A takeover records the key too.
      const times = how === 'cancelled' ? 1 : 2;
      expect(await discardedKeys(tenant.tenantId)).toEqual(Array(times).fill(built));
    },
  );

  // Guard: the `storage_key` condition of markExportReady (organization/queries.ts).
  it('does not let a build from before a cancel mark the row of the same date set again', async () => {
    const { tenant, actor } = await endedTenant('Linden');
    const id = { tenantId: tenant.tenantId, endsOn: day.date };
    let stale = '';
    const setAgain = storeThatThen(tenant.tenantId, async (key) => {
      stale = key;
      await cancelTenantEnd(live(), actor, tenant.tenantId, quietLog);
      await setTenantEndDate(live(), actor, tenant.tenantId, { endsOn: day.date });
      // The new end's first build fails, leaving its row building at the same attempt number.
      await expect(buildTenantExport({ ...live(), storage: refusing() }, id)).rejects.toThrow();
    });

    await buildTenantExport({ ...live(), storage: setAgain }, id);

    const [row, ...others] = await rows(tenant.tenantId);
    expect(others).toEqual([]);
    expect(row).toMatchObject({ status: 'building', attempts: 1 });
    expect(row?.storage_key).toMatch(buildKey(tenant.tenantId, day.date));
    expect(row?.storage_key).not.toBe(stale);
    expect(await discardedKeys(tenant.tenantId)).toEqual([stale]);
  });

  // Guard: the discard of the earlier key in startExportAttempt (organization/queries.ts).
  it('keeps the key of a build that died after its upload, and the next build discards it', async () => {
    const { tenant } = await endedTenant('Quince');
    const id = { tenantId: tenant.tenantId, endsOn: day.date };
    const gc = testActor(tenant.tenantId, tenant.gc.id, ['gc']);
    let died = '';
    const dying = storeThatThen(tenant.tenantId, async (key) => {
      died = key;
      throw new Error('the process died');
    });

    await expect(buildTenantExport({ ...live(), storage: dying }, id)).rejects.toThrow(
      'the process died',
    );

    expect((await objectAt(died)).length).toBeGreaterThan(0);
    expect((await rows(tenant.tenantId))[0]).toMatchObject({
      status: 'building',
      storage_key: died,
    });
    expect(await discardedKeys(tenant.tenantId)).toEqual([]);
    await expect(getTenantExport(live(), gc)).rejects.toMatchObject({ code: 'export_not_ready' });

    await buildTenantExport(live(), id);

    const next = await storedKeyOf(tenant.tenantId, day.date);
    expect(next).toMatch(buildKey(tenant.tenantId, day.date));
    expect(next).not.toBe(died);
    expect((await rows(tenant.tenantId))[0]).toMatchObject({ status: 'ready', attempts: 2 });
    expect(await discardedKeys(tenant.tenantId)).toEqual([died]);
  });

  // Guard: the transaction around startExportAttempt (build-tenant-export.ts).
  it('leaves the earlier key on the row when the claim cannot record its discard', async () => {
    const { tenant } = await endedTenant('Rowan');
    const id = { tenantId: tenant.tenantId, endsOn: day.date };
    await expect(buildTenantExport({ ...live(), storage: refusing() }, id)).rejects.toThrow();
    const [before] = await rows(tenant.tenantId);
    const noDiscards = t.deps.db.withPlugin({
      transformQuery({ node }) {
        if (node.kind === 'InsertQueryNode' && JSON.stringify(node.into).includes('discards')) {
          throw new Error('the discard failed');
        }
        return node;
      },
      transformResult: async ({ result }) => result,
    });

    await expect(buildTenantExport({ ...live(), db: noDiscards }, id)).rejects.toThrow(
      'the discard failed',
    );

    expect(before?.storage_key).toMatch(buildKey(tenant.tenantId, day.date));
    expect(await rows(tenant.tenantId)).toEqual([before]);
  });

  // Guard: the recheck of the end date in the claim of buildTenantExport (build-tenant-export.ts).
  it.each([
    ['cancelled', 'Alder', null],
    ['moved to another date', 'Aspen', 1],
  ] as const)(
    'builds nothing for a date that was %s after the sweep chose the tenant',
    async (_name, label, movedBy) => {
      const { tenant, actor } = await endedTenant(label);
      const chosen = { tenantId: tenant.tenantId, endsOn: day.date };
      await cancelTenantEnd(live(), actor, tenant.tenantId, quietLog);
      if (movedBy !== null) {
        const endsOn = addDays(day.date, movedBy);
        await setTenantEndDate(live(), actor, tenant.tenantId, { endsOn });
      }

      expect(await buildTenantExport(live(), chosen)).toBe(false);

      expect(await rows(tenant.tenantId)).toEqual([]);
      expect(await exportObjects(tenant.tenantId)).toEqual([]);
    },
  );

  // Guard: the `deleted_at` recheck in the claim of buildTenantExport (build-tenant-export.ts).
  it('builds nothing for a tenant deleted after the sweep chose it', async () => {
    const { tenant } = await endedTenant('Beech');
    const due = endDateOnDay(day.date, deletionDay);
    await setEndsOn(t.ownerDb, tenant.tenantId, due);
    await deleteTenantData(t.deps, tenant.tenantId, { backupRetentionDays: 25 });

    expect(await buildTenantExport(live(), { tenantId: tenant.tenantId, endsOn: due })).toBe(false);

    expect(await rows(tenant.tenantId)).toEqual([]);
    expect(await exportObjects(tenant.tenantId)).toEqual([]);
  });

  // Guard: the tenant row lock in the claim of buildTenantExport (build-tenant-export.ts).
  it('waits for a cancel in flight before it claims, then builds nothing', async () => {
    const { tenant, actor } = await endedTenant('Yew');
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let reached = () => {};
    const holding = new Promise<void>((resolve) => (reached = resolve));
    const deletes = new WeakSet<object>();
    // Stops the real cancel right after it deleted the export row, its transaction still open.
    const paused = t.deps.db.withPlugin({
      transformQuery({ node, queryId }) {
        if (
          node.kind === 'DeleteQueryNode' &&
          JSON.stringify(node.from).includes('tenant_exports')
        ) {
          deletes.add(queryId);
        }
        return node;
      },
      transformResult: async ({ result, queryId }) => {
        if (deletes.has(queryId)) {
          reached();
          await released;
        }
        return result;
      },
    });
    const cancel = cancelTenantEnd({ ...live(), db: paused }, actor, tenant.tenantId, quietLog);
    await holding;

    const build = buildTenantExport(live(), { tenantId: tenant.tenantId, endsOn: day.date });
    const first = await blockedOrSettled(t.deps.db, 1, build);
    release();
    await cancel;

    expect(await build).toBe(false);
    expect(first).toBe('blocked');
    expect(await rows(tenant.tenantId)).toEqual([]);
    expect(await exportObjects(tenant.tenantId)).toEqual([]);
  });

  // What the cancel reads to discard a file (T20).
  it('gives the key of a building row when the row is deleted', async () => {
    const { tenant } = await endedTenant('Sorrel');
    await expect(
      buildTenantExport(
        { ...live(), storage: refusing() },
        { tenantId: tenant.tenantId, endsOn: day.date },
      ),
    ).rejects.toThrow();
    const [row] = await rows(tenant.tenantId);

    expect(await deleteTenantExport(t.deps.db, tenant.tenantId, day.date)).toBe(row?.storage_key);
    expect(row?.storage_key).toMatch(buildKey(tenant.tenantId, day.date));
    expect(await deleteTenantExport(t.deps.db, tenant.tenantId, day.date)).toBeNull();
  });

  // Guard: the key of its own that each build takes (newExportKey, build-tenant-export.ts).
  it('gives two builds of the same date different keys, and discards only the one that lost', async () => {
    const { tenant } = await endedTenant('Olive');
    const id = { tenantId: tenant.tenantId, endsOn: day.date };
    let lost = '';
    // A pass that lost its lock: another instance builds the same date while its build runs.
    const overtaken = storeThatThen(tenant.tenantId, async (key) => {
      lost = key;
      await buildTenantExport(live(), id);
    });

    await buildTenantExport({ ...live(), storage: overtaken }, id);

    const won = await storedKeyOf(tenant.tenantId, day.date);
    expect(won).toMatch(buildKey(tenant.tenantId, day.date));
    expect(lost).toMatch(buildKey(tenant.tenantId, day.date));
    expect(won).not.toBe(lost);
    // Recorded by the takeover, and again by the lost build's mark that matched no row.
    expect(await discardedKeys(tenant.tenantId)).toEqual([lost, lost]);
    expect((await readZip(await objectAt(won))).has('export.json')).toBe(true);
  });

  it('records the file of a build that finishes after its tenant was deleted', async () => {
    const { tenant } = await endedTenant('Poplar');
    let built = '';
    const deleting = storeThatThen(tenant.tenantId, async (key) => {
      built = key;
      await setEndsOn(t.ownerDb, tenant.tenantId, endDateOnDay(day.date, deletionDay));
      await deleteTenantData(t.deps, tenant.tenantId, { backupRetentionDays: 25 });
    });

    await buildTenantExport(
      { ...live(), storage: deleting },
      { tenantId: tenant.tenantId, endsOn: day.date },
    );

    expect(await rows(tenant.tenantId)).toEqual([]);
    expect(await discardedKeys(tenant.tenantId)).toEqual([built]);
  });

  it('keeps each record of one key as its own discard', async () => {
    const { tenant } = await endedTenant('Tamarisk');
    const key = `exports/${tenant.tenantId}/${day.date}/export.zip`;

    await insertExportDiscard(t.deps.db, tenant.tenantId, key, DEMO_INSTANT);
    await insertExportDiscard(t.deps.db, tenant.tenantId, key, DEMO_INSTANT);

    expect(await discardedKeys(tenant.tenantId)).toEqual([key, key]);
  });
});

describe('the read of each stored file', () => {
  // Wiring of S3_EXPORT_TIMEOUT_MS in tenantExportEntries: a store that stalls inside a file ends
  // that read at the configured limit, not at the client's 5 seconds of silence.
  it('ends at S3_EXPORT_TIMEOUT_MS', { timeout: 4000 }, async () => {
    const stalled = createServer((_request, response) => {
      response.writeHead(200, { 'content-length': '1000' });
      response.write(Buffer.alloc(10));
    });
    stalled.listen(0, '127.0.0.1');
    await once(stalled, 'listening');
    try {
      const { port } = stalled.address() as AddressInfo;
      const storage = s3(loadConfig({ ...localEnv, S3_ENDPOINT: `http://127.0.0.1:${port}` }));
      const deps = { ...t.deps, storage, config: { ...t.deps.config, S3_EXPORT_TIMEOUT_MS: 300 } };

      let failed = false;
      for await (const entry of tenantExportEntries(deps, a.tenant.tenantId)) {
        if (typeof entry.content === 'function') {
          const body = await entry.content();
          await (async () => {
            for await (const _chunk of body) {
              // One chunk arrives, then silence.
            }
          })().catch(() => {
            failed = true;
          });
          break;
        }
      }
      expect(failed).toBe(true);
    } finally {
      stalled.closeAllConnections();
      stalled.close();
    }
  });
});
