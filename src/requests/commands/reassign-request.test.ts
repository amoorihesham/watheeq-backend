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
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { appointGc } from '../../users/commands/appoint-gc.ts';
import { removeRole } from '../../users/commands/remove-role.ts';
import type { ServiceTypeKey } from '../core/service-types.ts';
import { getRequestHistory } from '../history.ts';
import { listRequests } from '../list-requests.ts';
import { listMessages } from '../messages.ts';
import { getRequestDetail } from '../request-detail.ts';
import { acceptRequest } from './accept-request.ts';
import { closeRequest } from './close-request.ts';
import { createRequest } from './create-request.ts';
import { editRequestInTriage } from './edit-request-in-triage.ts';
import { moveRequestStage } from './move-request-stage.ts';
import { postMessage } from './post-message.ts';
import { reassignRequest } from './reassign-request.ts';
import { startCourtWait } from './start-court-wait.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let globex: Tenant;
let gc: Actor;
let oldHandler: Actor;
let newHandler: Actor;
let sara: Actor;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

beforeAll(async () => {
  acme = await makeTenant(t.deps);
  globex = await makeTenant(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
  oldHandler = actorOf(acme.tenantId, acme.handlerOne.id, ['handler']);
  newHandler = actorOf(acme.tenantId, acme.handlerTwo.id, ['handler']);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
});

/** The same deps with the clock pinned to `at`, so a read can look at a later moment. */
const depsAt = (at: string) => ({ ...t.deps, now: fixedNow(new Date(at)) });
const LATER = '2026-11-10T08:00:00Z';

/** `filedBy`'s request of the type, waiting for triage. */
async function submit(serviceType: ServiceTypeKey = 'legal_opinion', filedBy: Actor = sara) {
  const { id } = await createRequest(t.deps, filedBy, {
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

/** An open request assigned to the old handler. */
async function open(serviceType: ServiceTypeKey = 'legal_opinion', filedBy: Actor = sara) {
  const id = await submit(serviceType, filedBy);
  await acceptRequest(t.deps, gc, id, { handlerId: oldHandler.userId });
  return id;
}

const requestRow = (id: string) =>
  t.deps.db
    .selectFrom('requests')
    .selectAll()
    .where('tenant_id', '=', acme.tenantId)
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const tenantAdminActor = () => actorOf(acme.tenantId, acme.tenantAdmin.id, ['tenant_admin']);

/** Hana's handler grant, held until `finish`, so a removal of it stalls at the grant delete. */
async function removalStalledAtTheGrant(hanaId: string) {
  const grantRow = await heldOpen(t.deps.db, (tx) =>
    tx
      .selectFrom('role_grants')
      .select('user_id')
      .where('tenant_id', '=', acme.tenantId)
      .where('user_id', '=', hanaId)
      .where('role', '=', 'handler')
      .forUpdate()
      .execute(),
  );
  // The real removal: the user row locked, then it waits to delete the held grant.
  const removal = Promise.allSettled([removeRole(t.deps, tenantAdminActor(), hanaId, 'handler')]);
  await waitForLockWaiters(t.deps.db, 1);
  return {
    removal,
    finish: async () => {
      grantRow.release();
      await grantRow.done;
      return (await removal)[0];
    },
  };
}

const openWorkOf = (userId: string) =>
  t.deps.db
    .selectFrom('requests')
    .select('id')
    .where('tenant_id', '=', acme.tenantId)
    .where('handler_id', '=', userId)
    .where('state', '=', 'open')
    .execute();

describe('reassignRequest racing the removal of the new handler role', () => {
  it('leaves no open request with a handler who lost request.work, when the reassign has already read the user (findAssignableUser FOR SHARE)', async () => {
    const id = await open();
    const hana = await addUser(t.deps, acme, 'Hala', 'handler');

    // The reassign is held at its write, after its eligibility read, by the GC's user row (its
    // audit actor). Then the real removal starts. Without the FOR SHARE the removal does not
    // wait for the reassign, hands over nothing, and commits; the reassign then commits Hala as
    // handler of work she may no longer do. With it the removal queues behind the reassign, and
    // its handover then moves the request on to the GC.
    const gcRow = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('users')
        .select('id')
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', acme.gc.id)
        .forUpdate()
        .execute(),
    );
    const reassigning = Promise.allSettled([
      reassignRequest(t.deps, gc, id, { handlerId: hana.id }),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    const removal = Promise.allSettled([
      removeRole(t.deps, tenantAdminActor(), hana.id, 'handler'),
    ]);
    await blockedOrSettled(t.deps.db, 2, removal);
    gcRow.release();
    await gcRow.done;
    const [reassigned] = await reassigning;
    const [removed] = await removal;

    expect(reassigned?.status).toBe('fulfilled');
    expect(removed?.status).toBe('fulfilled');
    expect(await openWorkOf(hana.id)).toEqual([]);
    expect((await requestRow(id)).handler_id).toBe(acme.gc.id);
  });

  it('refuses the reassign when the removal committed first, so Hana never holds the request', async () => {
    const id = await open();
    const hana = await addUser(t.deps, acme, 'Hind', 'handler');
    const { finish } = await removalStalledAtTheGrant(hana.id);

    // The reassign reads Hind's row `FOR SHARE` and queues behind the removal that holds it.
    const reassigning = Promise.allSettled([
      reassignRequest(t.deps, gc, id, { handlerId: hana.id }),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    const removed = await finish();
    const [reassigned] = await reassigning;

    expect(removed?.status).toBe('fulfilled');
    expect(reassigned?.status === 'rejected' && reassigned.reason).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'handlerId', code: 'handler_not_eligible' }],
    });
    expect(await openWorkOf(hana.id)).toEqual([]);
    expect((await requestRow(id)).handler_id).toBe(oldHandler.userId);
  });
});

describe('reassignRequest of a request already held by the user losing their role', () => {
  it('refuses before reading the user row, so the removal never deadlocks (reassign-request.ts order)', async () => {
    const id = await submit();
    const hana = await addUser(t.deps, acme, 'Hanan', 'handler');
    await acceptRequest(t.deps, gc, id, { handlerId: hana.id });
    const { finish } = await removalStalledAtTheGrant(hana.id);

    // The GC reassigns the request to its own handler. Without the early refusal it locks the
    // request and then waits on Hanan's user row, which the removal holds while it waits for the
    // request: a circle. With it, the reassign ends at once.
    const reassigning = Promise.allSettled([
      reassignRequest(t.deps, gc, id, { handlerId: hana.id }),
    ]);
    const first = await blockedOrSettled(t.deps.db, 2, reassigning);
    const removed = await finish();
    const [reassigned] = await reassigning;

    expect(first).toBe('settled');
    expect(reassigned?.status === 'rejected' && reassigned.reason).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'handlerId', code: 'invalid_value' }],
    });
    expect(removed?.status).toBe('fulfilled');
    expect((await requestRow(id)).handler_id).toBe(acme.gc.id);
  });
});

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
    .select(['user_id', 'kind', 'request_id', 'created_at', 'read_at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .orderBy('id')
    .execute();

const emailsOf = (id: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['user_id', 'template', 'link_path', 'created_at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .orderBy('id')
    .execute();

/** Everything reassigning writes, so a refusal can be checked to have written none of it. */
const everythingAbout = async (id: string) => ({
  request: await requestRow(id),
  events: await eventsOf(id),
  notifications: await notificationsOf(id),
  emails: await emailsOf(id),
});

/** Runs a reassign expected to be refused, and checks that nothing it writes has changed. */
async function expectRefusedWithNoChange(actor: Actor, id: string, handlerId: string) {
  const before = await everythingAbout(id);
  const refusal = await reassignRequest(t.deps, actor, id, { handlerId }).then(
    () => expect.unreachable('the reassign went through'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(await everythingAbout(id)).toEqual(before);
  return refusal as Refusal;
}

describe('reassignRequest', () => {
  it('changes the handler and nothing else on the row', async () => {
    const id = await open();
    const before = await requestRow(id);

    await reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId });

    expect(await requestRow(id)).toEqual({ ...before, handler_id: newHandler.userId });
  });

  it('writes request.reassigned with both handlers as IDs, by the GC, at one instant', async () => {
    const id = await open();
    const events = (await eventsOf(id)).length;

    await reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId });

    const written = (await eventsOf(id)).slice(events);
    expect(written).toEqual([
      {
        actor_id: gc.userId,
        action: 'request.reassigned',
        data: { fromHandlerId: oldHandler.userId, toHandlerId: newHandler.userId },
        at: DEMO_INSTANT,
      },
    ]);
  });

  it('gives the new handler assigned and the old one unassigned, in-app only, no email', async () => {
    const id = await open();
    const notifications = (await notificationsOf(id)).length;
    const emails = (await emailsOf(id)).length;

    await reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId });

    const written = (await notificationsOf(id)).slice(notifications);
    expect(written).toEqual([
      expect.objectContaining({
        user_id: newHandler.userId,
        kind: 'assigned',
        request_id: id,
        read_at: null,
      }),
      expect.objectContaining({
        user_id: oldHandler.userId,
        kind: 'unassigned',
        request_id: id,
        read_at: null,
      }),
    ]);
    expect(await emailsOf(id)).toHaveLength(emails);
  });

  it('lets the GC reassign a request assigned to themselves, and to themselves', async () => {
    const id = await submit();
    await acceptRequest(t.deps, gc, id, { handlerId: gc.userId });

    await reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId });
    expect((await requestRow(id)).handler_id).toBe(newHandler.userId);

    await reassignRequest(t.deps, gc, id, { handlerId: gc.userId });
    expect((await requestRow(id)).handler_id).toBe(gc.userId);
  });
});

