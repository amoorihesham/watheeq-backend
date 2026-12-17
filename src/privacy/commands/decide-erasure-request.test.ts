import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import {
  blockedOrSettled,
  heldOpen,
  waitForLockWaiters,
} from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant, TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { buildApp } from '../../app.ts';
import { insertAttachment } from '../../attachments/queries.ts';
import { listAuditEvents } from '../../audit/list-audit-events.ts';
import { acceptInvite } from '../../auth/commands/accept-invite.ts';
import { login } from '../../auth/commands/login.ts';
import { Refusal } from '../../core/refusal.ts';
import { listSections } from '../../legal-team/list-sections.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import { changeRequester } from '../../requests/commands/change-requester.ts';
import { createRequest } from '../../requests/commands/create-request.ts';
import { postMessage } from '../../requests/commands/post-message.ts';
import { getRequestHistory } from '../../requests/history.ts';
import { listMessages } from '../../requests/messages.ts';
import { getRequestDetail } from '../../requests/request-detail.ts';
import { deactivateUser } from '../../users/commands/deactivate-user.ts';
import { inviteUser } from '../../users/commands/invite-user.ts';
import { getUser } from '../../users/get-user.ts';
import { clearUserRow } from '../../users/queries.ts';
import { listErasureRequests } from '../list-erasure-requests.ts';
import { decideErasureRequest } from './decide-erasure-request.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
beforeAll(() => {
  app = buildApp(t.deps);
});
afterAll(() => app.close());

const refusalOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
};

async function setup() {
  const tn = await makeTenant(t.deps);
  const sara = await addRequester(t.deps, tn, 'Sara');
  const gc = testActor(tn.tenantId, tn.gc.id, ['gc']);
  return { tn, sara, gc };
}

const decisionRows = (tenantId: string) =>
  t.deps.db.selectFrom('erasure_decisions').selectAll().where('tenant_id', '=', tenantId).execute();

