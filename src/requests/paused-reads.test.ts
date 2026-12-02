import { describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { addRequester, makeTenant } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { fixedNow } from '../platform/time/now.ts';
import { acceptRequest } from './commands/accept-request.ts';
import { closeRequest } from './commands/close-request.ts';
import { listRequests } from './list-requests.ts';
import { allocateReference, insertRequest } from './queries.ts';
import { getRequestDetail } from './request-detail.ts';

const t = useTestDeps();

function actorOf(tenantId: string, userId: string, role: Role): Actor {
  return { tenantId, userId, roles: [role], permissions: permissionsOf([role]) };
}

/** An open litigation_case, accepted at the pinned instant. Pauses are inserted by hand below. */
async function openRequest(tenant: Awaited<ReturnType<typeof makeTenant>>, requesterId: string) {
  const db = t.deps.db;
  const { id } = await insertRequest(db, {
    tenantId: tenant.tenantId,
    reference: await allocateReference(db, tenant.tenantId, DEMO_INSTANT),
    requesterId,
    loggedBy: null,
    channel: null,
    state: 'waiting_triage',
    serviceType: 'litigation_case',
    definitionVersion: 1,
    stageKey: 'new',
    noticeMinutes: 480,
    priority: 'normal',
    urgentReason: null,
    subject: 'Subject',
    description: 'Description',
    submittedAt: DEMO_INSTANT,
  });
  await acceptRequest(t.deps, actorOf(tenant.tenantId, tenant.gc.id, 'gc'), id, {
    handlerId: tenant.handlerOne.id,
  });
  return id;
}

function courtPause(tenantId: string, requestId: string) {
  return t.deps.db
    .insertInto('clock_pauses')
    .values({
      tenant_id: tenantId,
      request_id: requestId,
      kind: 'court',
      started_at: DEMO_INSTANT,
      ended_at: null,
      next_hearing_date: '2026-12-01',
      question_message_id: null,
    })
    .execute();
}

/** A question from the handler and the requester pause it opened; returns the question's id. */
async function requesterPause(tenant: Awaited<ReturnType<typeof makeTenant>>, requestId: string) {
  const question = await t.deps.db
    .insertInto('messages')
    .values({
      tenant_id: tenant.tenantId,
      request_id: requestId,
      author_id: tenant.handlerOne.id,
      kind: 'question',
      body: 'Which contract?',
      answers_message_id: null,
      send_back_from_stage_key: null,
      send_back_to_stage_key: null,
      created_at: DEMO_INSTANT,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await t.deps.db
    .insertInto('clock_pauses')
    .values({
      tenant_id: tenant.tenantId,
      request_id: requestId,
      kind: 'requester',
      started_at: DEMO_INSTANT,
      ended_at: null,
      next_hearing_date: null,
      question_message_id: question.id,
    })
    .execute();
  return question.id;
}

describe('reading pauses', () => {
  it('shows a paused clock with no deadline, and openQuestion null for a court wait', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const id = await openRequest(tenant, sara.id);
    await courtPause(tenant.tenantId, id);

    const detail = await getRequestDetail(
      t.deps,
      actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler'),
      id,
    );

    expect(detail.clock).toMatchObject({
      deadlineAt: null,
      pause: { kind: 'court', since: DEMO_INSTANT.toISOString(), nextHearingDate: '2026-12-01' },
    });
    expect(detail.openQuestion).toBeNull();
    assertMatchesContract('getRequest', {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(detail),
    });
  });

  it('gives the requester the open question but no clock', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const id = await openRequest(tenant, sara.id);
    const questionId = await requesterPause(tenant, id);

    const detail = await getRequestDetail(
      t.deps,
      actorOf(tenant.tenantId, sara.id, 'requester'),
      id,
    );

    expect(detail.clock).toBeNull();
    expect(detail.openQuestion).toEqual({
      messageId: questionId,
      askedAt: DEMO_INSTANT.toISOString(),
    });
    assertMatchesContract('getRequest', {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(detail),
    });
  });

  it('gives the handler the same open question, with a paused clock', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const id = await openRequest(tenant, sara.id);
    const questionId = await requesterPause(tenant, id);

    const detail = await getRequestDetail(
      t.deps,
      actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler'),
      id,
    );

    expect(detail.openQuestion).toEqual({
      messageId: questionId,
      askedAt: DEMO_INSTANT.toISOString(),
    });
    expect(detail.clock).toMatchObject({
      deadlineAt: null,
      pause: { kind: 'requester', since: DEMO_INSTANT.toISOString() },
    });
    assertMatchesContract('getRequest', {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(detail),
    });
  });

  it('gives no open question once the request is closed, even with its pause still open', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const id = await openRequest(tenant, sara.id);
    await requesterPause(tenant, id);
    await closeRequest(t.deps, actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler'), id, {
      outcome: 'withdrawn',
    });

    const detail = await getRequestDetail(
      t.deps,
      actorOf(tenant.tenantId, sara.id, 'requester'),
      id,
    );

    expect(detail.state).toBe('closed');
    expect(detail.openQuestion).toBeNull();
    const page = await listRequests(t.deps, actorOf(tenant.tenantId, sara.id, 'requester'), {
      queue: 'mine',
    });
    expect(page.items.map((item) => [item.id, item.openQuestion])).toEqual([[id, null]]);
  });

  it('gives the list the same open question as the detail, for the requester and for legal', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const id = await openRequest(tenant, sara.id);
    const questionId = await requesterPause(tenant, id);
    const asked = { messageId: questionId, askedAt: DEMO_INSTANT.toISOString() };

    for (const actor of [
      actorOf(tenant.tenantId, sara.id, 'requester'),
      actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler'),
      actorOf(tenant.tenantId, tenant.gc.id, 'gc'),
    ]) {
      const page = await listRequests(t.deps, actor, {});
      expect(page.items.map((item) => [item.id, item.openQuestion])).toEqual([[id, asked]]);
      expect((await getRequestDetail(t.deps, actor, id)).openQuestion).toEqual(asked);
    }
  });

  it('reads the pauses of a list page of 20 paused requests with one query', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    for (let i = 0; i < 20; i++) {
      await courtPause(tenant.tenantId, await openRequest(tenant, sara.id));
    }

    // A plugin that sees every query the list sends, so the test counts them instead of guessing.
    const tables: string[] = [];
    const counting = t.deps.db.withPlugin({
      transformQuery: ({ node }) => {
        tables.push(JSON.stringify(node));
        return node;
      },
      transformResult: async ({ result }) => result,
    });

    const page = await listRequests(
      { ...t.deps, db: counting },
      actorOf(tenant.tenantId, tenant.gc.id, 'gc'),
      { queue: 'open', limit: 20 },
    );

    expect(page.items).toHaveLength(20);
    expect(page.items.every((item) => item.clock?.pause?.kind === 'court')).toBe(true);
    expect(page.items.every((item) => item.clock?.deadlineAt === null)).toBe(true);
    // A court wait is not a question.
    expect(page.items.every((item) => item.openQuestion === null)).toBe(true);
    expect(tables.filter((query) => query.includes('"clock_pauses"'))).toHaveLength(1);
    assertMatchesContract('listRequests', {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(page),
    });
  });

  it("reads the open questions of a requester's page of 20 with one pause query (NFR-10)", async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const asked = new Map<string, string>();
    for (let i = 0; i < 20; i++) {
      const id = await openRequest(tenant, sara.id);
      asked.set(id, await requesterPause(tenant, id));
    }

    const tables: string[] = [];
    const counting = t.deps.db.withPlugin({
      transformQuery: ({ node }) => {
        tables.push(JSON.stringify(node));
        return node;
      },
      transformResult: async ({ result }) => result,
    });

    const page = await listRequests(
      { ...t.deps, db: counting },
      actorOf(tenant.tenantId, sara.id, 'requester'),
      { queue: 'mine', limit: 20 },
    );

    expect(page.items).toHaveLength(20);
    expect(page.items.every((item) => item.clock === null)).toBe(true);
    expect(page.items.map((item) => item.openQuestion)).toEqual(
      page.items.map((item) => ({
        messageId: asked.get(item.id),
        askedAt: DEMO_INSTANT.toISOString(),
      })),
    );
    expect(tables.filter((query) => query.includes('"clock_pauses"'))).toHaveLength(1);
    assertMatchesContract('listRequests', {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(page),
    });
  });
});

