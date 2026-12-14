import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import {
  type ApprovalFixture,
  makeApprovalFixture,
} from '../../../test/support/section-approval.ts';
import { seedSection } from '../../../test/support/sections.ts';
import { addRequester, makeTenantWithoutSection } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { ServiceTypeKey } from '../core/service-types.ts';
import { acceptRequest } from './accept-request.ts';
import { approveRequest } from './approve-request.ts';
import { closeRequest } from './close-request.ts';
import { createRequest } from './create-request.ts';
import { editRequestInTriage } from './edit-request-in-triage.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let acme: Tenant;
let gc: Actor;
let handler: Actor;
let sara: Actor;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

beforeAll(async () => {
  acme = await makeTenantWithoutSection(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
  handler = actorOf(acme.tenantId, acme.handlerOne.id, ['handler']);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
});

/** Sara's request, waiting for triage. Triage may confirm another type, so the type is a parameter. */
async function submit(serviceType: ServiceTypeKey) {
  const { id } = await createRequest(t.deps, sara, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Overtime policy for Ramadan',
    description: 'Does the new overtime policy comply with the labour law?',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  });
  if (serviceType !== 'legal_opinion')
    await editRequestInTriage(t.deps, gc, id, {
      serviceType,
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
    });
  return id;
}

/** An open request of the type, assigned to `handler`, put straight at `stageKey`. */
async function openAt(serviceType: ServiceTypeKey, stageKey: string) {
  const id = await submit(serviceType);
  await acceptRequest(t.deps, gc, id, { handlerId: handler.userId });
  await t.deps.db
    .updateTable('requests')
    .set({ stage_key: stageKey })
    .where('tenant_id', '=', acme.tenantId)
    .where('id', '=', id)
    .execute();
  return id;
}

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
    .where('action', 'in', ['request.approved', 'request.closed'])
    .orderBy('id')
    .execute();

