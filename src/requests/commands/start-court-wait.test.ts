import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { fixedNow } from '../../platform/time/now.ts';
import type { ServiceTypeKey } from '../core/service-types.ts';
import { insertMessage, insertRequesterPause } from '../queries.ts';
import { getRequestDetail } from '../request-detail.ts';
import { acceptRequest } from './accept-request.ts';
import { closeRequest } from './close-request.ts';
import { createRequest } from './create-request.ts';
import { editRequestInTriage } from './edit-request-in-triage.ts';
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

// DEMO_INSTANT is Sunday 2026-11-08 10:00 in Riyadh, so "today" is 2026-11-08.
const TODAY = '2026-11-08';
const HEARING = '2026-12-14';
const LATER = new Date('2026-11-09T07:00:00Z');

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

/** Sara's request waiting for triage, as a litigation_case unless said otherwise. */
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

/** An open request assigned to `handler`. */
async function open(serviceType: ServiceTypeKey = 'litigation_case') {
  const id = await waiting(serviceType);
  await acceptRequest(t.deps, gc, id, { handlerId: handler.userId });
  return id;
}

const ask = (id: string) =>
  postMessage(t.deps, handler, id, {
    kind: 'question',
    body: 'Which entity signed the offer?',
    attachmentIds: [],
    answersMessageId: null,
  });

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

