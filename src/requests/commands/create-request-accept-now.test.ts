import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import {
  blockedOrSettled,
  heldOpen,
  waitForLockWaiters,
} from '../../../test/support/lock-waiters.ts';
import { deleteSectionHeldOpen, seedSection } from '../../../test/support/sections.ts';
import { addRequester, addUser, makeTenant } from '../../../test/support/tenant.ts';
import { insertAttachment } from '../../attachments/queries.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { appointGc } from '../../users/commands/appoint-gc.ts';
import { removeRole } from '../../users/commands/remove-role.ts';
import { getRequestDetail } from '../request-detail.ts';
import { acceptRequest } from './accept-request.ts';
import { type CreateRequestInput, createRequest } from './create-request.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let other: Tenant;
let gc: Actor;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

beforeAll(async () => {
  acme = await makeTenant(t.deps, { domain: `accept-now-${randomUUID()}.sa` });
  other = await makeTenant(t.deps, { domain: `other-${randomUUID()}.sa` });
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
});

/** A requester account of Acme that can be logged for. */
const newRequester = () => addRequester(t.deps, acme, `Khalid${randomUUID().slice(0, 6)}`);

const logAndAccept = (
  email: string,
  handlerId: string | null,
  overrides: Partial<CreateRequestInput> = {},
): CreateRequestInput => ({
  serviceType: 'legal_opinion',
  priority: 'normal',
  urgentReason: null,
  subject: 'Lease renewal',
  description: 'The landlord called with revised terms.',
  attachmentIds: [],
  onBehalfOf: { email, name: 'Khalid Al-Harbi', channel: 'call' },
  acceptNow: handlerId === null ? null : { handlerId },
  ...overrides,
});

