import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { acceptRequest } from './accept-request.ts';
import { closeRequest } from './close-request.ts';
import { createRequest } from './create-request.ts';
import { moveRequestStage } from './move-request-stage.ts';
import { rejectRequest } from './reject-request.ts';
import { withdrawRequest } from './withdraw-request.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let gc: Actor;
let handler: Actor;
let sara: Actor;
let omar: Actor;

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
  const omarRow = await addRequester(t.deps, acme, 'Omar');
  omar = actorOf(acme.tenantId, omarRow.id, ['requester']);
});

/** Sara's legal_opinion, waiting for triage. */
const submit = () =>
  createRequest(t.deps, sara, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Overtime policy for Ramadan',
    description: 'Does the new overtime policy comply with the labour law?',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  }).then(({ id }) => id);

/** Sara's request, accepted for `handler`, put straight at `stageKey`. */
async function openAt(stageKey: string) {
  const id = await submit();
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
    .where('action', '=', 'request.withdrawn')
    .orderBy('id')
    .execute();

const outboxOf = (id: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['user_id', 'template'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .orderBy('id')
    .execute();

const everythingAbout = async (id: string) => ({
  request: await requestRow(id),
  events: await eventsOf(id),
  outbox: await outboxOf(id),
});

/** Runs a withdraw expected to be refused, and checks the request, audit trail, and outbox are untouched. */
async function expectRefusedWithNoChange(actor: Actor, id: string) {
  const before = await everythingAbout(id);
  const refusal = await withdrawRequest(t.deps, actor, id).then(
    () => expect.unreachable('the withdraw went through'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(await everythingAbout(id)).toEqual(before);
  return refusal as Refusal;
}

describe('withdrawRequest', () => {
  it('withdraws from triage: closed, never accepted, one event, no outbox row', async () => {
    const id = await submit();
    const before = await requestRow(id);
    const outboxBefore = await outboxOf(id);

    await withdrawRequest(t.deps, sara, id);

    const after = await requestRow(id);
    expect(after).toEqual({
      ...before,
      state: 'closed',
      stage_key: 'closed',
      outcome: 'withdrawn',
      closed_at: expect.any(Date),
    });
    expect(after.accepted_at).toBeNull();
    expect(after.handler_id).toBeNull();
    expect(await eventsOf(id)).toEqual([
      { actor_id: sara.userId, action: 'request.withdrawn', data: {}, at: after.closed_at },
    ]);
    expect(await outboxOf(id)).toEqual(outboxBefore);
  });

  it('withdraws from an open stage, keeping the handler and acceptance, and queues no email', async () => {
    const id = await openAt('drafting');
    const before = await requestRow(id);
    const outboxBefore = await outboxOf(id);

    await withdrawRequest(t.deps, sara, id);

    expect(await requestRow(id)).toEqual({
      ...before,
      state: 'closed',
      stage_key: 'closed',
      outcome: 'withdrawn',
      closed_at: expect.any(Date),
    });
    expect(await eventsOf(id)).toHaveLength(1);
    expect(await outboxOf(id)).toEqual(outboxBefore);
  });

  it('refuses the handler, who can see the request but did not submit it, with 403, leaving no change', async () => {
    const id = await openAt('assigned');

    const refusal = await expectRefusedWithNoChange(handler, id);

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('refuses the GC on a request in triage that is not theirs with 403, leaving no change', async () => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(gc, id);

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it("answers 404 to another requester, who cannot see Sara's request, leaving no change", async () => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(omar, id);

    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
  });

  it('refuses an already withdrawn request with 409, leaving no change', async () => {
    const id = await openAt('assigned');
    await withdrawRequest(t.deps, sara, id);

    const refusal = await expectRefusedWithNoChange(sara, id);

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('refuses a request closed by its handler with 409, leaving no change', async () => {
    const id = await openAt('assigned');
    await closeRequest(t.deps, handler, id, { outcome: 'withdrawn' });

    const refusal = await expectRefusedWithNoChange(sara, id);

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('refuses a rejected request with 409, leaving no change', async () => {
    const id = await submit();
    await rejectRequest(t.deps, gc, id, { reason: 'Out of scope for the legal team' });

    const refusal = await expectRefusedWithNoChange(sara, id);

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('lets only one of two simultaneous withdraws through', async () => {
    const id = await openAt('assigned');

    // Hold the row lock so both withdraws are in flight before either runs. With the lock in
    // withdrawRequest, the second queues at its SELECT ... FOR UPDATE and then reads a closed
    // request, so it is refused. Without it, both read an open request and both succeed: two
    // audit events.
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
      withdrawRequest(t.deps, sara, id),
      withdrawRequest(t.deps, sara, id),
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
    expect(await eventsOf(id)).toHaveLength(1);
    expect(await requestRow(id)).toMatchObject({ state: 'closed', outcome: 'withdrawn' });
  });

  it('leaves a final state that one ordering of a simultaneous withdraw and move explains', async () => {
    const id = await openAt('research');

    // Both are in flight behind the row lock, so the lock decides the order, not the test.
    // Move first: it succeeds, then the withdraw closes the request from the new stage.
    // Withdraw first: the move then reads a closed request and is refused.
    // Either way the request ends withdrawn, and the audit trail agrees with who won.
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
    const [withdrawn, moved] = [
      withdrawRequest(t.deps, sara, id),
      moveRequestStage(t.deps, handler, id, { toStageKey: 'drafting' }),
    ].map((promise) =>
      promise.then(
        () => 'ok',
        (error: unknown) => error,
      ),
    );
    await waitForLockWaiters(t.deps.db, 2);
    openGate();
    await gate;
    const [withdrawResult, moveResult] = await Promise.all([withdrawn, moved]);

    const trail = await t.deps.db
      .selectFrom('audit_events')
      .select('action')
      .where('tenant_id', '=', acme.tenantId)
      .where('target_id', '=', id)
      .where('action', 'in', ['request.moved', 'request.withdrawn'])
      .orderBy('id')
      .execute();
    const actions = trail.map((event) => event.action);

    expect(withdrawResult).toBe('ok');
    expect(await requestRow(id)).toMatchObject({
      state: 'closed',
      stage_key: 'closed',
      outcome: 'withdrawn',
    });
    if (moveResult === 'ok') {
      expect(actions).toEqual(['request.moved', 'request.withdrawn']);
    } else {
      expect(moveResult).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
      expect(actions).toEqual(['request.withdrawn']);
    }
  });
});