const emailsOf = (id: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select('template')
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .execute();

const messagesOf = (id: string) =>
  t.deps.db
    .selectFrom('messages')
    .select('id')
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .execute();

/** Everything a court wait could write, read in one go, so "no rows changed" is one comparison. */
const rowsOf = async (id: string) => ({
  pauses: await pausesOf(id),
  events: await eventsOf(id),
  emails: await emailsOf(id),
  messages: await messagesOf(id),
});

const wait = (actor: Actor, id: string, nextHearingDate = HEARING, at = DEMO_INSTANT) =>
  startCourtWait({ ...t.deps, now: fixedNow(at) }, actor, id, { nextHearingDate });

async function expectRefused(
  id: string,
  actor: Actor,
  kind: Refusal['kind'],
  code: string,
  nextHearingDate = HEARING,
) {
  const before = await rowsOf(id);
  const refusal = await wait(actor, id, nextHearingDate).catch((e) => e);
  expect(refusal).toBeInstanceOf(Refusal);
  expect(refusal).toMatchObject({ kind, code });
  expect(await rowsOf(id)).toEqual(before);
}

describe('startCourtWait', () => {
  it('opens a court pause and records the start at one instant, emailing nobody', async () => {
    const id = await open();

    await wait(handler, id);

    const [pause, ...rest] = await pausesOf(id);
    expect(rest).toEqual([]);
    expect(pause).toMatchObject({
      kind: 'court',
      started_at: DEMO_INSTANT,
      ended_at: null,
      next_hearing_date: HEARING,
      question_message_id: null,
    });
    expect(await eventsOf(id)).toEqual([
      {
        actor_id: handler.userId,
        action: 'request.court_wait_started',
        data: { nextHearingDate: HEARING },
        at: DEMO_INSTANT,
      },
    ]);
    expect((await emailsOf(id)).map((row) => row.template)).not.toContain('question_asked');
    expect(await messagesOf(id)).toEqual([]);
  });

  it('stops the clock and offers both court actions to the handler', async () => {
    const id = await open();

    await wait(handler, id);

    const detail = await getRequestDetail(t.deps, handler, id);
    expect(detail.clock).toMatchObject({
      deadlineAt: null,
      pause: { kind: 'court', since: DEMO_INSTANT.toISOString(), nextHearingDate: HEARING },
    });
    expect(detail.allowedActions).toEqual(expect.arrayContaining(['court_wait', 'court_resume']));
  });

  it('allows a hearing date of today in Riyadh', async () => {
    const id = await open();

    await wait(handler, id, TODAY);

    expect((await pausesOf(id))[0]?.next_hearing_date).toBe(TODAY);
  });

  it('on a second call updates the date on the same pause, keeps its start, and records an update', async () => {
    const id = await open();
    await wait(handler, id);
    const [first] = await pausesOf(id);

    await wait(handler, id, '2027-01-20', LATER);

    const pauses = await pausesOf(id);
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toEqual({ ...first, next_hearing_date: '2027-01-20' });
    expect(await eventsOf(id)).toEqual([
      expect.objectContaining({ action: 'request.court_wait_started' }),
      {
        actor_id: handler.userId,
        action: 'request.court_wait_updated',
        data: { nextHearingDate: '2027-01-20' },
        at: LATER,
      },
    ]);
    const detail = await getRequestDetail(t.deps, handler, id);
    expect(detail.clock?.pause).toMatchObject({
      since: DEMO_INSTANT.toISOString(),
      nextHearingDate: '2027-01-20',
    });
  });

  it('lets the handler wait again after a resume, as a new pause with a started event', async () => {
    const id = await open();
    await wait(handler, id);
    await t.deps.db
      .updateTable('clock_pauses')
      .set({ ended_at: DEMO_INSTANT })
      .where('request_id', '=', id)
      .execute();

    await wait(handler, id, HEARING, LATER);

    const pauses = await pausesOf(id);
    expect(pauses.map((pause) => pause.ended_at === null)).toEqual([false, true]);
    expect((await eventsOf(id)).map((event) => event.action)).toEqual([
      'request.court_wait_started',
      'request.court_wait_started',
    ]);
  });

  it('refuses a legal_opinion with 409 invalid_transition, to the handler and to everyone else', async () => {
    const id = await open('legal_opinion');
    await expectRefused(id, handler, 'conflict', 'invalid_transition');
    await expectRefused(id, sara, 'conflict', 'invalid_transition');
    await expectRefused(id, gc, 'conflict', 'invalid_transition');
  });

  it('refuses a request waiting for triage with 409 invalid_transition, since the notice clock never pauses', async () => {
    const id = await waiting();
    await expectRefused(id, gc, 'conflict', 'invalid_transition');
  });

  it('refuses a closed request with 409 invalid_transition', async () => {
    const id = await open();
    await closeRequest(t.deps, handler, id, { outcome: 'withdrawn' });
    await expectRefused(id, handler, 'conflict', 'invalid_transition');
  });

  it('answers 404 to another tenant and to a handler who is not assigned', async () => {
    const id = await open();
    const stranger = actorOf(globex.tenantId, globex.gc.id, ['gc']);
    await expectRefused(id, stranger, 'not_found', 'not_found');
    await expectRefused(id, otherHandler, 'not_found', 'not_found');
  });

  it('refuses the requester, the GC who is not the handler, and the outgoing GC with 403', async () => {
    const id = await open();
    await expectRefused(id, sara, 'forbidden', 'forbidden');
    await expectRefused(id, gc, 'forbidden', 'forbidden');
    await expectRefused(id, outgoingGc, 'forbidden', 'forbidden');
  });

  it('refuses with 409 already_paused while a question is open', async () => {
    const id = await open();
    await ask(id);
    await expectRefused(id, handler, 'conflict', 'already_paused');
  });

  it('answers 403, not 409, to someone who may not wait, even while a question is open', async () => {
    // The pause is the request's business; a caller who may not act learns nothing about it.
    const id = await open();
    await ask(id);
    await expectRefused(id, sara, 'forbidden', 'forbidden');
    await expectRefused(id, gc, 'forbidden', 'forbidden');
  });

  it('refuses a date before today in Riyadh with 422 invalid_value, leaving nothing', async () => {
    const id = await open();
    const before = await rowsOf(id);

    const refusal = await wait(handler, id, '2026-11-07').catch((e) => e);

    expect(refusal).toBeInstanceOf(Refusal);
    expect(refusal).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'nextHearingDate', code: 'invalid_value' }],
    });
    expect(await rowsOf(id)).toEqual(before);
    expect(await pausesOf(id)).toEqual([]);
  });

  it('reads today in Riyadh, so the next calendar day there is still allowed late in the UTC evening', async () => {
    const id = await open();
    const lateUtc = new Date('2026-11-08T22:00:00Z'); // 01:00 on the 9th in Riyadh

    await expect(wait(handler, id, '2026-11-08', lateUtc)).rejects.toMatchObject({
      code: 'validation_failed',
    });
    await wait(handler, id, '2026-11-09', lateUtc);

    expect((await pausesOf(id))[0]?.next_hearing_date).toBe('2026-11-09');
  });

  it('answers 409 before 422: a past date during a question is already_paused, and for a legal_opinion invalid_transition', async () => {
    const asking = await open();
    await ask(asking);
    await expectRefused(asking, handler, 'conflict', 'already_paused', '2026-01-01');
    const opinion = await open('legal_opinion');
    await expectRefused(opinion, handler, 'conflict', 'invalid_transition', '2026-01-01');
  });

  it('answers 403 before 422: a past date from someone who may not wait is forbidden', async () => {
    const id = await open();
    await expectRefused(id, sara, 'forbidden', 'forbidden', '2026-01-01');
  });

  it('does not touch the pause of the update when the new date is past: 422 leaves the old date', async () => {
    const id = await open();
    await wait(handler, id);
    await expectRefused(id, handler, 'invalid', 'validation_failed', '2026-11-07');
    expect((await pausesOf(id))[0]?.next_hearing_date).toBe(HEARING);
  });
});

