import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { fixedNow } from '../../platform/time/now.ts';
import type { ServiceTypeKey } from '../core/service-types.ts';
import { getRequestDetail } from '../request-detail.ts';
import { acceptRequest } from './accept-request.ts';
import { closeRequest } from './close-request.ts';
import { createRequest } from './create-request.ts';
import { editRequestInTriage } from './edit-request-in-triage.ts';
import { endCourtWait } from './end-court-wait.ts';
import { postMessage } from './post-message.ts';
import { startCourtWait } from './start-court-wait.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let globex: Tenant;
let gc: Actor;
let handler: Actor;
let otherHandler: Actor;
let outgoingGc: Actor;
let sara: Actor;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

// Court wait on a Sunday morning in Riyadh, resume on the next Monday at 09:00 Riyadh.
const RESUMED_AT = new Date('2026-11-15T06:00:00Z');

beforeAll(async () => {
  acme = await makeTenant(t.deps);
  globex = await makeTenant(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
  handler = actorOf(acme.tenantId, acme.handlerOne.id, ['handler']);
  otherHandler = actorOf(acme.tenantId, acme.handlerTwo.id, ['handler']);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
  const omar = await addRequester(t.deps, acme, 'Omar');
  outgoingGc = actorOf(acme.tenantId, omar.id, ['outgoing_gc']);
});

const DESCRIPTION = 'Does the new overtime policy comply with the labour law?';

async function waiting(serviceType: ServiceTypeKey = 'litigation_case') {
  const { id } = await createRequest(t.deps, sara, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Overtime policy for Ramadan',
    description: DESCRIPTION,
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
      description: DESCRIPTION,
    });
  return id;
}

async function open(serviceType: ServiceTypeKey = 'litigation_case') {
  const id = await waiting(serviceType);
  await acceptRequest(t.deps, gc, id, { handlerId: handler.userId });
  return id;
}

/** An open litigation_case already waiting on the court since the demo instant. */
async function waitingOnCourt() {
  const id = await open();
  await startCourtWait(t.deps, handler, id, { nextHearingDate: '2026-12-14' });
  return id;
}

const pausesOf = (id: string) =>
  t.deps.db
    .selectFrom('clock_pauses')
    .selectAll()
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .orderBy('id')
    .execute();