const requestRow = (id: string) =>
  t.deps.db
    .selectFrom('requests')
    .selectAll()
    .where('tenant_id', '=', acme.tenantId)
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const eventsOf = (id: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'action', 'data', 'at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('target_id', '=', id)
    .orderBy('at')
    .orderBy('id')
    .execute();

const notificationsOf = (id: string) =>
  t.deps.db
    .selectFrom('notifications')
    .select(['user_id', 'kind', 'created_at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .execute();

const emailsOf = (id: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['user_id', 'template', 'link_path'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .execute();

async function countRows() {
  const count = async (
    table:
      | 'requests'
      | 'audit_events'
      | 'notifications'
      | 'outbox_emails'
      | 'users'
      | 'role_grants'
      | 'invitations'
      | 'request_counters',
  ) =>
    Number(
      (
        await t.deps.db
          .selectFrom(table)
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('tenant_id', '=', acme.tenantId)
          .executeTakeFirstOrThrow()
      ).n,
    );
  return {
    requests: await count('requests'),
    events: await count('audit_events'),
    notifications: await count('notifications'),
    emails: await count('outbox_emails'),
    users: await count('users'),
    roleGrants: await count('role_grants'),
    invitations: await count('invitations'),
    counters: await count('request_counters'),
  };
}

async function expectRefusedWithNoRows(actor: Actor, body: CreateRequestInput) {
  const before = await countRows();
  const refusal = await createRequest(t.deps, actor, body).then(
    () => expect.unreachable('the create went through'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(await countRows()).toEqual(before);
  return refusal as Refusal;
}

describe('createRequest with acceptNow', () => {
  it('stores the request open at assigned, with the handler, the SLA copy, and the notice ended at the submit instant', async () => {
    const khalid = await newRequester();

    const { id } = await createRequest(t.deps, gc, logAndAccept(khalid.email, acme.handlerOne.id));

    expect(await requestRow(id)).toMatchObject({
      requester_id: khalid.id,
      logged_by: gc.userId,
      state: 'open',
      stage_key: 'assigned',
      handler_id: acme.handlerOne.id,
      submitted_at: DEMO_INSTANT,
      accepted_at: DEMO_INSTANT,
      sla_minutes: 5400,
    });
    const detail = await getRequestDetail(t.deps, gc, id);
    expect(detail.clock).toMatchObject({ kind: 'sla' });
  });

  it('writes request.logged then request.accepted at one instant', async () => {
    const khalid = await newRequester();

    const { id } = await createRequest(t.deps, gc, logAndAccept(khalid.email, acme.handlerOne.id));

    expect(await eventsOf(id)).toEqual([
      expect.objectContaining({ action: 'request.logged', actor_id: gc.userId, at: DEMO_INSTANT }),
      {
        actor_id: gc.userId,
        action: 'request.accepted',
        data: { handlerId: acme.handlerOne.id, slaMinutes: 5400 },
        at: DEMO_INSTANT,
      },
    ]);
  });

  it('gives the handler an assigned notification', async () => {
    const khalid = await newRequester();

    const { id } = await createRequest(t.deps, gc, logAndAccept(khalid.email, acme.handlerOne.id));

    expect(await notificationsOf(id)).toEqual([
      { user_id: acme.handlerOne.id, kind: 'assigned', created_at: DEMO_INSTANT },
    ]);
  });

  it('gives the requester one request_logged email and no request_accepted', async () => {
    const khalid = await newRequester();

    const { id } = await createRequest(t.deps, gc, logAndAccept(khalid.email, acme.handlerOne.id));

    expect(await emailsOf(id)).toEqual([
      { user_id: khalid.id, template: 'request_logged', link_path: `/requests/${id}` },
    ]);
  });

  it('gives a normal contract_review the deadline of a separate accept at the same instant: 2026-11-15T07:00:00.000Z', async () => {
    const khalid = await newRequester();
    const upload = () =>
      insertAttachment(t.deps.db, {
        tenantId: acme.tenantId,
        uploadedBy: gc.userId,
        filename: 'lease.pdf',
        contentType: 'application/pdf',
        sizeBytes: 2048,
        storageKey: randomUUID(),
        uploadedAt: new Date('2026-11-08T06:55:00Z'),
      });
    const contractReview = async (handlerId: string | null) =>
      createRequest(
        t.deps,
        gc,
        logAndAccept(khalid.email, handlerId, {
          serviceType: 'contract_review',
          attachmentIds: [(await upload()).id],
        }),
      );

    const together = await contractReview(acme.handlerOne.id);
    const apart = await contractReview(null);
    await acceptRequest(t.deps, gc, apart.id, { handlerId: acme.handlerOne.id });

    const a = await getRequestDetail(t.deps, gc, together.id);
    const b = await getRequestDetail(t.deps, gc, apart.id);
    expect(a.clock?.deadlineAt).toBe('2026-11-15T07:00:00.000Z');
    expect(b.clock?.deadlineAt).toBe(a.clock?.deadlineAt);
  });
});

describe('createRequest with acceptNow: refusals leave no rows', () => {
  it('refuses a handler with 403', async () => {
    const khalid = await newRequester();
    const row = await addUser(t.deps, acme, `Logger${randomUUID().slice(0, 8)}`, 'handler');
    const handler = actorOf(acme.tenantId, row.id, ['handler']);

    const refusal = await expectRefusedWithNoRows(
      handler,
      logAndAccept(khalid.email, acme.handlerOne.id),
    );

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('refuses a section manager with 403', async () => {
    const khalid = await newRequester();
    const row = await addUser(
      t.deps,
      acme,
      `Manager${randomUUID().slice(0, 8)}`,
      'section_manager',
    );
    const manager = actorOf(acme.tenantId, row.id, ['section_manager']);

    const refusal = await expectRefusedWithNoRows(
      manager,
      logAndAccept(khalid.email, acme.handlerOne.id),
    );

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('refuses acceptNow without onBehalfOf with 422 invalid_value on acceptNow', async () => {
    const refusal = await expectRefusedWithNoRows(
      gc,
      logAndAccept('unused@example.sa', acme.handlerOne.id, { onBehalfOf: null }),
    );

    expect(refusal).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'acceptNow', code: 'invalid_value' }],
    });
  });

  it.each([
    ['an unknown user', () => randomUUID()],
    ['a user who may not work requests', async () => (await newRequester()).id],
    ['a user of another tenant', async () => other.handlerOne.id],
  ])(
    'refuses %s as handler with 422 handler_not_eligible on acceptNow.handlerId',
    async (_name, pick) => {
      const khalid = await newRequester();
      const handlerId = await pick();

      const refusal = await expectRefusedWithNoRows(gc, logAndAccept(khalid.email, handlerId));

      expect(refusal).toMatchObject({
        kind: 'invalid',
        errors: [{ field: 'acceptNow.handlerId', code: 'handler_not_eligible' }],
      });
    },
  );

  it('rolls back the prepared account and its role grant when a new address meets an ineligible handler', async () => {
    const email = `fresh-${randomUUID()}@${acme.domain}`;

    const refusal = await expectRefusedWithNoRows(gc, logAndAccept(email, randomUUID()));

    expect(refusal).toMatchObject({
      errors: [{ field: 'acceptNow.handlerId', code: 'handler_not_eligible' }],
    });
    const users = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .execute();
    expect(users).toEqual([]);
  });

  it('refuses the requester as handler with 422 handler_not_eligible', async () => {
    const lawyer = await addUser(t.deps, acme, `Lawyer${randomUUID().slice(0, 8)}`, 'handler');

    const refusal = await expectRefusedWithNoRows(gc, logAndAccept(lawyer.email, lawyer.id));

    expect(refusal).toMatchObject({
      kind: 'invalid',
      errors: [{ field: 'acceptNow.handlerId', code: 'handler_not_eligible' }],
    });
  });
});

describe('log-and-accept racing the removal of the handler role (findAssignableUser FOR SHARE, shared on purpose)', () => {
  it('moves the new request on to the GC, never leaving it with a user who lost the role', async () => {
    const khalid = await newRequester();
    const sara = await addUser(t.deps, acme, `Sara${randomUUID().slice(0, 6)}`, 'handler');

    // A first logging makes the year's reference counter row, which the next one will wait for.
    await createRequest(t.deps, gc, logAndAccept(khalid.email, null));

    // The logging is held at its reference counter, after its eligibility read, by a lock on the
    // tenant's counter row. Without the FOR SHARE the removal then runs past it, finds no work,
    // and commits; the logging commits an open request held by Sara without the role.
    const counter = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('request_counters')
        .select('last_number')
        .where('tenant_id', '=', acme.tenantId)
        .forUpdate()
        .execute(),
    );
    const logging = Promise.allSettled([
      createRequest(t.deps, gc, logAndAccept(khalid.email, sara.id)),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    const removal = Promise.allSettled([
      removeRole(
        t.deps,
        actorOf(acme.tenantId, acme.tenantAdmin.id, ['tenant_admin']),
        sara.id,
        'handler',
      ),
    ]);
    await blockedOrSettled(t.deps.db, 2, removal);
    counter.release();
    await counter.done;
    const [logged] = await logging;
    const [removed] = await removal;

    expect(removed?.status).toBe('fulfilled');
    expect(logged?.status).toBe('fulfilled');
    const id = logged?.status === 'fulfilled' ? logged.value.id : '';
    expect(await requestRow(id)).toMatchObject({ state: 'open', handler_id: acme.gc.id });
  });
});

describe('createRequest with acceptNow, the section stamp (Q3)', () => {
  const stampOf = async (id: string) => (await requestRow(id)).section_id;

  it('stamps the handler section; a section-less handler gets none', async () => {
    const omar = await addUser(t.deps, acme, 'LogStampOmar', 'handler');
    const commercial = await seedSection(t.deps, acme.tenantId, 'Log commercial', {
      handlerIds: [omar.id],
    });
    const khalid = await newRequester();

    const stamped = await createRequest(t.deps, gc, logAndAccept(khalid.email, omar.id));
    const plain = await createRequest(t.deps, gc, logAndAccept(khalid.email, acme.handlerTwo.id));

    expect(await stampOf(stamped.id)).toBe(commercial);
    expect(await stampOf(plain.id)).toBeNull();
  });

  it('stamps nothing on an investigation logged and accepted at once', async () => {
    const omar = await addUser(t.deps, acme, 'LogStampInv', 'handler');
    await seedSection(t.deps, acme.tenantId, 'Log investigation', { handlerIds: [omar.id] });
    const khalid = await newRequester();

    const { id } = await createRequest(
      t.deps,
      gc,
      logAndAccept(khalid.email, omar.id, { serviceType: 'investigation' }),
    );

    expect(await requestRow(id)).toMatchObject({ state: 'open', section_id: null });
  });

  // Guard: the `FOR KEY SHARE` of `findSectionStampFor`, as createRequest calls it for acceptNow.
  it('ends with a null stamp, never a 500, when the section is deleted at the same instant', async () => {
    const omar = await addUser(t.deps, acme, 'LogStampRacer', 'handler');
    const doomed = await seedSection(t.deps, acme.tenantId, 'Doomed log stamp', {
      handlerIds: [omar.id],
    });
    const khalid = await newRequester();
    const deleting = await deleteSectionHeldOpen(t.deps, acme.tenantId, doomed);

    const logging = createRequest(t.deps, gc, logAndAccept(khalid.email, omar.id));
    await waitForLockWaiters(t.deps.db, 1);
    deleting.release();
    await deleting.done;
    const { id } = await logging;

    expect(await requestRow(id)).toMatchObject({ state: 'open', section_id: null });
  });
});

describe('createRequest with acceptNow racing the GC handover', () => {
  // The real `appointGc`, held after it locked the user rows (the old GC's and the appointee's, in
  // ID order) and before it takes the grant: the appointee's row is held by another transaction,
  // so it waits there. The log-and-accept names the old GC as handler, so it waits on the old GC's
  // row. When the hold ends, the handover takes the grant `FOR UPDATE`; a createRequest that had
  // taken its grant lock before reading the handler would hold the share and wait on the row the
  // handover holds, a circle ending in 40P01.
  it('a log-and-accept naming the old GC as handler ends without 40P01 while a real handover runs (users, then the grant)', async () => {
    const tenant = await makeTenant(t.deps, { domain: `handover-race-${randomUUID()}.sa` });
    const requester = await addRequester(t.deps, tenant, 'Layan');
    const logger = actorOf(tenant.tenantId, tenant.tenantAdmin.id, ['gc']);
    const admin = actorOf(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
    const oldGc = tenant.gc.id;
    const newGc = await addRequester(t.deps, tenant, 'Khalid3');
    expect(oldGc < newGc.id).toBe(true);

    const holder = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from users where id = ${newGc.id} for no key update`.execute(tx),
    );
    const handover = appointGc(t.deps, admin, newGc.id).then(
      () => null,
      (error: unknown) => error,
    );
    await waitForLockWaiters(t.deps.db, 1);

    const logging = createRequest(t.deps, logger, logAndAccept(requester.email, oldGc)).then(
      () => 'accepted' as const,
      (error: unknown) => error,
    );
    // The logging waits on the old GC's user row (the eligibility read), not yet holding the grant.
    expect(await blockedOrSettled(t.deps.db, 2, logging)).toBe('blocked');
    holder.release();
    await holder.done;

    // A deadlock would abort one side with 40P01 (a lock wait that never ends fails the test).
    const outcome = await logging;
    expect(await handover).toBeNull();
    expect(outcome).not.toMatchObject({ code: '40P01' });
    expect(outcome).toBeInstanceOf(Refusal);
  });
});