describe('startCourtWait, racing a question', () => {
  /** Locks the request row in a held-open transaction, then adds what `work` does under that lock. */
  const holdRequestLock = (id: string, work: Parameters<typeof heldOpen>[1] = async () => {}) =>
    heldOpen(t.deps.db, async (tx) => {
      await tx
        .selectFrom('requests')
        .select('id')
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .execute();
      await work(tx);
    });

  it('refuses a court wait that arrives while a question holds the lock, with 409 already_paused', async () => {
    const id = await open();

    // The competing transaction is what the question command is: it locks the request, opens a
    // requester pause with its question, and commits last. The court wait queues on the lock, then
    // reads the pause and is refused. Without the lock it would read no pause, and only the
    // partial unique index would stop it, as a 500 instead of a refusal.
    const question = await holdRequestLock(id, async (tx) => {
      const questionId = await insertMessage(tx, {
        tenantId: acme.tenantId,
        requestId: id,
        authorId: handler.userId,
        kind: 'question',
        body: 'Which entity signed the offer?',
        createdAt: DEMO_INSTANT,
      });
      await insertRequesterPause(tx, {
        tenantId: acme.tenantId,
        requestId: id,
        questionMessageId: questionId,
        startedAt: DEMO_INSTANT,
      });
    });
    const court = wait(handler, id).catch((e) => e);
    await waitForLockWaiters(t.deps.db, 1);
    question.release();
    await question.done;

    expect(await court).toMatchObject({ kind: 'conflict', code: 'already_paused' });
    expect((await pausesOf(id)).map((pause) => pause.kind)).toEqual(['requester']);
    expect(await eventsOf(id)).toEqual([]);
  });

  it('refuses a question that arrives while a court wait holds the lock, with 409 already_paused', async () => {
    const id = await open();

    // The gate keeps the request locked while the court wait queues first and the question second;
    // Postgres grants a row lock in arrival order, so the court wait wins on every run.
    const gate = await holdRequestLock(id);
    const court = wait(handler, id).catch((e) => e);
    await waitForLockWaiters(t.deps.db, 1);
    const question = ask(id).catch((e) => e);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;

    expect(await court).toBeUndefined();
    expect(await question).toMatchObject({ kind: 'conflict', code: 'already_paused' });
    expect((await pausesOf(id)).map((pause) => pause.kind)).toEqual(['court']);
    expect(await messagesOf(id)).toEqual([]);
    expect((await eventsOf(id)).map((event) => event.action)).toEqual([
      'request.court_wait_started',
    ]);
  });
});
