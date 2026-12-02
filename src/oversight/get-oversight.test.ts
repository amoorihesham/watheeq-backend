import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { submitRequest } from '../../test/support/requests.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { fixedNow } from '../platform/time/now.ts';
import { acceptRequest } from '../requests/commands/accept-request.ts';
import type { RequestQueue } from '../requests/core/queues.ts';
import { listRequests } from '../requests/list-requests.ts';
import { getOversight } from './get-oversight.ts';

const t = useTestDeps();
const MINUTE = 60_000;
const at = (minutes: number) => new Date(DEMO_INSTANT.getTime() + minutes * MINUTE);

const actorOf = (tenantId: string, userId: string, role: Role): Actor => ({
  tenantId,
  userId,
  roles: [role],
  permissions: permissionsOf([role]),
});

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let people = 0;

/** An open request accepted at the demo instant, its SLA set so the fraction at `now` is exact. */
async function openWith(
  tenant: Tenant,
  slaMinutes: number,
  handlerId: string,
  priority: 'normal' | 'urgent' = 'normal',
) {
  const { id } = await submitRequest(t.deps, tenant, `Person${people++}`);
  await acceptRequest(t.deps, actorOf(tenant.tenantId, tenant.gc.id, 'gc'), id, { handlerId });
  await t.deps.db
    .updateTable('requests')
    .set({
      sla_minutes: slaMinutes,
      confirmed_priority: priority,
      confirmed_urgent_reason: priority === 'urgent' ? 'Hearing next week' : null,
    })
    .where('id', '=', id)
    .execute();
  return id;
}

async function pauseFrom(
  tenant: Tenant,
  requestId: string,
  kind: 'requester' | 'court',
  from: Date,
) {
  // A requester pause is opened by a question, which the table requires it to point at.
  const question =
    kind === 'requester'
      ? await t.deps.db
          .insertInto('messages')
          .values({
            tenant_id: tenant.tenantId,
            request_id: requestId,
            author_id: tenant.handlerOne.id,
            kind: 'question',
            body: 'Which contract?',
            answers_message_id: null,
            send_back_from_stage_key: null,
            created_at: from,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      : null;
  await t.deps.db
    .insertInto('clock_pauses')
    .values({
      tenant_id: tenant.tenantId,
      request_id: requestId,
      kind,
      started_at: from,
      ended_at: null,
      next_hearing_date: kind === 'court' ? '2026-12-01' : null,
      question_message_id: question?.id ?? null,
    })
    .execute();
}

/** Two handlers, seven open requests of every status, two waiting in triage, and another tenant's. */
async function plant() {
  const tenant = await makeTenant(t.deps);
  const one = tenant.handlerOne.id;
  const two = tenant.handlerTwo.id;
  await openWith(tenant, 300, one);
  await openWith(tenant, 100, one); // exactly 0.7 at minute 70: at risk
  await openWith(tenant, 69, one, 'urgent'); // overdue
  await openWith(tenant, 70, two); // at the deadline: at risk
  await openWith(tenant, 10, two); // overdue
  const court = await openWith(tenant, 100, two);
  await pauseFrom(tenant, court, 'court', at(30)); // 0.3 when paused: on track
  const requester = await openWith(tenant, 60, two);
  await pauseFrom(tenant, requester, 'requester', at(65)); // overdue when paused: stays overdue

  const late = await submitRequest(t.deps, tenant, `Person${people++}`);
  await submitRequest(t.deps, tenant, `Person${people++}`);
  await t.deps.db
    .updateTable('requests')
    .set({ notice_minutes: 10 })
    .where('id', '=', late.id)
    .execute();

  // Another tenant's requests must be in no figure.
  const other = await makeTenant(t.deps);
  await openWith(other, 10, other.handlerOne.id);
  await submitRequest(t.deps, other, `Person${people++}`);

  return { tenant, gc: actorOf(tenant.tenantId, tenant.gc.id, 'gc'), now: fixedNow(at(70)) };
}

describe('getOversight live figures', () => {
  it('counts what each queue of GET /requests lists, over the same data', async () => {
    const { gc, now } = await plant();
    const deps = { ...t.deps, now };

    const oversight = await getOversight(deps, gc);
    const listed = async (queue: RequestQueue) =>
      (await listRequests(deps, gc, { queue, limit: 100 })).items;

    const { counts } = oversight;
    expect(counts.waitingTriage).toBe((await listed('triage')).length);
    expect(counts.triageOverdue).toBe(
      (await listed('triage')).filter((item) => item.clock?.status === 'overdue').length,
    );
    expect(counts.open).toBe((await listed('open')).length);
    expect(counts.atRisk).toBe((await listed('at_risk')).length);
    expect(counts.overdue).toBe((await listed('overdue')).length);
    expect(counts.pausedOnRequester).toBe((await listed('paused_requester')).length);
    expect(counts.pausedOnCourt).toBe((await listed('paused_court')).length);
    // Guards the equalities above against two empty sides agreeing.
    expect(counts).toMatchObject({
      waitingTriage: 2,
      triageOverdue: 1,
      open: 7,
      atRisk: 2,
      overdue: 3,
      pausedOnRequester: 1,
      pausedOnCourt: 1,
    });
  });

  it('gives one workload row per handler, ordered by name, summing to the totals', async () => {
    const { tenant, gc, now } = await plant();

    const { counts, workload } = await getOversight({ ...t.deps, now }, gc);

    const names = await t.deps.db
      .selectFrom('users')
      .select(['id', 'name'])
      .where('id', 'in', [tenant.handlerOne.id, tenant.handlerTwo.id])
      .execute();
    const expected = [...names].sort((a, b) => ((a.name ?? '') < (b.name ?? '') ? -1 : 1));
    expect(workload.map((row) => row.handler.id)).toEqual(expected.map((h) => h.id));
    const rowOf = (id: string) => workload.find((row) => row.handler.id === id);
    expect(rowOf(tenant.handlerOne.id)).toMatchObject({
      openNormal: 2,
      openUrgent: 1,
      atRisk: 1,
      overdue: 1,
    });
    expect(rowOf(tenant.handlerTwo.id)).toMatchObject({
      openNormal: 4,
      openUrgent: 0,
      atRisk: 1,
      overdue: 2,
    });
    const sum = (pick: (row: (typeof workload)[number]) => number) =>
      workload.reduce((total, row) => total + pick(row), 0);
    expect(sum((row) => row.openNormal + row.openUrgent)).toBe(counts.open);
    expect(sum((row) => row.atRisk)).toBe(counts.atRisk);
    expect(sum((row) => row.overdue)).toBe(counts.overdue);
  });

  it('leaves out a handler with nothing open', async () => {
    const tenant = await makeTenant(t.deps);
    await openWith(tenant, 300, tenant.handlerOne.id);

    const { workload } = await getOversight(t.deps, actorOf(tenant.tenantId, tenant.gc.id, 'gc'));

    expect(workload.map((row) => row.handler.id)).toEqual([tenant.handlerOne.id]);
  });

  it.each(['handler', 'requester', 'section_manager', 'tenant_admin'] as const)(
    'refuses a %s with 403 forbidden',
    async (role) => {
      const tenant = await makeTenant(t.deps);

      await expect(
        getOversight(t.deps, actorOf(tenant.tenantId, tenant.handlerOne.id, role)),
      ).rejects.toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    },
  );
});