describe('reassignRequest, the clock', () => {
  /**
   * The deadline is computed from `accepted_at`, the SLA minutes, and the pauses, none of which
   * a reassign touches; this reads the clock before and after, now and later, and compares.
   */
  async function expectClockUnchanged(id: string, nowReader: Actor) {
    const read = (deps: typeof t.deps, actor: Actor) => getRequestDetail(deps, actor, id);
    const before = {
      now: (await read(t.deps, nowReader)).clock,
      later: (await read(depsAt(LATER), nowReader)).clock,
    };
    const row = await requestRow(id);

    await reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId });

    const after = {
      now: (await read(t.deps, gc)).clock,
      later: (await read(depsAt(LATER), gc)).clock,
    };
    expect(after).toEqual(before);
    const kept = await requestRow(id);
    expect(kept).toMatchObject({
      accepted_at: row.accepted_at,
      sla_minutes: row.sla_minutes,
      stage_key: row.stage_key,
      state: 'open',
    });
    return before;
  }

  it('keeps deadlineAt on a running request', async () => {
    const id = await open();

    const before = await expectClockUnchanged(id, gc);

    expect(before.now).toMatchObject({ kind: 'sla', pause: null });
    expect(before.now?.deadlineAt).toEqual(expect.any(String));
  });

  it('keeps the clock of a request paused by an open question, the pause still open', async () => {
    const id = await open();
    await postMessage(t.deps, oldHandler, id, {
      kind: 'question',
      body: 'Which entity signed the offer?',
      attachmentIds: [],
      answersMessageId: null,
    });

    const before = await expectClockUnchanged(id, oldHandler);

    expect(before.now).toMatchObject({ deadlineAt: null, pause: { kind: 'requester' } });
    const pauses = await t.deps.db
      .selectFrom('clock_pauses')
      .select(['kind', 'started_at', 'ended_at'])
      .where('tenant_id', '=', acme.tenantId)
      .where('request_id', '=', id)
      .execute();
    expect(pauses).toEqual([{ kind: 'requester', started_at: DEMO_INSTANT, ended_at: null }]);
  });

  it('keeps the clock of a request waiting on the court, the pause still open', async () => {
    const id = await open('litigation_case');
    await startCourtWait(t.deps, oldHandler, id, { nextHearingDate: '2099-12-14' });

    const before = await expectClockUnchanged(id, oldHandler);

    expect(before.now).toMatchObject({ deadlineAt: null, pause: { kind: 'court' } });
  });

  it('keeps deadlineAt on a request in Approval', async () => {
    const id = await open('contract_review');
    await t.deps.db
      .updateTable('requests')
      .set({ stage_key: 'approval' })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', id)
      .execute();

    const before = await expectClockUnchanged(id, gc);

    expect(before.now).toMatchObject({ kind: 'sla', pause: null });
    expect(before.now?.deadlineAt).toEqual(expect.any(String));
  });
});

