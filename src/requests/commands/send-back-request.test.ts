import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import {
  type ApprovalFixture,
  makeApprovalFixture,
} from '../../../test/support/section-approval.ts';
import { seedSection } from '../../../test/support/sections.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { ServiceTypeKey } from '../core/service-types.ts';
import { listMessages } from '../messages.ts';
import { acceptRequest } from './accept-request.ts';
import { approveRequest } from './approve-request.ts';
import { closeRequest } from './close-request.ts';
import { createRequest } from './create-request.ts';
import { editRequestInTriage } from './edit-request-in-triage.ts';
import { sendBackRequest } from './send-back-request.ts';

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
    .where('action', 'in', ['request.sent_back', 'request.approved', 'message.posted'])
    .orderBy('id')
    .execute();

const notesOf = (id: string) =>
  t.deps.db
    .selectFrom('messages')
    .select([
      'id',
      'author_id',
      'kind',
      'body',
      'send_back_from_stage_key',
      'send_back_to_stage_key',
      'created_at',
    ])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .orderBy('id')
    .execute();

const notificationsOf = (id: string) =>
  t.deps.db
    .selectFrom('notifications')
    .select(['user_id', 'kind', 'created_at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .where('kind', '=', 'request_sent_back')
    .orderBy('id')
    .execute();

/** Every outbox row of the request, of any template: a send-back must queue none. */
const emailsOf = (id: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['user_id', 'template'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .orderBy('id')
    .execute();

/** Handler one's authority is only `request.approve`: what a section manager holds (Q2). */
const sectionManager = (): Actor => actorOf(acme.tenantId, acme.handlerOne.id, ['section_manager']);

const REASON = 'The liability clause still needs a cap.';

const everythingAbout = async (id: string) => ({
  request: await requestRow(id),
  events: await eventsOf(id),
  notes: await notesOf(id),
  notifications: await notificationsOf(id),
  emails: await emailsOf(id),
});

/** Runs a send-back expected to be refused, and checks nothing about the request changed anywhere. */
async function expectRefusedWithNoChange(actor: Actor, id: string, reason = REASON) {
  const before = await everythingAbout(id);
  const refusal = await sendBackRequest(t.deps, actor, id, { reason }).then(
    () => expect.unreachable('the send-back went through'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(await everythingAbout(id)).toEqual(before);
  return refusal as Refusal;
}

describe('sendBackRequest', () => {
  it('returns a contract_review from Approval to Negotiation, with the reason as a trimmed internal note, one audit event, and one notification to the handler', async () => {
    const id = await openAt('contract_review', 'approval');
    const before = await requestRow(id);

    await sendBackRequest(t.deps, gc, id, { reason: `  ${REASON}\n` });

    const after = await requestRow(id);
    expect(after).toEqual({ ...before, stage_key: 'negotiation' });
    const [note, ...otherNotes] = await notesOf(id);
    expect(otherNotes).toEqual([]);
    expect(note).toEqual({
      id: expect.any(String),
      author_id: gc.userId,
      kind: 'internal_note',
      body: REASON,
      send_back_from_stage_key: 'approval',
      send_back_to_stage_key: 'negotiation',
      created_at: expect.any(Date),
    });
    // One send-back event holding both stage keys and the note's ID, never its text (ADR 0005);
    // and no message.posted, because the note is part of the send-back and not a separate post.
    expect(await eventsOf(id)).toEqual([
      {
        actor_id: gc.userId,
        action: 'request.sent_back',
        data: { fromStageKey: 'approval', toStageKey: 'negotiation', messageId: note?.id },
        at: note?.created_at,
      },
    ]);
    expect(await notificationsOf(id)).toEqual([
      { user_id: handler.userId, kind: 'request_sent_back', created_at: note?.created_at },
    ]);
  });

  it('returns a draft_contract to Requester review', async () => {
    const id = await openAt('draft_contract', 'approval');

    await sendBackRequest(t.deps, gc, id, { reason: REASON });

    expect(await requestRow(id)).toMatchObject({ state: 'open', stage_key: 'requester_review' });
  });

  it('shows the note to the handler with its sendBack stages, and the requester never gets it', async () => {
    const id = await openAt('contract_review', 'approval');
    await sendBackRequest(t.deps, gc, id, { reason: REASON });

    const forHandler = await listMessages(t.deps, handler, id, {});
    const forRequester = await listMessages(t.deps, sara, id, {});

    expect(forHandler.items).toMatchObject([
      {
        kind: 'internal_note',
        body: REASON,
        author: { id: gc.userId },
        sendBack: { fromStageKey: 'approval', toStageKey: 'negotiation' },
      },
    ]);
    expect(forRequester.items).toEqual([]);
  });

  it('notifies the handler once and queues no email of any template', async () => {
    const id = await openAt('contract_review', 'approval');
    const outboxOf = () =>
      t.deps.db
        .selectFrom('outbox_emails')
        .select(['id', 'template'])
        .where('tenant_id', '=', acme.tenantId)
        .where('request_id', '=', id)
        .orderBy('id')
        .execute();
    // The accept already queued its own email, so the check is that the send-back adds none.
    const before = await outboxOf();

    await sendBackRequest(t.deps, gc, id, { reason: REASON });

    expect(await notificationsOf(id)).toHaveLength(1);
    expect(await outboxOf()).toEqual(before);
  });

  it('lets the GC send back a request they handle themselves, and notifies them', async () => {
    const id = await submit('contract_review');
    await acceptRequest(t.deps, gc, id, { handlerId: gc.userId });
    await t.deps.db
      .updateTable('requests')
      .set({ stage_key: 'approval' })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', id)
      .execute();

    await sendBackRequest(t.deps, gc, id, { reason: REASON });

    expect(await requestRow(id)).toMatchObject({ stage_key: 'negotiation' });
    expect(await notificationsOf(id)).toMatchObject([{ user_id: gc.userId }]);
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

  it('refuses the outgoing GC, who reads everything and sends back nothing (FR-8.9), with 403, leaving no change', async () => {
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
    const other = await makeTenant(t.deps);
    const stranger = actorOf(other.tenantId, other.gc.id, ['gc']);

    const refusal = await expectRefusedWithNoChange(stranger, id);

    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
  });

  it.each([
    ['empty', ''],
    ['all spaces', '   \n\t '],
  ])('refuses a reason that is %s with 422 on reason, leaving no change', async (_name, reason) => {
    const id = await openAt('contract_review', 'approval');

    const refusal = await expectRefusedWithNoChange(gc, id, reason);

    expect(refusal).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'reason', code: 'required' }],
    });
  });

  it('tells a caller who may never send back 403, not 422, even with a reason of only spaces', async () => {
    const id = await openAt('contract_review', 'approval');

    const refusal = await expectRefusedWithNoChange(handler, id, '  ');

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('leaves nothing behind when a write fails after the note is inserted', async () => {
    const id = await openAt('contract_review', 'approval');
    const before = await everythingAbout(id);
    // The notification is the last write, after the stage, the note, and the audit event. A trigger
    // on this test file's own database makes it fail, so all three earlier writes must roll back.
    await sql`
      create function fail_notification() returns trigger language plpgsql as
      $$ begin raise exception 'notification refused for the test'; end $$
    `.execute(t.deps.db);
    await sql`
      create trigger fail_notification before insert on notifications
      for each row execute function fail_notification()
    `.execute(t.deps.db);

    try {
      await expect(sendBackRequest(t.deps, gc, id, { reason: REASON })).rejects.toThrow(
        'notification refused for the test',
      );
    } finally {
      await sql`drop trigger fail_notification on notifications`.execute(t.deps.db);
      await sql`drop function fail_notification()`.execute(t.deps.db);
    }

    expect(await everythingAbout(id)).toEqual(before);
    expect(await requestRow(id)).toMatchObject({ stage_key: 'approval' });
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

  it('lets only one of a send-back and an approve at once through', async () => {
    const id = await openAt('contract_review', 'approval');

    // With the lock in both commands, the second queues at its SELECT ... FOR UPDATE and then reads
    // what the first left: after an approve the request is closed, after a send-back it is in
    // Negotiation, so either way the second is refused. Without the lock, both read a request in
    // Approval and both succeed: a note and a notification for a request that is also closed.
    const settled = await raceUnderLock(id, () => [
      sendBackRequest(t.deps, gc, id, { reason: REASON }),
      approveRequest(t.deps, gc, id),
    ]);

    expect(settled.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const rejected = settled.find((outcome) => outcome.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toMatchObject({
      kind: 'conflict',
      code: 'not_in_approval',
    });
    // The winner's writes are all there and the loser's are none: the request is either sent back
    // with its note and notification, or approved with neither.
    const row = await requestRow(id);
    const notes = await notesOf(id);
    const notifications = await notificationsOf(id);
    const actions = (await eventsOf(id)).map((event) => event.action);
    if (row.state === 'closed') {
      expect([notes.length, notifications.length, actions]).toEqual([0, 0, ['request.approved']]);
    } else {
      expect(row.stage_key).toBe('negotiation');
      expect([notes.length, notifications.length, actions]).toEqual([1, 1, ['request.sent_back']]);
    }
  });
});

describe('sendBackRequest on the section path (FR-5.9 to FR-5.11)', () => {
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
    const refusal = await sendBackRequest(t.deps, actor, id, { reason: 'Cap the liability.' }).then(
      () => expect.unreachable('the call went through'),
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(Refusal);
    expect(await stateOf(id, f)).toEqual(before);
    return refusal as Refusal;
  }

  it('lets the manager of the stamped section send back a request, as themselves', async () => {
    const id = await s.openAt('contract_review', 'approval', s.omar);
    expect(await s.requestRow(id)).toMatchObject({ handler_id: s.omar.userId });

    await sendBackRequest(t.deps, s.mona, id, { reason: 'Cap the liability.' });

    const after = await stateOf(id);
    expect(after).toMatchObject({ state: 'open', stage: 'negotiation' });
    expect(after.events).toContainEqual(
      expect.objectContaining({ actor_id: s.mona.userId, action: 'request.sent_back' }),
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

    await sendBackRequest(t.deps, s.gc, id, { reason: 'Cap the liability.' });
    expect(await stateOf(id)).toMatchObject({ state: 'open', stage: 'report' });
  });

  it('answers 409 self_approval to a manager on a request they handle, and the GC then goes through', async () => {
    const id = await s.openAt('contract_review', 'approval', s.mona);
    expect((await s.requestRow(id)).section_id).not.toBeNull();

    const refusal = await refusedWithNoChange(s.mona, id);
    expect(refusal).toMatchObject({ kind: 'conflict', code: 'self_approval' });

    await sendBackRequest(t.deps, s.gc, id, { reason: 'Cap the liability.' });
    expect(await stateOf(id)).toMatchObject({ state: 'open', stage: 'negotiation' });
  });

  it('answers 409 self_approval to a manager on a request they filed, and the GC then goes through', async () => {
    const id = await s.openAt('contract_review', 'approval', s.omar, s.mona);

    const refusal = await refusedWithNoChange(s.mona, id);
    expect(refusal).toMatchObject({ kind: 'conflict', code: 'self_approval' });

    await sendBackRequest(t.deps, s.gc, id, { reason: 'Cap the liability.' });
    expect(await stateOf(id)).toMatchObject({ state: 'open', stage: 'negotiation' });
  });

  it('answers 403 before self_approval to a section manager of no section on a request they handle', async () => {
    const id = await s.openAt('contract_review', 'approval', s.zed);
    expect((await s.requestRow(id)).section_id).toBeNull();

    const refusal = await refusedWithNoChange(s.zed, id);
    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('answers 409 self_approval, not 422, to a manager on their own request with a reason of only spaces', async () => {
    const id = await s.openAt('contract_review', 'approval', s.mona);
    const before = await stateOf(id);

    const refusal = await sendBackRequest(t.deps, s.mona, id, { reason: '   ' }).then(
      () => expect.unreachable('the call went through'),
      (error: unknown) => error,
    );

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'self_approval' });
    expect(await stateOf(id)).toEqual(before);
  });

  it('leaves a request with no stamp to the GC: the manager cannot see it, the GC goes through', async () => {
    const id = await s.openAt('contract_review', 'approval', s.hana);
    expect((await s.requestRow(id)).section_id).toBeNull();

    const refusal = await refusedWithNoChange(s.mona, id);
    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });

    await sendBackRequest(t.deps, s.gc, id, { reason: 'Cap the liability.' });
    expect(await stateOf(id)).toMatchObject({ state: 'open', stage: 'negotiation' });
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
    await sendBackRequest(t.deps, s.gc, id, { reason: 'Cap the liability.' });
    expect(await stateOf(id)).toMatchObject({ state: 'open', stage: 'negotiation' });
  });

  it('refuses the old manager and allows the new one once a manager change has committed', async () => {
    const local = await makeApprovalFixture(t.deps);
    const id = await local.openAt('contract_review', 'approval', local.omar);
    await local.replaceCommercialManager();

    const refusal = await refusedWithNoChange(local.mona, id, local);
    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });

    await sendBackRequest(t.deps, local.nadia, id, { reason: 'Cap the liability.' });
    expect(await stateOf(id, local)).toMatchObject({ state: 'open', stage: 'negotiation' });
  });
});