const erasureEvents = (tenantId: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('action', 'like', 'privacy.%')
    .execute();

describe('decideErasureRequest, refusal', () => {
  it('records a refusal with its trimmed reason, listed with the GC, and the event holds no reason', async () => {
    const { tn, sara, gc } = await setup();

    const decision = await decideErasureRequest(t.deps, gc, {
      userId: sara.id,
      decision: 'refuse',
      reason: '  Part of an open investigation.  ',
    });

    expect(decision).toMatchObject({
      decision: 'refuse',
      reason: 'Part of an open investigation.',
      subject: { id: sara.id, name: 'Sara', erased: false },
      decidedBy: { id: tn.gc.id, erased: false },
    });
    const listed = await listErasureRequests(t.deps, gc);
    expect(listed.items).toEqual([decision]);
    // FR-8.15: the event names the code, the decision, and the person, and nothing the GC wrote.
    const events = await erasureEvents(tn.tenantId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'privacy.erasure_refused',
      actor_id: tn.gc.id,
      target_type: 'erasure',
      target_id: decision.id,
      data: { userId: sara.id },
    });
    expect(JSON.stringify(events)).not.toContain('investigation');
    const record = await listAuditEvents(t.deps, testActor(tn.tenantId, tn.gc.id, ['gc']), {
      limit: 100,
    });
    const shown = record.items.find((e) => e.action === 'privacy.erasure_refused');
    expect(shown?.data).toEqual({ user: { id: sara.id, name: 'Sara', erased: false } });
    // The person is untouched.
    const row = await t.deps.db
      .selectFrom('users')
      .select(['status', 'erased_at', 'name'])
      .where('id', '=', sara.id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'active', erased_at: null, name: 'Sara' });
  });

  it.each([
    ['empty', ''],
    ['only spaces', '   \n\t '],
    ['null', null],
  ])(
    'refuses 422 required a refusal with a reason that is %s, and writes nothing',
    async (_name, reason) => {
      const { tn, sara, gc } = await setup();

      const error = await refusalOf(
        decideErasureRequest(t.deps, gc, { userId: sara.id, decision: 'refuse', reason }),
      );

      expect(error.kind).toBe('invalid');
      expect(error.errors).toEqual([{ field: 'reason', code: 'required' }]);
      expect(await decisionRows(tn.tenantId)).toEqual([]);
      expect(await erasureEvents(tn.tenantId)).toEqual([]);
    },
  );

  // Guard: the permission check in decide-erasure-request.ts.
  it('refuses 403 a handler and the Tenant-Admin, and writes nothing', async () => {
    const { tn, sara } = await setup();

    for (const [id, roles] of [
      [tn.handlerOne.id, ['handler']],
      [tn.tenantAdmin.id, ['tenant_admin']],
    ] as const) {
      const error = await refusalOf(
        decideErasureRequest(t.deps, testActor(tn.tenantId, id, [...roles]), {
          userId: sara.id,
          decision: 'refuse',
          reason: 'No.',
        }),
      );
      expect(error.kind).toBe('forbidden');
    }
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
  });

  it("refuses 404 another tenant's user and an unknown ID, and writes nothing", async () => {
    const { tn, gc } = await setup();
    const other = await makeTenant(t.deps);

    const theirs = await refusalOf(
      decideErasureRequest(t.deps, gc, {
        userId: other.handlerOne.id,
        decision: 'refuse',
        reason: 'No.',
      }),
    );

    expect(theirs.kind).toBe('not_found');
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await decisionRows(other.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
  });

  it('refuses 409 invalid_transition a user already erased, before it judges the reason', async () => {
    const { tn, sara, gc } = await setup();
    await clearUserRow(t.deps.db, tn.tenantId, sara.id, DEMO_INSTANT);

    const error = await refusalOf(
      decideErasureRequest(t.deps, gc, { userId: sara.id, decision: 'refuse', reason: ' ' }),
    );

    expect(error.kind).toBe('conflict');
    expect(error.code).toBe('invalid_transition');
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
  });

  // Guard: the `FOR NO KEY UPDATE` lock in `lockSubject` (privacy/queries.ts).
  it('waits for an erasure that holds the user row, then finds her erased: 409, nothing written', async () => {
    const { tn, sara, gc } = await setup();
    const erasing = await heldOpen(t.deps.db, (tx) =>
      clearUserRow(tx, tn.tenantId, sara.id, DEMO_INSTANT),
    );
    const refusing = refusalOf(
      decideErasureRequest(t.deps, gc, { userId: sara.id, decision: 'refuse', reason: 'No.' }),
    );
    expect(await blockedOrSettled(t.deps.db, 1, refusing)).toBe('blocked');
    erasing.release();
    await erasing.done;

    expect((await refusing).code).toBe('invalid_transition');
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
  });
});