describe('reassignRequest, who sees the request afterwards', () => {
  it('answers the old handler 404 on the request, its messages, and its history', async () => {
    const id = await open();
    await postMessage(t.deps, oldHandler, id, {
      kind: 'internal_note',
      body: 'The client is slow to answer.',
      attachmentIds: [],
      answersMessageId: null,
    });
    // Before: all three are readable by the old handler.
    await getRequestDetail(t.deps, oldHandler, id);
    await listMessages(t.deps, oldHandler, id, {});
    await getRequestHistory(t.deps, oldHandler, id, {});

    await reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId });

    for (const read of [
      () => getRequestDetail(t.deps, oldHandler, id),
      () => listMessages(t.deps, oldHandler, id, {}),
      () => getRequestHistory(t.deps, oldHandler, id, {}),
    ])
      await expect(read()).rejects.toMatchObject({ kind: 'not_found', code: 'not_found' });
    // The new handler reads all three, including what was written before they held it.
    await getRequestDetail(t.deps, newHandler, id);
    expect((await listMessages(t.deps, newHandler, id, {})).items).toHaveLength(1);
    expect((await getRequestHistory(t.deps, newHandler, id, {})).items.length).toBeGreaterThan(0);
  });

  it('moves the request from the old handler list to the new one', async () => {
    const id = await open();
    const idsOf = async (actor: Actor) =>
      (await listRequests(t.deps, actor, { queue: 'assigned_to_me', limit: 100 })).items.map(
        (item) => item.id,
      );
    expect(await idsOf(oldHandler)).toContain(id);
    expect(await idsOf(newHandler)).not.toContain(id);

    await reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId });

    expect(await idsOf(oldHandler)).not.toContain(id);
    expect(await idsOf(newHandler)).toContain(id);
    const all = await listRequests(t.deps, oldHandler, { limit: 100 });
    expect(all.items.map((item) => item.id)).not.toContain(id);
  });

  it("notifies the new handler, not the old one, of the requester's answer", async () => {
    const id = await open();
    const questionId = await postMessage(t.deps, oldHandler, id, {
      kind: 'question',
      body: 'Which entity signed the offer?',
      attachmentIds: [],
      answersMessageId: null,
    });
    await reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId });
    // The question is still open: the pause is not touched.
    expect((await getRequestDetail(t.deps, sara, id)).openQuestion).not.toBeNull();

    await postMessage(depsAt(LATER), sara, id, {
      kind: 'answer',
      body: 'Acme Holdings.',
      attachmentIds: [],
      answersMessageId: questionId,
    });

    const answered = (await notificationsOf(id)).filter((n) => n.kind === 'question_answered');
    expect(answered.map((n) => n.user_id)).toEqual([newHandler.userId]);
  });
});

