import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import {
  blockedOrSettled,
  heldOpen,
  waitForLockWaiters,
} from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant, makeTenantWithoutGc } from '../../../test/support/tenant.ts';
import { insertAttachment } from '../../attachments/queries.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { appointGc } from '../../users/commands/appoint-gc.ts';
import { type CreateRequestInput, createRequest } from './create-request.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let globex: Tenant;
let sara: Actor;
let khalid: Actor;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

beforeAll(async () => {
  acme = await makeTenant(t.deps);
  globex = await makeTenant(t.deps);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  const khalidRow = await addRequester(t.deps, acme, 'Khalid');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
  khalid = actorOf(acme.tenantId, khalidRow.id, ['requester']);
});

async function upload(tenantId: string, userId: string) {
  const { id } = await insertAttachment(t.deps.db, {
    tenantId,
    uploadedBy: userId,
    filename: 'nda.pdf',
    contentType: 'application/pdf',
    sizeBytes: 1024,
    storageKey: randomUUID(),
    uploadedAt: DEMO_INSTANT,
  });
  return id;
}

const input = (overrides: Partial<CreateRequestInput> = {}): CreateRequestInput => ({
  serviceType: 'legal_opinion',
  priority: 'normal',
  urgentReason: null,
  subject: 'Overtime policy for Ramadan',
  description: 'Does the new overtime policy comply with the labour law?',
  attachmentIds: [],
  onBehalfOf: null,
  acceptNow: null,
  ...overrides,
});

/** The rows a submission writes, so a refusal can be shown to leave none. */
async function rowsOf(tenantId: string) {
  const db = t.deps.db;
  const count = async (table: 'requests' | 'request_counters' | 'audit_events') => {
    const row = await db
      .selectFrom(table)
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow();
    return Number(row.n);
  };
  const linked = await db
    .selectFrom('attachments')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('request_id', 'is not', null)
    .execute();
  return {
    requests: await count('requests'),
    counters: await count('request_counters'),
    auditEvents: await count('audit_events'),
    linkedAttachments: linked.length,
  };
}

