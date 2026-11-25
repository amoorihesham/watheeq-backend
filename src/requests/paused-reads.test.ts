import { describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { addRequester, makeTenant } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { acceptRequest } from './commands/accept-request.ts';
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
    const question = await t.deps.db
      .insertInto('messages')
      .values({
        tenant_id: tenant.tenantId,
        request_id: id,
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
        request_id: id,
        kind: 'requester',
        started_at: DEMO_INSTANT,
        ended_at: null,
        next_hearing_date: null,
        question_message_id: question.id,
      })
      .execute();

    const detail = await getRequestDetail(
      t.deps,
      actorOf(tenant.tenantId, sara.id, 'requester'),
      id,
    );

    expect(detail.clock).toBeNull();
    expect(detail.openQuestion).toEqual({
      messageId: question.id,
      askedAt: DEMO_INSTANT.toISOString(),
    });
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
    expect(tables.filter((query) => query.includes('"clock_pauses"'))).toHaveLength(1);
    assertMatchesContract('listRequests', {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(page),
    });
  });
});
