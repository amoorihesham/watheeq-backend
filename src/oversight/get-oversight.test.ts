import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { submitRequest } from '../../test/support/requests.ts';
import {
  plantRequestInSameSectionOfAnotherTenant,
  seedSection,
} from '../../test/support/sections.ts';
import { addUser, makeTenant } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { fixedNow } from '../platform/time/now.ts';
import { acceptRequest } from '../requests/commands/accept-request.ts';
import { createRequest } from '../requests/commands/create-request.ts';
import { reassignRequest } from '../requests/commands/reassign-request.ts';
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

/**
 * Two sections over one tenant. Section A (manager Mona, handler Hana) holds three open requests
 * (overdue, at risk, on track, the last on a court pause) and section B (manager Nadia, handler
 * Hadi) holds two (overdue, on track); the GC also files one investigation to each handler, which
 * is never stamped, and one request waits in triage. At minute 70 the figures are worked out by hand.
 */
async function plantSections() {
  const tenant = await makeTenant(t.deps);
  const mona = await addUser(t.deps, tenant, 'MonaOver', 'section_manager');
  const nadia = await addUser(t.deps, tenant, 'NadiaOver', 'section_manager');
  const hana = await addUser(t.deps, tenant, 'HanaOver', 'handler');
  const hadi = await addUser(t.deps, tenant, 'HadiOver', 'handler');
  const a = await seedSection(t.deps, tenant.tenantId, 'Over A', {
    managerId: mona.id,
    handlerIds: [hana.id],
  });
  const b = await seedSection(t.deps, tenant.tenantId, 'Over B', {
    managerId: nadia.id,
    handlerIds: [hadi.id],
  });
  const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');

  await openWith(tenant, 10, hana.id, 'urgent'); // overdue
  await openWith(tenant, 100, hana.id); // at risk
  const court = await openWith(tenant, 300, hana.id);
  await pauseFrom(tenant, court, 'court', at(30));
  const moving = await openWith(tenant, 10, hadi.id); // overdue
  await openWith(tenant, 300, hadi.id);
  await submitRequest(t.deps, tenant, `Person${people++}`);

  const investigate = async (handlerId: string) =>
    createRequest(t.deps, gc, {
      serviceType: 'investigation',
      priority: 'normal',
      urgentReason: null,
      subject: 'Investigation',
      description: 'Logged on a call.',
      attachmentIds: [],
      onBehalfOf: {
        email: `inv${people++}@${tenant.domain}`,
        name: 'Caller',
        channel: 'call',
      },
      acceptNow: { handlerId },
    });

  return {
    tenant,
    gc,
    a,
    b,
    moving,
    hana,
    hadi,
    investigate,
    managerA: actorOf(tenant.tenantId, mona.id, 'section_manager'),
    managerB: actorOf(tenant.tenantId, nadia.id, 'section_manager'),
    deps: { ...t.deps, now: fixedNow(at(70)) },
  };
}