describe('reassignRequest, refusals in D2 order', () => {
  it('404: a handler who cannot see it, and another tenant GC', async () => {
    const id = await open();
    const otherGc = actorOf(globex.tenantId, globex.gc.id, ['gc']);

    for (const actor of [newHandler, otherGc]) {
      const refusal = await expectRefusedWithNoChange(actor, id, newHandler.userId);
      expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
    }
  });

  it('404 before 409: a handler who cannot see a request that is not open', async () => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(newHandler, id, newHandler.userId);

    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
  });

  it('409 invalid_transition: waiting for triage, closed, and rejected', async () => {
    const waiting = await submit();
    const closed = await open();
    await closeRequest(t.deps, oldHandler, closed, { outcome: 'withdrawn' });

    for (const id of [waiting, closed]) {
      const refusal = await expectRefusedWithNoChange(gc, id, newHandler.userId);
      expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
    }
  });

  it('409 before 403: the requester of a request waiting for triage', async () => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(sara, id, newHandler.userId);

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('403: the requester and the assigned handler, who can see an open request', async () => {
    const id = await open();

    for (const actor of [sara, oldHandler]) {
      const refusal = await expectRefusedWithNoChange(actor, id, newHandler.userId);
      expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    }
  });

  it('403 before 422: someone who may not reassign learns nothing about user IDs', async () => {
    const id = await open();

    const refusal = await expectRefusedWithNoChange(sara, id, randomUUID());

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('422 handler_not_eligible: an unknown ID, a user who may not work, and another tenant handler', async () => {
    const id = await open();

    for (const handlerId of [randomUUID(), sara.userId, globex.handlerOne.id]) {
      const refusal = await expectRefusedWithNoChange(gc, id, handlerId);
      expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
      expect(refusal.errors).toEqual([{ field: 'handlerId', code: 'handler_not_eligible' }]);
    }
  });

  it('422 handler_not_eligible: a deactivated handler', async () => {
    const id = await open();
    const gone = await addUser(t.deps, acme, 'Gone', 'handler');
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', gone.id)
      .execute();

    const refusal = await expectRefusedWithNoChange(gc, id, gone.id);

    expect(refusal.errors).toEqual([{ field: 'handlerId', code: 'handler_not_eligible' }]);
  });

  it('422 handler_not_eligible: the requester of the request, even a handler who filed it', async () => {
    const id = await open('legal_opinion', newHandler);

    const refusal = await expectRefusedWithNoChange(gc, id, newHandler.userId);

    expect(refusal.errors).toEqual([{ field: 'handlerId', code: 'handler_not_eligible' }]);
  });

  it('422 invalid_value on handlerId: the request is already theirs', async () => {
    const id = await open();

    const refusal = await expectRefusedWithNoChange(gc, id, oldHandler.userId);

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'handlerId', code: 'invalid_value' }]);
  });
});