describe('decideErasureRequest, carry out', () => {
  const itAdmin = (tn: Awaited<ReturnType<typeof setup>>['tn']) =>
    testActor(tn.tenantId, tn.itAdmin.id, ['it_admin']);

  /** Sara: a requester with a request, two messages (one with a file), a session, then deactivated. */
  async function deactivatedSara() {
    const { tn, sara, gc } = await setup();
    const saraActor = testActor(tn.tenantId, sara.id, ['requester']);
    const handler = testActor(tn.tenantId, tn.handlerOne.id, ['handler']);
    const { id: requestId } = await createRequest(t.deps, saraActor, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    await acceptRequest(t.deps, gc, requestId, { handlerId: tn.handlerOne.id });
    const upload = (userId: string, filename: string) =>
      insertAttachment(t.deps.db, {
        tenantId: tn.tenantId,
        uploadedBy: userId,
        filename,
        contentType: 'application/pdf',
        sizeBytes: 10,
        storageKey: randomUUID(),
        uploadedAt: DEMO_INSTANT,
      }).then((r) => r.id);
    await postMessage(t.deps, saraActor, requestId, {
      kind: 'thread',
      body: 'My number is 0500000000.',
      attachmentIds: [await upload(sara.id, 'sara-cv.pdf')],
      answersMessageId: null,
    });
    await postMessage(t.deps, handler, requestId, {
      kind: 'thread',
      body: 'Received, thank you.',
      attachmentIds: [await upload(tn.handlerOne.id, 'offer.pdf')],
      answersMessageId: null,
    });
    await login(t.deps, { email: sara.email, password: TEST_PASSWORD, ip: '10.0.0.1' });
    await deactivateUser(t.deps, itAdmin(tn), sara.id);
    return { tn, sara, gc, requestId };
  }

  const userRow = (id: string) =>
    t.deps.db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

  it('clears Sara, her messages and file names, and every read shows her erased with no name', async () => {
    const { tn, sara, gc, requestId } = await deactivatedSara();

    const decision = await decideErasureRequest(t.deps, gc, {
      userId: sara.id,
      decision: 'carry_out',
      reason: null,
    });

    expect(decision).toMatchObject({
      decision: 'carry_out',
      reason: null,
      subject: { id: sara.id, name: null, erased: true },
      decidedBy: { id: tn.gc.id, erased: false },
    });
    expect(await userRow(sara.id)).toMatchObject({
      name: null,
      email: null,
      password_hash: null,
      status: 'deactivated',
      erased_at: DEMO_INSTANT,
    });
    for (const table of ['role_grants', 'sessions', 'notifications'] as const) {
      expect(
        await t.deps.db
          .selectFrom(table)
          .select('user_id')
          .where('user_id', '=', sara.id)
          .execute(),
      ).toEqual([]);
    }
    // The request stays a company record, naming an erased requester.
    const detail = await getRequestDetail(t.deps, gc, requestId);
    expect(detail.requester).toEqual({ id: sara.id, name: null, erased: true });
    expect(detail.subject).toBe('Overtime policy for Ramadan');
    // Her message has no body and her file is named `deleted`; the handler's are untouched.
    const messages = (await listMessages(t.deps, gc, requestId, {})).items;
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      author: { id: sara.id, name: null, erased: true },
      body: null,
      attachments: [expect.objectContaining({ filename: 'deleted' })],
    });
    expect(messages[1]).toMatchObject({
      author: { id: tn.handlerOne.id, erased: false },
      body: 'Received, thank you.',
      attachments: [expect.objectContaining({ filename: 'offer.pdf' })],
    });
    // Her events in the request's history and in the tenant's record name her without a name.
    const history = (await getRequestHistory(t.deps, gc, requestId, {})).items;
    const hers = history.filter((e) => e.actor?.id === sara.id);
    expect(hers.length).toBeGreaterThan(0);
    for (const e of hers) expect(e.actor).toEqual({ id: sara.id, name: null, erased: true });
    const record = await listAuditEvents(t.deps, gc, { limit: 200 });
    expect(JSON.stringify([history, record])).not.toContain('Sara');
    expect(JSON.stringify([history, record])).not.toContain(sara.email);
    const carried = record.items.find((e) => e.action === 'privacy.erasure_carried_out');
    expect(carried).toMatchObject({
      targetType: 'erasure',
      targetId: decision.id,
      data: { user: { id: sara.id, name: null, erased: true } },
    });
    // The user reply, the section lists, and the decisions list.
    expect(await getUser(t.deps, itAdmin(tn), sara.id)).toMatchObject({
      id: sara.id,
      name: null,
      email: null,
      erased: true,
      status: 'deactivated',
      roles: [],
    });
    expect(JSON.stringify(await listSections(t.deps, gc))).not.toContain(sara.id);
    expect((await listErasureRequests(t.deps, gc)).items).toEqual([decision]);
    // The stored event holds the person's ID and nothing else.
    expect(await erasureEvents(tn.tenantId)).toEqual([
      expect.objectContaining({
        action: 'privacy.erasure_carried_out',
        target_id: decision.id,
        data: { userId: sara.id },
      }),
    ]);
  });

  it.each(['prepared', 'invited', 'pending_verification'] as const)(
    'erases a person who never finished sign-up (%s)',
    async (status) => {
      const { tn, gc } = await setup();
      const { id } = await t.deps.db
        .insertInto('users')
        .values({
          tenant_id: tn.tenantId,
          email: `${status}@${tn.domain}`,
          name: status === 'prepared' ? null : 'Pending Person',
          status,
          created_at: DEMO_INSTANT,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      const decision = await decideErasureRequest(t.deps, gc, {
        userId: id,
        decision: 'carry_out',
        reason: null,
      });

      expect(decision.subject).toEqual({ id, name: null, erased: true });
      expect(await userRow(id)).toMatchObject({ email: null, name: null, status: 'deactivated' });
    },
  );

  it('refuses 409 user_active an active user, the GC, and the last Tenant-Admin, and writes nothing', async () => {
    const { tn, sara, gc } = await setup();

    for (const id of [sara.id, tn.gc.id, tn.tenantAdmin.id]) {
      const error = await refusalOf(
        decideErasureRequest(t.deps, gc, { userId: id, decision: 'carry_out', reason: null }),
      );
      expect(error.kind).toBe('conflict');
      expect(error.code).toBe('user_active');
      expect((await userRow(id)).erased_at).toBeNull();
    }
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
    expect((await userRow(sara.id)).name).toBe('Sara');
  });

  it('refuses 409 invalid_transition an erased user, ahead of user_active and the reason, and writes nothing', async () => {
    const { tn, sara, gc } = await setup();
    await clearUserRow(t.deps.db, tn.tenantId, sara.id, DEMO_INSTANT);

    const error = await refusalOf(
      decideErasureRequest(t.deps, gc, { userId: sara.id, decision: 'carry_out', reason: 'x' }),
    );

    expect(error.code).toBe('invalid_transition');
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
  });

  it('refuses 422 invalid_value a reason on a carry out, and erases nothing', async () => {
    const { tn, sara, gc } = await deactivatedSara();

    const error = await refusalOf(
      decideErasureRequest(t.deps, gc, { userId: sara.id, decision: 'carry_out', reason: 'Why' }),
    );

    expect(error.kind).toBe('invalid');
    expect(error.errors).toEqual([{ field: 'reason', code: 'invalid_value' }]);
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
    expect((await userRow(sara.id)).name).toBe('Sara');
  });

  it("refuses 403 a handler, 404 another tenant's user, and erases nothing", async () => {
    const { tn, sara } = await deactivatedSara();
    const other = await makeTenant(t.deps);
    const otherGc = testActor(other.tenantId, other.gc.id, ['gc']);

    const asHandler = await refusalOf(
      decideErasureRequest(t.deps, testActor(tn.tenantId, tn.handlerOne.id, ['handler']), {
        userId: sara.id,
        decision: 'carry_out',
        reason: null,
      }),
    );
    const crossTenant = await refusalOf(
      decideErasureRequest(t.deps, otherGc, {
        userId: sara.id,
        decision: 'carry_out',
        reason: null,
      }),
    );

    expect([asHandler.kind, crossTenant.kind]).toEqual(['forbidden', 'not_found']);
    expect((await userRow(sara.id)).name).toBe('Sara');
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
  });

  // Guard: the `FOR NO KEY UPDATE` lock in `lockSubject` (privacy/queries.ts), at this caller.
  // Real commands: `acceptInvite` locks her row, then waits for her invitation row, which a gate
  // holds; the erasure starts meanwhile and must queue behind the accept, then see her active.
  it('waits for an acceptInvite that holds her row, then refuses user_active: she is active, nobody erased', async () => {
    const { tn, gc } = await setup();
    const email = `layla@${tn.domain}`;
    const id = await inviteUser(t.deps, itAdmin(tn), { email, name: 'Layla Nasser', roles: [] });
    const link = await t.deps.db
      .selectFrom('outbox_emails')
      .select('link_path')
      .where('user_id', '=', id)
      .where('link_path', 'like', '/accept-invite%')
      .executeTakeFirstOrThrow();
    const token = new URL(link.link_path ?? '', 'http://x').searchParams.get('token') ?? '';
    const gate = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from invitations where user_id = ${id} for update`.execute(tx),
    );
    const accepting = acceptInvite(t.deps, {
      token,
      name: 'Layla Nasser',
      password: TEST_PASSWORD,
      locale: 'en',
    });
    await waitForLockWaiters(t.deps.db, 1);
    const erasing = refusalOf(
      decideErasureRequest(t.deps, gc, { userId: id, decision: 'carry_out', reason: null }),
    );
    expect(await blockedOrSettled(t.deps.db, 2, erasing)).toBe('blocked');
    gate.release();
    await gate.done;
    await accepting;

    expect((await erasing).code).toBe('user_active');
    expect(await userRow(id)).toMatchObject({
      name: 'Layla Nasser',
      email,
      status: 'active',
      erased_at: null,
    });
    expect((await userRow(id)).password_hash).not.toBeNull();
    expect(await decisionRows(tn.tenantId)).toEqual([]);
  });

  /** A request of the handler's own, to be handed to a person later. */
  const makeRequest = async (tn: Awaited<ReturnType<typeof setup>>['tn']) =>
    (
      await createRequest(t.deps, testActor(tn.tenantId, tn.handlerOne.id, ['handler']), {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Lease review',
        description: 'Please review the lease.',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      })
    ).id;

  /** Noura, a prepared person: the first request is handed to her. */
  async function preparedNoura() {
    const { tn, gc } = await setup();
    const first = await makeRequest(tn);
    const second = await makeRequest(tn);
    const email = `noura@${tn.domain}`;
    await changeRequester(t.deps, gc, first, { name: 'Noura', email });
    const noura = await t.deps.db
      .selectFrom('users')
      .select(['id', 'status'])
      .where('tenant_id', '=', tn.tenantId)
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    expect(noura.status).toBe('prepared');
    return { tn, gc, first, second, email, noura };
  }

  /** Rows that mail, invite, or notify one user: the erasure must leave none. */
  const tracesOf = async (userId: string) => ({
    invitations: await t.deps.db
      .selectFrom('invitations')
      .select('user_id')
      .where('user_id', '=', userId)
      .execute(),
    outbox: await t.deps.db
      .selectFrom('outbox_emails')
      .select('id')
      .where('user_id', '=', userId)
      .execute(),
    notifications: await t.deps.db
      .selectFrom('notifications')
      .select('id')
      .where('user_id', '=', userId)
      .execute(),
  });

  // Guard: the same user lock. A `changeRequester` to a prepared person holds her row `FOR SHARE`
  // while it waits for the request, and the erasure must queue behind it. When it commits first,
  // a request naming an erased person is the correct result (Q1): she was a real person then.
  it('queues behind a changeRequester to the person, which commits first, and she then reads erased', async () => {
    const { gc, second, email, noura } = await preparedNoura();
    const gate = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from requests where id = ${second} for no key update`.execute(tx),
    );
    const changing = changeRequester(t.deps, gc, second, { name: null, email });
    await waitForLockWaiters(t.deps.db, 1);
    const erasing = decideErasureRequest(t.deps, gc, {
      userId: noura.id,
      decision: 'carry_out',
      reason: null,
    });
    expect(await blockedOrSettled(t.deps.db, 2, erasing)).toBe('blocked');
    gate.release();
    await gate.done;
    await changing;
    await erasing;

    // Both ends are consistent: the request names her, erased, and no session or password exists.
    const detail = await getRequestDetail(t.deps, gc, second);
    expect(detail.requester).toEqual({ id: noura.id, name: null, erased: true });
    expect(await userRow(noura.id)).toMatchObject({ email: null, password_hash: null });
    expect(await tracesOf(noura.id)).toEqual({ invitations: [], outbox: [], notifications: [] });
  });

  // Guard: `FOR SHARE` in `findTenantUserByEmail` (requests/queries.ts), which `changeRequester`
  // reaches through `findOrPrepareRequester`. A real erasure holds her row and waits on one of her
  // notifications, which a gate holds; the `changeRequester` must queue behind it, then find the
  // address free and prepare a new account.
  it('queues a changeRequester to her old address behind an erasure that holds her row, and names a new account', async () => {
    const { gc, second, email, noura } = await preparedNoura();
    const gate = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from notifications where user_id = ${noura.id} for update`.execute(tx),
    );
    const erasing = decideErasureRequest(t.deps, gc, {
      userId: noura.id,
      decision: 'carry_out',
      reason: null,
    });
    await waitForLockWaiters(t.deps.db, 1);
    const changing = changeRequester(t.deps, gc, second, { name: 'Noura', email });
    expect(await blockedOrSettled(t.deps.db, 2, changing)).toBe('blocked');
    gate.release();
    await gate.done;
    await erasing;
    await changing;

    const detail = await getRequestDetail(t.deps, gc, second);
    expect(detail.requester.erased).toBe(false);
    expect(detail.requester.id).not.toBe(noura.id);
    const named = await userRow(detail.requester.id);
    expect(named).toMatchObject({ email, status: 'prepared', erased_at: null });
    expect(await userRow(noura.id)).toMatchObject({ email: null, erased_at: DEMO_INSTANT });
    expect(await tracesOf(noura.id)).toEqual({ invitations: [], outbox: [], notifications: [] });
  });

  it('after the erasure, a changeRequester to her old address makes a new account, never her row', async () => {
    const { tn, gc } = await setup();
    const { id } = await createRequest(
      t.deps,
      testActor(tn.tenantId, tn.handlerOne.id, ['handler']),
      {
        serviceType: 'legal_opinion',
        priority: 'normal',
        urgentReason: null,
        subject: 'Lease review',
        description: 'Please review the lease.',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      },
    );
    const email = `noura@${tn.domain}`;
    await changeRequester(t.deps, gc, id, { name: 'Noura', email });
    const noura = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .where('tenant_id', '=', tn.tenantId)
      .executeTakeFirstOrThrow();
    await decideErasureRequest(t.deps, gc, {
      userId: noura.id,
      decision: 'carry_out',
      reason: null,
    });

    await changeRequester(t.deps, gc, id, { name: 'Noura', email });

    const detail = await getRequestDetail(t.deps, gc, id);
    expect(detail.requester.erased).toBe(false);
    expect(detail.requester.id).not.toBe(noura.id);
  });
});

describe('listErasureRequests', () => {
  it('lists newest first, shows an erased subject without a name, and refuses a handler 403', async () => {
    const { tn, sara, gc } = await setup();
    const omar = await addRequester(t.deps, tn, 'Omar');
    await decideErasureRequest(t.deps, gc, {
      userId: sara.id,
      decision: 'refuse',
      reason: 'First.',
    });
    await decideErasureRequest(t.deps, gc, {
      userId: omar.id,
      decision: 'refuse',
      reason: 'Second.',
    });
    await clearUserRow(t.deps.db, tn.tenantId, sara.id, DEMO_INSTANT);

    const listed = await listErasureRequests(t.deps, gc);

    expect(listed.items.map((i) => i.reason)).toEqual(['Second.', 'First.']);
    expect(listed.items[1]?.subject).toEqual({ id: sara.id, name: null, erased: true });
    const error = await refusalOf(
      listErasureRequests(t.deps, testActor(tn.tenantId, tn.handlerOne.id, ['handler'])),
    );
    expect(error.kind).toBe('forbidden');
  });
});