describe('getOversight for a section manager (T15)', () => {
  it('answers scope section with the section and counts exactly the queues of GET /requests', async () => {
    const f = await plantSections();
    await f.investigate(f.hana.id);
    await f.investigate(f.hadi.id);
    // A request the manager handles herself with no stamp: visible to her, in no section set.
    const own = await openWith(f.tenant, 10, f.managerA.userId);
    await t.deps.db
      .updateTable('requests')
      .set({ section_id: null })
      .where('id', '=', own)
      .execute();

    for (const [manager, sectionId] of [
      [f.managerA, f.a],
      [f.managerB, f.b],
    ] as const) {
      const { scope, sectionId: answered, counts, workload } = await getOversight(f.deps, manager);
      const listed = async (queue: RequestQueue) =>
        (await listRequests(f.deps, manager, { queue, limit: 100 })).items.length;
      expect({ scope, answered }).toEqual({ scope: 'section', answered: sectionId });
      expect(counts.open).toBe(await listed('open'));
      expect(counts.atRisk).toBe(await listed('at_risk'));
      expect(counts.overdue).toBe(await listed('overdue'));
      expect(counts.pausedOnRequester).toBe(await listed('paused_requester'));
      expect(counts.pausedOnCourt).toBe(await listed('paused_court'));
      expect(counts.waitingTriage).toBe(0);
      expect(counts.triageOverdue).toBe(0);
      expect(workload.reduce((n, row) => n + row.openNormal + row.openUrgent, 0)).toBe(counts.open);
    }
    // Guards the equalities above against two empty sides agreeing.
    const a = await getOversight(f.deps, f.managerA);
    const b = await getOversight(f.deps, f.managerB);
    expect(a.counts).toMatchObject({ open: 3, atRisk: 1, overdue: 1, pausedOnCourt: 1 });
    expect(b.counts).toMatchObject({ open: 2, atRisk: 0, overdue: 1, pausedOnCourt: 0 });
    expect(a.workload.map((row) => row.handler.id)).toEqual([f.hana.id]);
    expect(b.workload.map((row) => row.handler.id)).toEqual([f.hadi.id]);
  });

  it('moves no figure or workload row when an investigation is added', async () => {
    const f = await plantSections();
    const before = [await getOversight(f.deps, f.managerA), await getOversight(f.deps, f.managerB)];

    await f.investigate(f.hana.id);
    await f.investigate(f.hadi.id);

    expect([
      await getOversight(f.deps, f.managerA),
      await getOversight(f.deps, f.managerB),
    ]).toEqual(before);
  });

  it('moves no figure of either section when a handler moves between sections', async () => {
    const f = await plantSections();
    const before = [await getOversight(f.deps, f.managerA), await getOversight(f.deps, f.managerB)];

    await t.deps.db
      .updateTable('section_members')
      .set({ section_id: f.b })
      .where('tenant_id', '=', f.tenant.tenantId)
      .where('user_id', '=', f.hana.id)
      .execute();

    expect([
      await getOversight(f.deps, f.managerA),
      await getOversight(f.deps, f.managerB),
    ]).toEqual(before);
  });

  it('moves exactly one request when a reassign crosses sections', async () => {
    const f = await plantSections();
    const a = await getOversight(f.deps, f.managerA);
    const b = await getOversight(f.deps, f.managerB);

    await reassignRequest(f.deps, f.gc, f.moving, { handlerId: f.hana.id });

    const a2 = await getOversight(f.deps, f.managerA);
    const b2 = await getOversight(f.deps, f.managerB);
    expect(a2.counts.open).toBe(a.counts.open + 1);
    expect(a2.counts.overdue).toBe(a.counts.overdue + 1);
    expect(b2.counts.open).toBe(b.counts.open - 1);
    expect(b2.counts.overdue).toBe(b.counts.overdue - 1);
  });

  it('keeps the GC on the tenant scope, counting both sections and the investigations', async () => {
    const f = await plantSections();
    await f.investigate(f.hana.id);

    const gcView = await getOversight(f.deps, f.gc);

    expect(gcView).toMatchObject({ scope: 'tenant', sectionId: null });
    expect(gcView.counts).toMatchObject({ open: 6, waitingTriage: 1 });
  });

  it('refuses a handler and a section manager of no section with 403 forbidden', async () => {
    const f = await plantSections();
    const loose = await addUser(t.deps, f.tenant, 'LooseOver', 'section_manager');

    await expect(
      getOversight(f.deps, actorOf(f.tenant.tenantId, f.hana.id, 'handler')),
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    await expect(
      getOversight(f.deps, actorOf(f.tenant.tenantId, loose.id, 'section_manager')),
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  // Guard: the `requests.tenant_id` filter of `sectionSetRequests` (section-set.ts); every figure
  // starts from it. Another tenant holds a section with the same ID and a request stamped with it.
  it("counts nothing of another tenant's request stamped with a section of the same ID", async () => {
    const f = await plantSections();
    const before = await getOversight(f.deps, f.managerA);
    await plantRequestInSameSectionOfAnotherTenant(t.deps, f.a);

    const after = await getOversight(f.deps, f.managerA);

    expect(after).toEqual(before);
    expect(after.counts.open).toBe(3);
    expect(after.workload.map((row) => row.handler.id)).toEqual([f.hana.id]);
  });

  // Guards in `findSectionScope` (requests/section-set.ts), reached through getOversight: the
  // section permission, then the tenant permission. A manager row alone gives no section view.
  it('refuses a holder of a manager row who lacks oversight.section', async () => {
    const f = await plantSections();
    const demoted = { ...f.managerA, permissions: permissionsOf(['handler']) };

    await expect(getOversight(f.deps, demoted)).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'forbidden',
    });
  });

  it('keeps the tenant scope for a caller with oversight.tenant who also holds a manager row', async () => {
    const f = await plantSections();
    const both = {
      ...f.managerA,
      roles: ['gc', 'section_manager'] as Actor['roles'],
      permissions: permissionsOf(['gc', 'section_manager']),
    };

    const view = await getOversight(f.deps, both);

    expect(view).toMatchObject({ scope: 'tenant', sectionId: null });
    expect(view.counts.open).toBe(5);
  });
});