/** Runs a submission expected to be refused, and checks it wrote nothing. */
async function expectRefusedWithNoRows(actor: Actor, body: CreateRequestInput) {
  const before = await rowsOf(actor.tenantId);
  const refusal = await createRequest(t.deps, actor, body).then(
    () => expect.unreachable('the submission was accepted'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(await rowsOf(actor.tenantId)).toEqual(before);
  return refusal as Refusal;
}

describe('createRequest', () => {
  it('stores an urgent contract_review with its file, notice snapshot, reference, and audit event', async () => {
    const attachmentId = await upload(acme.tenantId, sara.userId);

    const { id, reference } = await createRequest(
      t.deps,
      sara,
      input({
        serviceType: 'contract_review',
        priority: 'urgent',
        urgentReason: 'Supplier signs on Thursday.',
        subject: 'NDA with Gulf Logistics',
        attachmentIds: [attachmentId],
      }),
    );
    expect(reference).toBe('2026-0001');

    const request = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(request).toMatchObject({
      reference: '2026-0001',
      requester_id: sara.userId,
      handler_id: null,
      logged_by: null,
      channel: null,
      state: 'waiting_triage',
      service_type: 'contract_review',
      definition_version: 1,
      stage_key: 'new',
      // FR-1.4: urgent notice is 2 working hours.
      notice_minutes: 120,
      requested_priority: 'urgent',
      requested_urgent_reason: 'Supplier signs on Thursday.',
      confirmed_priority: 'urgent',
      confirmed_subject: 'NDA with Gulf Logistics',
      submitted_at: DEMO_INSTANT,
    });

    const attachment = await t.deps.db
      .selectFrom('attachments')
      .select('request_id')
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', attachmentId)
      .executeTakeFirstOrThrow();
    expect(attachment.request_id).toBe(id);

    const events = await t.deps.db
      .selectFrom('audit_events')
      .selectAll()
      .where('tenant_id', '=', acme.tenantId)
      .where('target_id', '=', id)
      .execute();
    expect(events).toEqual([
      expect.objectContaining({
        actor_id: sara.userId,
        action: 'request.submitted',
        target_type: 'request',
        data: { serviceType: 'contract_review', priority: 'urgent', attachmentIds: [attachmentId] },
        at: DEMO_INSTANT,
      }),
    ]);
  });

  it('snapshots the normal notice duration for a normal request', async () => {
    const { id } = await createRequest(t.deps, khalid, input());
    const request = await t.deps.db
      .selectFrom('requests')
      .select(['notice_minutes', 'requested_urgent_reason'])
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(request).toEqual({ notice_minutes: 480, requested_urgent_reason: null });
  });

  it('refuses a contract_review without an attachment, leaving no rows (FR-2.6)', async () => {
    const refusal = await expectRefusedWithNoRows(sara, input({ serviceType: 'contract_review' }));
    expect(refusal).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'attachmentIds', code: 'attachment_required' }],
    });
  });

  it('refuses a subject or description of only spaces, leaving no rows (FR-2.6)', async () => {
    const refusal = await expectRefusedWithNoRows(sara, input({ subject: '  ', description: ' ' }));
    expect(refusal.errors).toEqual([
      { field: 'subject', code: 'required' },
      { field: 'description', code: 'required' },
    ]);
  });

  it('refuses urgent without a reason, leaving no rows (FR-2.7)', async () => {
    const refusal = await expectRefusedWithNoRows(sara, input({ priority: 'urgent' }));
    expect(refusal.errors).toEqual([{ field: 'urgentReason', code: 'required_when_urgent' }]);
  });

  it('refuses a reason on a normal request, leaving no rows', async () => {
    const refusal = await expectRefusedWithNoRows(sara, input({ urgentReason: 'Just in case.' }));
    expect(refusal.errors).toEqual([{ field: 'urgentReason', code: 'invalid_value' }]);
  });

  it("refuses another user's upload at its position, leaving no rows and the file unlinked", async () => {
    const own = await upload(acme.tenantId, sara.userId);
    const khalids = await upload(acme.tenantId, khalid.userId);

    const refusal = await expectRefusedWithNoRows(
      sara,
      input({ serviceType: 'contract_review', attachmentIds: [own, khalids] }),
    );

    expect(refusal.errors).toEqual([{ field: 'attachmentIds.1', code: 'attachment_not_usable' }]);
  });

  it("refuses another tenant's upload, an upload already on a request, and an unknown ID", async () => {
    const foreign = await upload(globex.tenantId, globex.gc.id);
    const used = await upload(acme.tenantId, sara.userId);
    await createRequest(t.deps, sara, input({ attachmentIds: [used] }));

    const refusal = await expectRefusedWithNoRows(
      sara,
      input({ attachmentIds: [foreign, used, randomUUID()] }),
    );

    expect(refusal.errors).toEqual([
      { field: 'attachmentIds.0', code: 'attachment_not_usable' },
      { field: 'attachmentIds.1', code: 'attachment_not_usable' },
      { field: 'attachmentIds.2', code: 'attachment_not_usable' },
    ]);
  });

  it('gives the next number after a refusal inside the transaction, so none is skipped', async () => {
    const tenant = await makeTenant(t.deps);
    const requester = await addRequester(t.deps, tenant, 'Noura');
    const noura = actorOf(tenant.tenantId, requester.id, ['requester']);

    await expectRefusedWithNoRows(noura, input({ attachmentIds: [randomUUID()] }));
    const { id } = await createRequest(t.deps, noura, input());

    const request = await t.deps.db
      .selectFrom('requests')
      .select('reference')
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(request.reference).toBe('2026-0001');
  });

  it('lets two submissions racing for one upload link it once', async () => {
    const attachmentId = await upload(acme.tenantId, sara.userId);
    const body = input({ attachmentIds: [attachmentId] });

    const results = await Promise.allSettled([
      createRequest(t.deps, sara, body),
      createRequest(t.deps, sara, body),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected?.reason).toMatchObject({
      errors: [{ field: 'attachmentIds.0', code: 'attachment_not_usable' }],
    });
  });

  it('refuses an investigation from a requester (FR-2.5)', async () => {
    const refusal = await expectRefusedWithNoRows(sara, input({ serviceType: 'investigation' }));
    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('accepts an investigation from the GC (FR-3.3)', async () => {
    const gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
    await expect(
      createRequest(t.deps, gc, input({ serviceType: 'investigation' })),
    ).resolves.toEqual({ id: expect.any(String), reference: expect.any(String) });
  });

  it('refuses a role without request.submit', async () => {
    const admin = actorOf(acme.tenantId, acme.tenantAdmin.id, ['tenant_admin']);
    const refusal = await expectRefusedWithNoRows(admin, input());
    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('refuses a requester setting acceptNow with 403, since accepting is triage', async () => {
    const refusal = await expectRefusedWithNoRows(
      sara,
      input({ acceptNow: { handlerId: acme.handlerOne.id } }),
    );
    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });
});

describe('createRequest in a tenant with no GC', () => {
  it('answers 409 tenant_not_ready, even for a body the handler would refuse with 422, and writes nothing; works once a GC is appointed', async () => {
    const bare = await makeTenantWithoutGc(t.deps);
    const requester = await addRequester(t.deps, bare, 'Layla');
    const layla = actorOf(bare.tenantId, requester.id, ['requester']);
    const admin = actorOf(bare.tenantId, bare.tenantAdmin.id, ['tenant_admin']);

    const refusal = await expectRefusedWithNoRows(layla, input());
    expect(refusal.kind).toBe('conflict');
    expect(refusal.code).toBe('tenant_not_ready');

    // A body with field errors (urgent with no reason) still meets the 409 first.
    const invalid = await expectRefusedWithNoRows(layla, input({ priority: 'urgent' }));
    expect(invalid.code).toBe('tenant_not_ready');

    // 403 still comes before 409: a user who may not submit is told so.
    const forbidden = await expectRefusedWithNoRows(admin, input());
    expect(forbidden.code).toBe('forbidden');

    await appointGc(t.deps, admin, bare.handlerOne.id);
    const created = await createRequest(t.deps, layla, input());
    expect(created.reference).toBeTruthy();
    expect((await rowsOf(bare.tenantId)).requests).toBe(1);
  });
});

describe('createRequest racing the removal of the GC grant', () => {
  it('waits for a held deletion of the GC grant, then answers 409 tenant_not_ready and writes nothing', async () => {
    const tenant = await makeTenant(t.deps);
    const requester = await addRequester(t.deps, tenant, 'Noor');
    const noor = actorOf(tenant.tenantId, requester.id, ['requester']);
    const before = await rowsOf(tenant.tenantId);
    // The handover's delete, uncommitted: the early read of the GC still sees the grant, so only
    // the locked read inside the write can refuse, and it must queue behind the delete.
    const deletion = await heldOpen(t.deps.db, (tx) =>
      tx
        .deleteFrom('role_grants')
        .where('tenant_id', '=', tenant.tenantId)
        .where('role', '=', 'gc')
        .execute(),
    );
    const submit = createRequest(t.deps, noor, input()).then(
      () => 'accepted' as const,
      (error: unknown) => error,
    );
    expect(await blockedOrSettled(t.deps.db, 1, submit)).toBe('blocked');
    deletion.release();
    await deletion.done;

    const outcome = await submit;
    expect(outcome).toBeInstanceOf(Refusal);
    expect(outcome).toMatchObject({ kind: 'conflict', code: 'tenant_not_ready' });
    expect(await rowsOf(tenant.tenantId)).toEqual(before);
  });
});

describe('createRequest racing a GC handover', () => {
  // The real handover, held mid-way: an earlier outgoing GC's grant row is locked by a held
  // transaction, so `appointGc` already holds the old GC's grant `FOR UPDATE` and waits for that
  // row. The submit's locked read waits on the old grant; when the handover commits, that row is
  // gone and the new GC's grant was inserted after the read's snapshot, so the first read finds
  // nothing. The tenant always had a GC, so the submit must be stored, not 409.
  it('is stored, not refused tenant_not_ready, when a handover replaces the GC while it waits', async () => {
    const tenant = await makeTenant(t.deps);
    const requester = await addRequester(t.deps, tenant, 'Noor');
    const noor = actorOf(tenant.tenantId, requester.id, ['requester']);
    const newGc = await addRequester(t.deps, tenant, 'Khalid2');
    const earlier = await addRequester(t.deps, tenant, 'Zed');
    expect(tenant.gc.id < earlier.id).toBe(true);
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: tenant.tenantId,
        user_id: earlier.id,
        role: 'outgoing_gc',
        granted_at: DEMO_INSTANT,
        ends_at: new Date('2026-12-08T07:00:00Z'),
      })
      .execute();
    const admin = actorOf(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
    const holder = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from role_grants where user_id = ${earlier.id} and role = 'outgoing_gc' for update`.execute(
        tx,
      ),
    );
    const handover = appointGc(t.deps, admin, newGc.id);
    await waitForLockWaiters(t.deps.db, 1);
    const submit = createRequest(t.deps, noor, input()).then(
      (created) => created,
      (error: unknown) => error,
    );
    expect(await blockedOrSettled(t.deps.db, 2, submit)).toBe('blocked');
    holder.release();
    await holder.done;
    await handover;

    const outcome = await submit;
    expect(outcome).not.toBeInstanceOf(Refusal);
    const stored = await t.deps.db
      .selectFrom('requests')
      .select('id')
      .where('tenant_id', '=', tenant.tenantId)
      .where('requester_id', '=', requester.id)
      .execute();
    expect(stored).toHaveLength(1);
    const gcNow = await t.deps.db
      .selectFrom('role_grants')
      .select('user_id')
      .where('tenant_id', '=', tenant.tenantId)
      .where('role', '=', 'gc')
      .execute();
    expect(gcNow).toEqual([{ user_id: newGc.id }]);
  });
});