describe('the paused queues', () => {
  async function queueIds(actor: Actor, queue: 'paused_requester' | 'paused_court', deps = t.deps) {
    const page = await listRequests(deps, actor, { queue, limit: 100 });
    assertMatchesContract('listRequests', {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(page),
    });
    return page.items.map((item) => item.id);
  }

  async function submittedAt(id: string, at: Date) {
    await t.deps.db
      .updateTable('requests')
      .set({ submitted_at: at })
      .where('id', '=', id)
      .execute();
  }

  it('lists exactly the requests with an open pause of its kind, newest first', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const court1 = await openRequest(tenant, sara.id);
    const court2 = await openRequest(tenant, sara.id);
    const asked = await openRequest(tenant, sara.id);
    await openRequest(tenant, sara.id);
    await courtPause(tenant.tenantId, court1);
    await courtPause(tenant.tenantId, court2);
    await requesterPause(tenant, asked);
    await submittedAt(court1, new Date('2026-11-01T07:00:00Z'));
    await submittedAt(court2, new Date('2026-11-02T07:00:00Z'));
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');

    expect(await queueIds(gc, 'paused_court')).toEqual([court2, court1]);
    expect(await queueIds(gc, 'paused_requester')).toEqual([asked]);
  });

  it('pages in SQL with no duplicates', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = await openRequest(tenant, sara.id);
      await courtPause(tenant.tenantId, id);
      ids.push(id);
    }
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listRequests(t.deps, gc, {
        queue: 'paused_court',
        limit: 2,
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    expect([...seen].sort()).toEqual([...ids].sort());
    expect(new Set(seen).size).toBe(5);
  });

  it('drops a request once its pause has ended', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const id = await openRequest(tenant, sara.id);
    await courtPause(tenant.tenantId, id);
    await t.deps.db
      .updateTable('clock_pauses')
      .set({ ended_at: new Date(DEMO_INSTANT.getTime() + 3_600_000) })
      .where('request_id', '=', id)
      .execute();

    expect(await queueIds(actorOf(tenant.tenantId, tenant.gc.id, 'gc'), 'paused_court')).toEqual(
      [],
    );
  });

  it('shows a handler only the paused requests assigned to them, and never a closed one', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const mine = await openRequest(tenant, sara.id);
    const other = await openRequest(tenant, sara.id);
    const closed = await openRequest(tenant, sara.id);
    for (const id of [mine, other, closed]) await courtPause(tenant.tenantId, id);
    await t.deps.db
      .updateTable('requests')
      .set({ handler_id: tenant.handlerTwo.id })
      .where('id', '=', other)
      .execute();
    await closeRequest(t.deps, actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler'), closed, {
      outcome: 'withdrawn',
    });

    expect(
      await queueIds(actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler'), 'paused_court'),
    ).toEqual([mine]);
    expect(await queueIds(actorOf(tenant.tenantId, tenant.gc.id, 'gc'), 'paused_court')).toEqual(
      [other, mine].sort().reverse(),
    );
  });

  it('refuses a requester', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    for (const queue of ['paused_requester', 'paused_court'] as const) {
      await expect(
        listRequests(t.deps, actorOf(tenant.tenantId, sara.id, 'requester'), { queue }),
      ).rejects.toMatchObject({ kind: 'forbidden' });
    }
  });

  it('lists a request that was already overdue when it paused, still overdue', async () => {
    const tenant = await makeTenant(t.deps);
    const sara = await addRequester(t.deps, tenant, 'Sara');
    const id = await openRequest(tenant, sara.id);
    const later = new Date(DEMO_INSTANT.getTime() + 90 * 24 * 3_600_000);
    await t.deps.db
      .insertInto('clock_pauses')
      .values({
        tenant_id: tenant.tenantId,
        request_id: id,
        kind: 'court',
        started_at: later,
        ended_at: null,
        next_hearing_date: '2027-03-01',
        question_message_id: null,
      })
      .execute();
    const deps = { ...t.deps, now: fixedNow(new Date(later.getTime() + 3_600_000)) };
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');

    const page = await listRequests(deps, gc, { queue: 'paused_court' });

    expect(page.items.map((item) => [item.id, item.clock?.status, item.clock?.deadlineAt])).toEqual(
      [[id, 'overdue', null]],
    );
  });
});