const eventsOf = (id: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'action', 'data', 'at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('target_id', '=', id)
    .where('action', 'like', 'request.court_wait_%')
    .orderBy('id')
    .execute();

const outboxOf = (id: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select('template')
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .execute();

const rowsOf = async (id: string) => ({
  pauses: await pausesOf(id),
  events: await eventsOf(id),
  emails: await outboxOf(id),
});

const resume = (actor: Actor, id: string, at = RESUMED_AT) =>
  endCourtWait({ ...t.deps, now: fixedNow(at) }, actor, id);

async function expectRefused(id: string, actor: Actor, kind: Refusal['kind'], code: string) {
  const before = await rowsOf(id);
  const refusal = await resume(actor, id).catch((e) => e);
  expect(refusal).toBeInstanceOf(Refusal);
  expect(refusal).toMatchObject({ kind, code });
  expect(await rowsOf(id)).toEqual(before);
}

describe('endCourtWait', () => {
  it('ends the court pause and records the end at one instant', async () => {
    const id = await waitingOnCourt();

    await resume(handler, id);

    const [pause, ...rest] = await pausesOf(id);
    expect(rest).toEqual([]);
    expect(pause).toMatchObject({ kind: 'court', started_at: DEMO_INSTANT, ended_at: RESUMED_AT });
    expect(await eventsOf(id)).toEqual([
      expect.objectContaining({ action: 'request.court_wait_started' }),
      {
        actor_id: handler.userId,
        action: 'request.court_wait_ended',
        data: {},
        at: RESUMED_AT,
      },
    ]);
  });

  it('restarts the clock: a deadline is back, and the court actions drop to court_wait only', async () => {
    const id = await waitingOnCourt();
    expect((await getRequestDetail(t.deps, handler, id)).clock?.deadlineAt).toBeNull();

    await endCourtWait({ ...t.deps, now: fixedNow(RESUMED_AT) }, handler, id);

    const detail = await getRequestDetail({ ...t.deps, now: fixedNow(RESUMED_AT) }, handler, id);
    expect(detail.clock?.pause).toBeNull();
    expect(detail.clock?.deadlineAt).not.toBeNull();
    expect(detail.allowedActions).toContain('court_wait');
    expect(detail.allowedActions).not.toContain('court_resume');
  });

  it('refuses a resume with no pause with 409 invalid_transition, leaving nothing', async () => {
    const id = await open();
    await expectRefused(id, handler, 'conflict', 'invalid_transition');
  });

  it('refuses a second resume with 409 invalid_transition', async () => {
    const id = await waitingOnCourt();
    await resume(handler, id);
    await expectRefused(id, handler, 'conflict', 'invalid_transition');
  });

  it('refuses a resume while a question is open with 409, and the question stays open', async () => {
    const id = await open();
    await postMessage(t.deps, handler, id, {
      kind: 'question',
      body: 'Which entity signed the offer?',
      attachmentIds: [],
      answersMessageId: null,
    });
    await expectRefused(id, handler, 'conflict', 'invalid_transition');
    expect((await pausesOf(id))[0]).toMatchObject({ kind: 'requester', ended_at: null });
  });

  it('refuses the handler of a legal_opinion, which has no court pause, with 409 invalid_transition', async () => {
    const id = await open('legal_opinion');
    await expectRefused(id, handler, 'conflict', 'invalid_transition');
  });

  it('refuses a request waiting for triage and a closed request with 409 invalid_transition', async () => {
    await expectRefused(await waiting(), gc, 'conflict', 'invalid_transition');
    const closed = await waitingOnCourt();
    await closeRequest(t.deps, handler, closed, { outcome: 'withdrawn' });
    await expectRefused(closed, handler, 'conflict', 'invalid_transition');
  });

  it('answers 404 to another tenant and to a handler who is not assigned', async () => {
    const id = await waitingOnCourt();
    const stranger = actorOf(globex.tenantId, globex.gc.id, ['gc']);
    await expectRefused(id, stranger, 'not_found', 'not_found');
    await expectRefused(id, otherHandler, 'not_found', 'not_found');
  });

  it('answers 403, whether or not a court wait is open, to the requester, the GC who is not the handler, and the outgoing GC', async () => {
    // The 403 never looks at the pause, so it cannot reveal one.
    const paused = await waitingOnCourt();
    const idle = await open();
    for (const id of [paused, idle]) {
      await expectRefused(id, sara, 'forbidden', 'forbidden');
      await expectRefused(id, gc, 'forbidden', 'forbidden');
      await expectRefused(id, outgoingGc, 'forbidden', 'forbidden');
    }
  });
});

describe('endCourtWait, racing itself', () => {
  it('lets only one of two resumes at once through: one 200, one 409, one end event', async () => {
    const id = await waitingOnCourt();

    // The gate holds the request lock until both resumes are queued on it. The one that gets the
    // lock first ends the pause; the other then reads no court pause and is refused 409. Which
    // one wins is not decided; that exactly one does is.
    const gate = await heldOpen(t.deps.db, async (tx) => {
      await tx
        .selectFrom('requests')
        .select('id')
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .execute();
    });
    const outcomes = Promise.allSettled([resume(handler, id), resume(handler, id)]);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    const settled = await outcomes;

    expect(settled.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const lost = settled.find((outcome) => outcome.status === 'rejected');
    expect(lost?.status === 'rejected' && lost.reason).toMatchObject({
      kind: 'conflict',
      code: 'invalid_transition',
    });
    expect((await pausesOf(id)).map((pause) => pause.ended_at)).toEqual([RESUMED_AT]);
    expect((await eventsOf(id)).map((event) => event.action)).toEqual([
      'request.court_wait_started',
      'request.court_wait_ended',
    ]);
  });
});
