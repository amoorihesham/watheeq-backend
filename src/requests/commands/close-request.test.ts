import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { ServiceTypeKey } from '../core/service-types.ts';
import { acceptRequest } from './accept-request.ts';
import { closeRequest } from './close-request.ts';
import { createRequest } from './create-request.ts';
import { editRequestInTriage } from './edit-request-in-triage.ts';
import { moveRequestStage } from './move-request-stage.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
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
  acme = await makeTenant(t.deps);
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
    .where('action', '=', 'request.closed')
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

const everythingAbout = async (id: string) => ({
  request: await requestRow(id),
  events: await eventsOf(id),
  emails: await emailsOf(id),
});

/** Runs a close expected to be refused, and checks the request, audit trail, and outbox are untouched. */
async function expectRefusedWithNoChange(
  actor: Actor,
  id: string,
  outcome: 'completed' | 'withdrawn',
) {
  const before = await everythingAbout(id);
  const refusal = await closeRequest(t.deps, actor, id, { outcome }).then(
    () => expect.unreachable('the close went through'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(await everythingAbout(id)).toEqual(before);
  return refusal as Refusal;
}

describe('closeRequest', () => {
  it('closes a litigation_case completed from Enforcement, with one event and one email to the requester', async () => {
    const id = await openAt('litigation_case', 'enforcement');
    const before = await requestRow(id);

    await closeRequest(t.deps, handler, id, { outcome: 'completed' });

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
        actor_id: handler.userId,
        action: 'request.closed',
        data: { outcome: 'completed' },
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

  it('closes withdrawn from an open stage, with the outcome in the event and the email queued', async () => {
    const id = await openAt('contract_review', 'negotiation');

    await closeRequest(t.deps, handler, id, { outcome: 'withdrawn' });

    expect(await requestRow(id)).toMatchObject({
      state: 'closed',
      stage_key: 'closed',
      outcome: 'withdrawn',
    });
    expect((await eventsOf(id))[0]?.data).toEqual({ outcome: 'withdrawn' });
    expect(await emailsOf(id)).toHaveLength(1);
  });

  it('refuses completed on a litigation_case from Judgment with 409, leaving no change', async () => {
    const id = await openAt('litigation_case', 'judgment');

    const refusal = await expectRefusedWithNoChange(handler, id, 'completed');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it.each(['assigned', 'in_review', 'negotiation', 'approval'])(
    'refuses completed on a contract_review at %s with 409, leaving no change',
    async (stageKey) => {
      const id = await openAt('contract_review', stageKey);

      const refusal = await expectRefusedWithNoChange(handler, id, 'completed');

      expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
    },
  );

  it('refuses the GC, who can see the request but is not its handler, with 403, leaving no change', async () => {
    const id = await openAt('litigation_case', 'enforcement');

    const refusal = await expectRefusedWithNoChange(gc, id, 'completed');

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('refuses an already closed request with 409, leaving no change', async () => {
    const id = await openAt('litigation_case', 'enforcement');
    await closeRequest(t.deps, handler, id, { outcome: 'completed' });

    const refusal = await expectRefusedWithNoChange(handler, id, 'withdrawn');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('refuses a request waiting for triage with 409, leaving no change', async () => {
    const id = await submit('litigation_case');

    const refusal = await expectRefusedWithNoChange(gc, id, 'withdrawn');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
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

  it('lets only one of two simultaneous closes through', async () => {
    const id = await openAt('litigation_case', 'enforcement');

    // With the lock in closeRequest, the second queues at its SELECT ... FOR UPDATE and then
    // reads a closed request, so it is refused. Without it, both read an open request and both
    // close it: two audit events and two emails.
    const settled = await raceUnderLock(id, () => [
      closeRequest(t.deps, handler, id, { outcome: 'completed' }),
      closeRequest(t.deps, handler, id, { outcome: 'withdrawn' }),
    ]);

    expect(settled.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const rejected = settled.find((outcome) => outcome.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toMatchObject({
      kind: 'conflict',
      code: 'invalid_transition',
    });
    expect(await eventsOf(id)).toHaveLength(1);
    expect(await emailsOf(id)).toHaveLength(1);
    expect(await requestRow(id)).toMatchObject({ state: 'closed' });
  });

  it('lets only one of a close and a move at once through', async () => {
    const id = await openAt('litigation_case', 'enforcement');

    const settled = await raceUnderLock(id, () => [
      closeRequest(t.deps, handler, id, { outcome: 'completed' }),
      moveRequestStage(t.deps, handler, id, { toStageKey: 'judgment' }),
    ]);

    expect(settled.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const row = await requestRow(id);
    const closed = (await eventsOf(id)).length;
    // Whichever ran first wins: a close ends the request, so the move is refused; a move leaves
    // Enforcement, so a `completed` close is refused. Never both.
    expect(row.state === 'closed' ? closed === 1 : closed === 0).toBe(true);
  });
});