describe('reassignRequest, racing other commands on the same request', () => {
  const movesOf = async (id: string) =>
    (await eventsOf(id)).filter((event) => event.action === 'request.moved');

  /** Holds the row lock, so the calls started inside `during` are all queued behind it. */
  async function behindTheLock(id: string, during: () => Promise<unknown>[]) {
    const gate = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('requests')
        .select('id')
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .execute(),
    );
    const outcomes = Promise.allSettled(during());
    return { gate, outcomes };
  }

  // These two guard the move's own lock (the move is what is racing), not the reassign's.
  it('lets the reassign win: the old handler move finds nothing, and no move is written', async () => {
    const id = await open();

    // The reassign queues first, then the move, so the order at the lock is fixed. Without the
    // move's lock both read the old handler, pass every check, and the move goes through.
    const { gate, outcomes } = await behindTheLock(id, () => [
      reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId }),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    // Settled at once: a refusal that lands while the test waits on the reassign must not count
    // as an unhandled rejection (it did under full-suite load).
    const moving = Promise.allSettled([
      moveRequestStage(t.deps, oldHandler, id, { toStageKey: 'research' }),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    const reassigned = await outcomes;
    const [moved] = await moving;

    expect(reassigned.map((outcome) => outcome.status)).toEqual(['fulfilled']);
    expect(moved?.status).toBe('rejected');
    expect(moved?.status === 'rejected' && moved.reason).toMatchObject({
      kind: 'not_found',
      code: 'not_found',
    });
    expect(await requestRow(id)).toMatchObject({
      handler_id: newHandler.userId,
      stage_key: 'assigned',
    });
    expect(await movesOf(id)).toEqual([]);
  });

  it('lets the move win: it runs as the old handler, then the reassign keeps its stage', async () => {
    const id = await open();

    const { gate, outcomes } = await behindTheLock(id, () => [
      moveRequestStage(t.deps, oldHandler, id, { toStageKey: 'research' }),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    const reassigning = Promise.allSettled([
      reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId }),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    const moved = await outcomes;
    const settled = [...moved, ...(await reassigning)];

    expect(settled.map((outcome) => outcome.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await requestRow(id)).toMatchObject({
      handler_id: newHandler.userId,
      stage_key: 'research',
    });
    const actions = (await eventsOf(id)).map((event) => event.action);
    expect(actions.slice(-2)).toEqual(['request.moved', 'request.reassigned']);
  });
});

describe("reassignRequest's own row lock", () => {
  /** Holds the row lock from a separate transaction, so everything started in `during` queues. */
  async function behindTheLock(id: string, during: () => Promise<unknown>[]) {
    const gate = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('requests')
        .select('id')
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .execute(),
    );
    return { gate, outcomes: Promise.allSettled(during()) };
  }

  it('runs two reassigns one after the other: the second names the middle handler as the one it took from', async () => {
    const id = await open();
    const thirdRow = await addUser(t.deps, acme, 'Third', 'handler');

    // Without the reassign's lock both read the old handler: the second records the wrong
    // fromHandler, tells the old handler (not the middle one) it lost the request, and the middle
    // handler is never told.
    const { gate, outcomes } = await behindTheLock(id, () => [
      reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId }),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    const second = Promise.allSettled([
      reassignRequest(t.deps, gc, id, { handlerId: thirdRow.id }),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    const settled = [...(await outcomes), ...(await second)];

    expect(settled.map((outcome) => outcome.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await requestRow(id)).toMatchObject({ handler_id: thirdRow.id });
    const reassigns = (await eventsOf(id)).filter((event) => event.action === 'request.reassigned');
    expect(reassigns.map((event) => event.data)).toEqual([
      { fromHandlerId: oldHandler.userId, toHandlerId: newHandler.userId },
      { fromHandlerId: newHandler.userId, toHandlerId: thirdRow.id },
    ]);
    const told = (await notificationsOf(id)).filter(
      (note) => note.kind === 'assigned' || note.kind === 'unassigned',
    );
    expect(told.map((note) => [note.user_id, note.kind])).toEqual(
      expect.arrayContaining([
        [oldHandler.userId, 'unassigned'],
        [newHandler.userId, 'assigned'],
        [newHandler.userId, 'unassigned'],
        [thirdRow.id, 'assigned'],
      ]),
    );
    expect(told.filter((note) => note.kind === 'unassigned')).toHaveLength(2);
  });

  it('409 invalid_transition: a reassign queued behind a close finds the request closed', async () => {
    const id = await open();

    // Without the reassign's lock it reads the request while it is still open and moves a
    // closed request to another handler.
    const { gate, outcomes } = await behindTheLock(id, () => [
      closeRequest(t.deps, oldHandler, id, { outcome: 'withdrawn' }),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    const reassigning = Promise.allSettled([
      reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId }),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    const closed = await outcomes;
    const [reassigned] = await reassigning;

    expect(closed.map((outcome) => outcome.status)).toEqual(['fulfilled']);
    expect(reassigned?.status).toBe('rejected');
    expect(reassigned?.status === 'rejected' && reassigned.reason).toMatchObject({
      kind: 'conflict',
      code: 'invalid_transition',
    });
    expect(await requestRow(id)).toMatchObject({
      state: 'closed',
      handler_id: oldHandler.userId,
    });
  });
});

describe('reassignRequest, the section stamp (Q3)', () => {
  const stampOf = async (id: string) => (await requestRow(id)).section_id;

  it('re-stamps with the new handler section across sections, and clears it for a section-less one', async () => {
    const ali = await addUser(t.deps, acme, 'StampAli', 'handler');
    const omar = await addUser(t.deps, acme, 'StampOmar2', 'handler');
    const commercial = await seedSection(t.deps, acme.tenantId, 'Reassign commercial', {
      handlerIds: [ali.id],
    });
    const disputes = await seedSection(t.deps, acme.tenantId, 'Reassign disputes', {
      handlerIds: [omar.id],
    });
    const id = await submit();
    await acceptRequest(t.deps, gc, id, { handlerId: ali.id });
    expect(await stampOf(id)).toBe(commercial);

    await reassignRequest(t.deps, gc, id, { handlerId: omar.id });
    expect(await stampOf(id)).toBe(disputes);

    await reassignRequest(t.deps, gc, id, { handlerId: newHandler.userId });
    expect(await stampOf(id)).toBeNull();
  });

  it('leaves an investigation unstamped when it moves to a section handler', async () => {
    const omar = await addUser(t.deps, acme, 'StampOmar3', 'handler');
    await seedSection(t.deps, acme.tenantId, 'Reassign investigation', { handlerIds: [omar.id] });
    const { id } = await createRequest(t.deps, gc, {
      serviceType: 'investigation',
      priority: 'normal',
      urgentReason: null,
      subject: 'Expense sign-offs in Finance',
      description: 'Several sign-offs look alike.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    await acceptRequest(t.deps, gc, id, { handlerId: oldHandler.userId });

    await reassignRequest(t.deps, gc, id, { handlerId: omar.id });

    expect(await requestRow(id)).toMatchObject({ handler_id: omar.id, section_id: null });
  });

  // Guard: the `FOR KEY SHARE` of `findSectionStampFor`, as reassignRequest calls it.
  it('ends with a null stamp, never a 500, when the new handler section is deleted at the same instant', async () => {
    const omar = await addUser(t.deps, acme, 'StampRacer3', 'handler');
    const doomed = await seedSection(t.deps, acme.tenantId, 'Doomed reassign stamp', {
      handlerIds: [omar.id],
    });
    const id = await open();
    const deleting = await deleteSectionHeldOpen(t.deps, acme.tenantId, doomed);

    const reassigning = reassignRequest(t.deps, gc, id, { handlerId: omar.id });
    await waitForLockWaiters(t.deps.db, 1);
    deleting.release();
    await deleting.done;
    await reassigning;

    expect(await requestRow(id)).toMatchObject({ handler_id: omar.id, section_id: null });
  });
});

describe('reassignRequest racing the GC handover (users, then requests)', () => {
  // The real `appointGc` of Khalid, held at an earlier outgoing GC's grant row after it locked the
  // user rows (Huda's and Khalid's): it holds Khalid's row and has not yet reached Huda's open
  // request. Guard: users before requests in reassign-request.ts. A reassign that locked the
  // request before reading Khalid's row would wait on the handover while the handover waits on it,
  // a circle ending in 40P01.
  it('reassigns Huda request to the appointee without 40P01: the handover wins, the reassign is refused', async () => {
    const tenant = await makeTenant(t.deps);
    const huda = actorOf(tenant.tenantId, tenant.gc.id, ['gc']);
    const admin = actorOf(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
    const layanRow = await addRequester(t.deps, tenant, 'Layan');
    const layan = actorOf(tenant.tenantId, layanRow.id, ['requester']);
    const khalid = await addUser(t.deps, tenant, 'Khalid', 'handler');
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
    const { id } = await createRequest(t.deps, layan, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Lease renewal',
      description: 'The landlord called with revised terms.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    await acceptRequest(t.deps, huda, id, { handlerId: huda.userId });
    const grant = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from role_grants where user_id = ${earlier.id} and role = 'outgoing_gc' for update`.execute(
        tx,
      ),
    );
    const handover = appointGc(t.deps, admin, khalid.id).then(
      () => null,
      (error: unknown) => error,
    );
    await waitForLockWaiters(t.deps.db, 1);

    const reassigning = reassignRequest(t.deps, huda, id, { handlerId: khalid.id }).then(
      () => null,
      (error: unknown) => error,
    );
    // The reassign waits on Khalid's user row, which the handover holds.
    await waitForLockWaiters(t.deps.db, 2);
    grant.release();
    await grant.done;

    const outcome = await reassigning;
    expect(await handover).toBeNull();
    expect(outcome).not.toMatchObject({ code: '40P01' });
    // The handover already gave Khalid the request, so the reassign names its own handler.
    expect(outcome).toMatchObject({
      kind: 'invalid',
      errors: [{ field: 'handlerId', code: 'invalid_value' }],
    });
    const row = await t.deps.db
      .selectFrom('requests')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ handler_id: khalid.id, requester_id: layan.userId });
  });

  it('answers 409 and writes nothing when the request closed while the reassign waited for the user row', async () => {
    const id = await open();
    const target = await addUser(t.deps, acme, `Racer${randomUUID().slice(0, 6)}`, 'handler');
    const gate = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from users where id = ${target.id} for update`.execute(tx),
    );
    let outcome: unknown;
    let first: 'blocked' | 'settled' | undefined;
    try {
      const reassigning = reassignRequest(t.deps, gc, id, { handlerId: target.id }).then(
        () => null,
        (error: unknown) => error,
      );
      await waitForLockWaiters(t.deps.db, 1);
      // The waiting reassign holds no request lock, so the handler can close the request.
      const closing = closeRequest(t.deps, oldHandler, id, { outcome: 'withdrawn' });
      first = await blockedOrSettled(t.deps.db, 2, closing);
      gate.release();
      await gate.done;
      await closing;
      outcome = await reassigning;
    } finally {
      gate.release();
    }
    expect(first).toBe('settled');
    expect(outcome).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
    expect(await requestRow(id)).toMatchObject({ state: 'closed', handler_id: oldHandler.userId });
    const events = await eventsOf(id);
    expect(events.map((event) => event.action)).not.toContain('request.reassigned');
  });
});