const emailsOf = (id: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['user_id', 'template', 'link_path', 'created_at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .where('template', '=', 'request_closed')
    .orderBy('id')
    .execute();

/** Handler one's authority is only `request.approve`: what a section manager holds (Q2). */
const sectionManager = (): Actor => actorOf(acme.tenantId, acme.handlerOne.id, ['section_manager']);

const everythingAbout = async (id: string) => ({
  request: await requestRow(id),
  events: await eventsOf(id),
  emails: await emailsOf(id),
});

/** Runs an approve expected to be refused, and checks the request, audit trail, and outbox are untouched. */
async function expectRefusedWithNoChange(actor: Actor, id: string) {
  const before = await everythingAbout(id);
  const refusal = await approveRequest(t.deps, actor, id).then(
    () => expect.unreachable('the approve went through'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(await everythingAbout(id)).toEqual(before);
  return refusal as Refusal;
}

describe('approveRequest', () => {
  it('closes a contract_review completed from Approval, with one approved event and one email to the requester', async () => {
    const id = await openAt('contract_review', 'approval');
    const before = await requestRow(id);

    await approveRequest(t.deps, gc, id);

    const after = await requestRow(id);
    expect(after).toEqual({
      ...before,
      state: 'closed',
      stage_key: 'closed',
      outcome: 'completed',
      closed_at: expect.any(Date),
    });
    expect(await eventsOf(id)).toEqual([
      {
        actor_id: gc.userId,
        action: 'request.approved',
        data: { selfApproval: false },
        at: after.closed_at,
      },
    ]);
    expect(await emailsOf(id)).toEqual([
      {
        user_id: sara.userId,
        template: 'request_closed',
        link_path: `/requests/${id}`,
        created_at: after.closed_at,
      },
    ]);
  });

  it('records selfApproval true when the GC is also the handler (FR-5.11), and still approves', async () => {
    const id = await submit('contract_review');
    await acceptRequest(t.deps, gc, id, { handlerId: gc.userId });
    await t.deps.db
      .updateTable('requests')
      .set({ stage_key: 'approval' })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', id)
      .execute();

    await approveRequest(t.deps, gc, id);

    expect(await requestRow(id)).toMatchObject({ state: 'closed', outcome: 'completed' });
    expect(await eventsOf(id)).toMatchObject([
      { actor_id: gc.userId, action: 'request.approved', data: { selfApproval: true } },
    ]);
  });

  it('records selfApproval true when the GC is the requester and another user handles it (FR-5.11)', async () => {
    const { id } = await createRequest(t.deps, gc, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Our own vendor agreement',
      description: 'The GC files this request themselves.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    await acceptRequest(t.deps, gc, id, { handlerId: handler.userId });
    await t.deps.db
      .updateTable('requests')
      .set({ stage_key: 'approval' })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', id)
      .execute();

    await approveRequest(t.deps, gc, id);

    expect(await requestRow(id)).toMatchObject({ state: 'closed', outcome: 'completed' });
    expect(await eventsOf(id)).toMatchObject([
      { actor_id: gc.userId, action: 'request.approved', data: { selfApproval: true } },
    ]);
  });

  it('refuses a section manager, who holds request.approve but not approve_any, with 403, leaving no change', async () => {
    const id = await openAt('contract_review', 'approval');

    const refusal = await expectRefusedWithNoChange(sectionManager(), id);

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('refuses the assigned handler with 403, leaving no change', async () => {
    const id = await openAt('contract_review', 'approval');

    const refusal = await expectRefusedWithNoChange(handler, id);

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('refuses the requester of the request with 403, leaving no change', async () => {
    const id = await openAt('contract_review', 'approval');

    const refusal = await expectRefusedWithNoChange(sara, id);

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('refuses the outgoing GC, who reads everything and approves nothing (FR-8.9), with 403, leaving no change', async () => {
    const id = await openAt('contract_review', 'approval');
    const outgoing = actorOf(acme.tenantId, acme.handlerTwo.id, ['outgoing_gc']);

    const refusal = await expectRefusedWithNoChange(outgoing, id);

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('refuses a request that is not in Approval with 409 not_in_approval, leaving no change', async () => {
    const id = await openAt('contract_review', 'negotiation');

    const refusal = await expectRefusedWithNoChange(gc, id);

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'not_in_approval' });
  });

  it.each([
    ['the requester', () => sara],
    ['a section manager', sectionManager],
    ['the assigned handler', () => handler],
  ])(
    'tells %s 409, not 403, when the request is not in Approval (404, 409, 403 order)',
    async (_who, actorFor) => {
      const id = await openAt('contract_review', 'negotiation');

      const refusal = await expectRefusedWithNoChange(actorFor(), id);

      expect(refusal).toMatchObject({ kind: 'conflict', code: 'not_in_approval' });
    },
  );

  it('refuses an already closed request with 409 not_in_approval, leaving no change', async () => {
    const id = await openAt('contract_review', 'approval');
    await closeRequest(t.deps, handler, id, { outcome: 'withdrawn' });

    const refusal = await expectRefusedWithNoChange(gc, id);

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'not_in_approval' });
  });

  it('refuses a request waiting for triage with 409 not_in_approval, leaving no change', async () => {
    const id = await submit('contract_review');

    const refusal = await expectRefusedWithNoChange(gc, id);

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'not_in_approval' });
  });

  it("refuses another tenant's GC with 404, leaving no change", async () => {
    const id = await openAt('contract_review', 'approval');
    const other = await makeTenantWithoutSection(t.deps);
    const stranger = actorOf(other.tenantId, other.gc.id, ['gc']);

    const refusal = await expectRefusedWithNoChange(stranger, id);

    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
  });

  /** Holds the row lock while `start` launches the calls, so both are in flight together. */
  async function raceUnderLock(id: string, start: () => Promise<unknown>[]) {
    let rowLocked = () => {};
    const locked = new Promise<void>((resolve) => {
      rowLocked = resolve;
    });
    let openGate = () => {};
    const gateOpened = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const gate = t.deps.db.transaction().execute(async (tx) => {
      await tx
        .selectFrom('requests')
        .select('id')
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .execute();
      rowLocked();
      await gateOpened;
    });
    await locked;
    const outcomes = Promise.allSettled(start());
    await waitForLockWaiters(t.deps.db, 2);
    openGate();
    await gate;
    return outcomes;
  }

  it('lets only one of two simultaneous approves through', async () => {
    const id = await openAt('contract_review', 'approval');

    // With the lock in approveRequest, the second queues at its SELECT ... FOR UPDATE and then
    // reads a closed request, so it is refused. Without it, both read a request in Approval and
    // both approve it: two audit events and two emails.
    const settled = await raceUnderLock(id, () => [
      approveRequest(t.deps, gc, id),
      approveRequest(t.deps, gc, id),
    ]);

    expect(settled.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const rejected = settled.find((outcome) => outcome.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toMatchObject({
      kind: 'conflict',
      code: 'not_in_approval',
    });
    expect(await eventsOf(id)).toHaveLength(1);
    expect(await emailsOf(id)).toHaveLength(1);
    expect(await requestRow(id)).toMatchObject({ state: 'closed' });
  });
});

describe('approveRequest on the section path (FR-5.9 to FR-5.11)', () => {
  let s: ApprovalFixture;
  beforeAll(async () => {
    s = await makeApprovalFixture(t.deps);
  });

  const stateOf = async (id: string, f: ApprovalFixture = s) => {
    const row = await f.requestRow(id);
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select(['actor_id', 'action', 'data'])
      .where('tenant_id', '=', f.tenantId)
      .where('target_id', '=', id)
      .orderBy('id')
      .execute();
    return { stage: row.stage_key, state: row.state, events };
  };

  async function refusedWithNoChange(actor: Actor, id: string, f: ApprovalFixture = s) {
    const before = await stateOf(id, f);
    const refusal = await approveRequest(t.deps, actor, id).then(
      () => expect.unreachable('the call went through'),
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(Refusal);
    expect(await stateOf(id, f)).toEqual(before);
    return refusal as Refusal;
  }

  it('lets the manager of the stamped section approve a request, as themselves', async () => {
    const id = await s.openAt('contract_review', 'approval', s.omar);
    expect(await s.requestRow(id)).toMatchObject({ handler_id: s.omar.userId });

    await approveRequest(t.deps, s.mona, id);

    const after = await stateOf(id);
    expect(after).toMatchObject({ state: 'closed' });
    expect(after.events).toContainEqual(
      expect.objectContaining({ actor_id: s.mona.userId, action: 'request.approved' }),
    );
  });

  it("answers 404 to a manager for another section's request", async () => {
    const id = await s.openAt('contract_review', 'approval', s.ivan);
    const refusal = await refusedWithNoChange(s.mona, id);
    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
  });

  it('answers 404 to a manager for an investigation of their section and lets the GC through (FR-5.10)', async () => {
    const id = await s.openAt('investigation', 'approval', s.omar);
    expect((await s.requestRow(id)).section_id).toBeNull();

    const refusal = await refusedWithNoChange(s.mona, id);
    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });

    await approveRequest(t.deps, s.gc, id);
    expect(await stateOf(id)).toMatchObject({ state: 'closed' });
  });

  it('answers 409 self_approval to a manager on a request they handle, and the GC then goes through', async () => {
    const id = await s.openAt('contract_review', 'approval', s.mona);
    expect((await s.requestRow(id)).section_id).not.toBeNull();

    const refusal = await refusedWithNoChange(s.mona, id);
    expect(refusal).toMatchObject({ kind: 'conflict', code: 'self_approval' });

    await approveRequest(t.deps, s.gc, id);
    expect(await stateOf(id)).toMatchObject({ state: 'closed' });
  });

  it('answers 409 self_approval to a manager on a request they filed, and the GC then goes through', async () => {
    const id = await s.openAt('contract_review', 'approval', s.omar, s.mona);

    const refusal = await refusedWithNoChange(s.mona, id);
    expect(refusal).toMatchObject({ kind: 'conflict', code: 'self_approval' });

    await approveRequest(t.deps, s.gc, id);
    expect(await stateOf(id)).toMatchObject({ state: 'closed' });
  });

  it('answers 403 before self_approval to a section manager of no section on a request they handle', async () => {
    const id = await s.openAt('contract_review', 'approval', s.zed);
    expect((await s.requestRow(id)).section_id).toBeNull();

    const refusal = await refusedWithNoChange(s.zed, id);
    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('leaves a request with no stamp to the GC: the manager cannot see it, the GC goes through', async () => {
    const id = await s.openAt('contract_review', 'approval', s.hana);
    expect((await s.requestRow(id)).section_id).toBeNull();

    const refusal = await refusedWithNoChange(s.mona, id);
    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });

    await approveRequest(t.deps, s.gc, id);
    expect(await stateOf(id)).toMatchObject({ state: 'closed' });
  });

  it('leaves a request of a managerless section to the GC', async () => {
    const empty = await seedSection(t.deps, s.tenantId, 'Empty', {});
    const id = await s.openAt('contract_review', 'approval', s.hana);
    await t.deps.db
      .updateTable('requests')
      .set({ section_id: empty })
      .where('tenant_id', '=', s.tenantId)
      .where('id', '=', id)
      .execute();

    for (const manager of [s.mona, s.lina]) {
      const refusal = await refusedWithNoChange(manager, id);
      expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
    }
    await approveRequest(t.deps, s.gc, id);
    expect(await stateOf(id)).toMatchObject({ state: 'closed' });
  });

  it('refuses the old manager and allows the new one once a manager change has committed', async () => {
    const local = await makeApprovalFixture(t.deps);
    const id = await local.openAt('contract_review', 'approval', local.omar);
    await local.replaceCommercialManager();

    const refusal = await refusedWithNoChange(local.mona, id, local);
    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });

    await approveRequest(t.deps, local.nadia, id);
    expect(await stateOf(id, local)).toMatchObject({ state: 'closed' });
  });
});
