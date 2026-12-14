import { describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { submitRequest } from '../../test/support/requests.ts';
import { seedSection } from '../../test/support/sections.ts';
import { addUser, makeTenant } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { fixedNow } from '../platform/time/now.ts';
import { acceptRequest } from './commands/accept-request.ts';
import { closeRequest } from './commands/close-request.ts';
import { listRequests } from './list-requests.ts';
import { getRequestDetail } from './request-detail.ts';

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

/**
 * An open request accepted at the demo instant (Sunday 10:00 Riyadh, so working time counts from
 * there) with the SLA set to `slaMinutes`, to make the fraction at a chosen `now` exact.
 */
async function openWith(tenant: Tenant, slaMinutes: number, handlerId = tenant.handlerOne.id) {
  const { id } = await submitRequest(t.deps, tenant, `Person${people++}`);
  await acceptRequest(t.deps, actorOf(tenant.tenantId, tenant.gc.id, 'gc'), id, { handlerId });
  await t.deps.db
    .updateTable('requests')
    .set({ sla_minutes: slaMinutes })
    .where('id', '=', id)
    .execute();
  return id;
}

async function pauseFrom(tenant: Tenant, requestId: string, startedAt: Date, endedAt?: Date) {
  await t.deps.db
    .insertInto('clock_pauses')
    .values({
      tenant_id: tenant.tenantId,
      request_id: requestId,
      kind: 'court',
      started_at: startedAt,
      ended_at: endedAt ?? null,
      next_hearing_date: '2026-12-01',
      question_message_id: null,
    })
    .execute();
}

const idsOf = async (actor: Actor, queue: 'at_risk' | 'overdue', now: Date) =>
  (await listRequests({ ...t.deps, now: fixedNow(now) }, actor, { queue })).items.map((i) => i.id);

describe('the at_risk and overdue queues', () => {
  it('list exactly the open requests whose clock.status matches, at the 70% edge and the deadline', async () => {
    const tenant = await makeTenant(t.deps);
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    // 70 counted minutes in: the fraction is 0.7 for an SLA of 100, and the deadline for 70.
    const now = at(70);
    const onTrack = await openWith(tenant, 300);
    const justUnder = await openWith(tenant, 101);
    const atSeventy = await openWith(tenant, 100);
    const atDeadline = await openWith(tenant, 70);
    const late = await openWith(tenant, 69);
    const gone = await openWith(tenant, 10);
    await closeRequest(t.deps, actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler'), gone, {
      outcome: 'withdrawn',
    });

    expect(await idsOf(gc, 'at_risk', now)).toEqual([atDeadline, atSeventy]);
    expect(await idsOf(gc, 'overdue', now)).toEqual([late]);

    // The list and the detail screen read one clock, so each item's status is the queue's name.
    const page = await listRequests({ ...t.deps, now: fixedNow(now) }, gc, { queue: 'at_risk' });
    expect(page.items.map((i) => i.clock?.status)).toEqual(['at_risk', 'at_risk']);
    for (const id of [onTrack, justUnder]) {
      const detail = await getRequestDetail({ ...t.deps, now: fixedNow(now) }, gc, id);
      expect(detail.clock?.status).toBe('on_track');
    }
    assertMatchesContract('listRequests', {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(page),
    });
  });

  it('read the clock once per call, so the queue and each item agree when time moves between reads', async () => {
    const tenant = await makeTenant(t.deps);
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    // At the deadline (minute 70 of 70) the request is at risk; one minute later it is overdue.
    const atDeadline = await openWith(tenant, 70);
    // A clock that moves a minute on every read: a second read would tip the item into overdue.
    let reads = 0;
    const movingNow = () => at(70 + reads++);

    const page = await listRequests({ ...t.deps, now: movingNow }, gc, { queue: 'at_risk' });

    expect(page.items.map((i) => [i.id, i.clock?.status])).toEqual([[atDeadline, 'at_risk']]);
    expect(reads).toBe(1);
  });

  it('classify a paused request by the counted time used when the pause began', async () => {
    const tenant = await makeTenant(t.deps);
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    // Paused at minute 30 of 100: 0.3 stays on track however long the pause lasts.
    const early = await openWith(tenant, 100);
    await pauseFrom(tenant, early, at(30));
    // Paused at minute 80 of 100: 0.8 stays at risk.
    const risky = await openWith(tenant, 100);
    await pauseFrom(tenant, risky, at(80));
    // Already overdue (minute 65 of 60) when the pause opened: stays overdue.
    const lateThenPaused = await openWith(tenant, 60);
    await pauseFrom(tenant, lateThenPaused, at(65));
    // A pause that ended before now counts as time not worked: 100 minutes in, 40 of them paused.
    const resumed = await openWith(tenant, 60);
    await pauseFrom(tenant, resumed, at(20), at(60));
    const now = at(100);

    expect(await idsOf(gc, 'at_risk', now)).toEqual([risky].concat(resumed).sort().reverse());
    expect(await idsOf(gc, 'overdue', now)).toEqual([lateThenPaused]);
    const paused = await getRequestDetail({ ...t.deps, now: fixedNow(now) }, gc, lateThenPaused);
    expect(paused.clock).toMatchObject({ status: 'overdue', deadlineAt: null });
  });

  it('count a Ramadan day by its shorter hours', async () => {
    const tenant = await makeTenant(t.deps);
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    const request = await openWith(tenant, 100);
    const now = at(130);
    // 12:10 on a normal 08:00 to 17:00 day, 130 counted minutes in: overdue.
    expect(await idsOf(gc, 'overdue', now)).toEqual([request]);

    // The same day as Ramadan with hours from 11:00: only 70 minutes count, so exactly at risk.
    await t.deps.db
      .insertInto('calendar_days')
      .values({
        tenant_id: tenant.tenantId,
        kind: 'ramadan',
        label: 'ramadan',
        start_date: '2026-11-08',
        end_date: '2026-11-08',
        hours_start: '11:00',
        hours_end: '15:00',
      })
      .execute();
    expect(await idsOf(gc, 'overdue', now)).toEqual([]);
    expect(await idsOf(gc, 'at_risk', now)).toEqual([request]);
  });

  it('show a handler only their own requests, and refuse a requester', async () => {
    const tenant = await makeTenant(t.deps);
    const mine = await openWith(tenant, 10);
    await openWith(tenant, 10, tenant.handlerTwo.id);
    const now = at(70);

    expect(
      await idsOf(actorOf(tenant.tenantId, tenant.handlerOne.id, 'handler'), 'overdue', now),
    ).toEqual([mine]);
    const sara = actorOf(
      tenant.tenantId,
      (await submitRequest(t.deps, tenant, 'Sara')).requester.id,
      'requester',
    );
    await expect(listRequests(t.deps, sara, { queue: 'overdue' })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('page newest first and return every item once', async () => {
    const tenant = await makeTenant(t.deps);
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await openWith(tenant, 10));
    // Submission time orders the list: stagger it, so the order is not the insertion order alone.
    for (const [i, id] of ids.entries()) {
      await t.deps.db
        .updateTable('requests')
        .set({ submitted_at: at(-((i * 7) % 5)) })
        .where('id', '=', id)
        .execute();
    }
    const now = fixedNow(at(70));
    const seen: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = await listRequests({ ...t.deps, now }, gc, {
        queue: 'overdue',
        limit: 2,
        ...(cursor ? { cursor } : {}),
      });
      seen.push(page.items.map((i) => i.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    expect(seen.map((p) => p.length)).toEqual([2, 2, 1]);
    const flat = seen.flat();
    expect(new Set(flat)).toEqual(new Set(ids));
    const full = await listRequests({ ...t.deps, now }, gc, { queue: 'overdue' });
    expect(flat).toEqual(full.items.map((i) => i.id));
    const times = full.items.map((i) => i.submittedAt);
    expect(times).toEqual([...times].sort().reverse());
  });
});

describe('the at_risk and overdue queues for a section manager (T14)', () => {
  it('hold the stamped set only: a moved handler stays in, a later joiner and their own unstamped work stay out', async () => {
    const tenant = await makeTenant(t.deps);
    const mona = await addUser(t.deps, tenant, 'MonaDerived', 'section_manager');
    const own = await seedSection(t.deps, tenant.tenantId, 'Derived own', {
      managerId: mona.id,
      handlerIds: [tenant.handlerOne.id],
    });
    const other = await seedSection(t.deps, tenant.tenantId, 'Derived other', {});
    const manager = actorOf(tenant.tenantId, mona.id, 'section_manager');
    const now = at(70);

    const lateStamped = await openWith(tenant, 10, tenant.handlerOne.id);
    const riskyStamped = await openWith(tenant, 100, tenant.handlerOne.id);
    // Accepted while section-less, so it is not stamped; its handler joins the section afterwards.
    const lateUnstamped = await openWith(tenant, 10, tenant.handlerTwo.id);
    // Handled by the manager with the stamp of another section, and with none.
    const lateWrongStamp = await openWith(tenant, 10, mona.id);
    const lateNoStamp = await openWith(tenant, 10, mona.id);
    await t.deps.db
      .updateTable('requests')
      .set({ section_id: other })
      .where('id', '=', lateWrongStamp)
      .execute();
    await t.deps.db
      .updateTable('requests')
      .set({ section_id: null })
      .where('id', '=', lateNoStamp)
      .execute();
    // The stamped handler leaves for another section; the unstamped one joins the manager's.
    await t.deps.db
      .updateTable('section_members')
      .set({ section_id: other })
      .where('tenant_id', '=', tenant.tenantId)
      .where('user_id', '=', tenant.handlerOne.id)
      .execute();
    await t.deps.db
      .insertInto('section_members')
      .values({
        tenant_id: tenant.tenantId,
        user_id: tenant.handlerTwo.id,
        section_id: own,
        is_manager: false,
      })
      .execute();

    expect(await idsOf(manager, 'overdue', now)).toEqual([lateStamped]);
    expect(await idsOf(manager, 'at_risk', now)).toEqual([riskyStamped]);
    const gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
    expect(await idsOf(gc, 'overdue', now)).toEqual(
      [lateStamped, lateUnstamped, lateWrongStamp, lateNoStamp].sort().reverse(),
    );
  });
});
