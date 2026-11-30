import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { ServiceTypeKey } from '../core/service-types.ts';
import { acceptRequest } from './accept-request.ts';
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

const movesOf = (id: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'action', 'data', 'at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('target_id', '=', id)
    .where('action', '=', 'request.moved')
    .orderBy('id')
    .execute();

/** Runs a move expected to be refused, and checks the request and its audit trail are untouched. */
async function expectRefusedWithNoChange(actor: Actor, id: string, toStageKey: string) {
  const before = { request: await requestRow(id), moves: await movesOf(id) };
  const refusal = await moveRequestStage(t.deps, actor, id, { toStageKey }).then(
    () => expect.unreachable('the move went through'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect({ request: await requestRow(id), moves: await movesOf(id) }).toEqual(before);
  return refusal as Refusal;
}

describe('moveRequestStage', () => {
  it('moves one stage forward and writes one request.moved event with both stage keys', async () => {
    const id = await openAt('contract_review', 'in_review');
    const before = await requestRow(id);

    await moveRequestStage(t.deps, handler, id, { toStageKey: 'negotiation' });

    expect(await requestRow(id)).toEqual({ ...before, stage_key: 'negotiation' });
    expect(await movesOf(id)).toEqual([
      {
        actor_id: handler.userId,
        action: 'request.moved',
        data: { fromStageKey: 'in_review', toStageKey: 'negotiation' },
        at: expect.any(Date),
      },
    ]);
  });

  it('lets a litigation_case skip the optional Appeal, from Judgment to Enforcement', async () => {
    const id = await openAt('litigation_case', 'judgment');

    await moveRequestStage(t.deps, handler, id, { toStageKey: 'enforcement' });

    expect(await requestRow(id)).toMatchObject({ stage_key: 'enforcement' });
    expect(await movesOf(id)).toHaveLength(1);
  });

  it('lets a handler move back, from Negotiation to In review', async () => {
    const id = await openAt('contract_review', 'negotiation');

    await moveRequestStage(t.deps, handler, id, { toStageKey: 'in_review' });

    expect(await requestRow(id)).toMatchObject({ stage_key: 'in_review' });
    expect((await movesOf(id))[0]?.data).toEqual({
      fromStageKey: 'negotiation',
      toStageKey: 'in_review',
    });
  });

  it('refuses the GC, who can see the request but is not its handler, with 403, leaving no change', async () => {
    const id = await openAt('contract_review', 'in_review');

    const refusal = await expectRefusedWithNoChange(gc, id, 'negotiation');

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('refuses a closed request with 409, leaving no change', async () => {
    const id = await openAt('contract_review', 'in_review');
    await t.deps.db
      .updateTable('requests')
      .set({ state: 'closed', stage_key: 'closed', outcome: 'withdrawn', closed_at: new Date() })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', id)
      .execute();

    const refusal = await expectRefusedWithNoChange(handler, id, 'negotiation');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('refuses a request waiting for triage with 409, leaving no change', async () => {
    const id = await submit('contract_review');

    const refusal = await expectRefusedWithNoChange(gc, id, 'in_review');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('refuses a move that skips a required stage with 409, leaving no change', async () => {
    const id = await openAt('contract_review', 'assigned');

    const refusal = await expectRefusedWithNoChange(handler, id, 'negotiation');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('refuses any move out of Approval with 409, leaving no change', async () => {
    const id = await openAt('contract_review', 'approval');

    const refusal = await expectRefusedWithNoChange(handler, id, 'negotiation');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('refuses a key that is no stage of the type with 422, leaving no change', async () => {
    const id = await openAt('contract_review', 'in_review');

    const refusal = await expectRefusedWithNoChange(handler, id, 'drafting');

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'toStageKey', code: 'invalid_value' }]);
  });

  it('lets only one of two simultaneous moves to the same stage through', async () => {
    const id = await openAt('contract_review', 'in_review');

    // The gate holds the row lock while both moves start, so both are in flight together.
    // With the lock in moveRequestStage, the second queues at its SELECT ... FOR UPDATE and then
    // reads the stage the first left, so it is refused as a move to the stage it is already at.
    // Without it, both read in_review, both pass every rule, and both succeed.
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

    const outcomes = Promise.allSettled([
      moveRequestStage(t.deps, handler, id, { toStageKey: 'negotiation' }),
      moveRequestStage(t.deps, handler, id, { toStageKey: 'negotiation' }),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    openGate();
    await gate;
    const settled = await outcomes;

    expect(settled.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const rejected = settled.find((outcome) => outcome.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toMatchObject({
      kind: 'conflict',
      code: 'invalid_transition',
    });
    expect(await requestRow(id)).toMatchObject({ stage_key: 'negotiation' });
    expect(await movesOf(id)).toHaveLength(1);
  });
});
