import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { submitRequest } from '../../test/support/requests.ts';
import { seedSection } from '../../test/support/sections.ts';
import { addRequester, addUser, makeTenant } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { fixedNow } from '../platform/time/now.ts';
import { acceptRequest } from '../requests/commands/accept-request.ts';
import { createRequest } from '../requests/commands/create-request.ts';
import { withdrawRequest } from '../requests/commands/withdraw-request.ts';
import { getOversight } from './get-oversight.ts';

/**
 * The period figures of `GET /oversight`, judged against numbers worked out by hand below, never
 * against the code's own output. Every time is written in Riyadh local time (UTC+3, no daylight
 * saving), which is the tenant's zone; `at('2026-11-08 00:01')` is 2026-11-07T21:01Z.
 *
 * Calendar: 2026-11-08 is a Sunday, so the week buckets (Sunday first) are
 *   [Nov 1 to 7] [Nov 8 to 14] [Nov 15 to 21] [Nov 22 to 28]   and their periodStart is the Sunday.
 *
 * Accepted requests, as (acceptance in Riyadh, minutes waited since submission):
 *   R1  Nov 2 09:10      10
 *   R2  Nov 4 00:00      20      exactly midnight: the first instant of Nov 4
 *   R3  Nov 5 01:40    1000      submitted Nov 4 09:00, + 16 h 40 min
 *   R4  Nov 7 23:59      61      last minute of the Saturday: still the Nov 1 bucket
 *   R5  Nov 8 00:01      60      first minute of the Sunday: the Nov 8 bucket (UTC still says Nov 7)
 *   R6  Nov 10 09:30     30
 *   R7  Nov 12 09:00    300
 *   R10 Nov 22 12:00     15      after Nov 21
 * Left out of every median:
 *   R8  logged and accepted at once (acceptNow) on Nov 9 10:00, waited 0 and is no triage wait
 *   R9  submitted Nov 10 09:00, withdrawn in triage Nov 11 09:00: counted as closed, never accepted
 *
 * Medians of Nov 1 to Nov 21, weekly (sorted waits, then the middle):
 *   bucket Nov 1  : 10, 20, 61, 1000      even, so (20 + 61) / 2 = 40.5, rounded to 41; count 4
 *                   (the average would be 1091 / 4 = 272.75, which one slow request drags up)
 *   bucket Nov 8  : 30, 60, 300           odd, so the middle one, 60; count 3
 *   bucket Nov 15 : nothing accepted      median null, count 0
 *
 * Nov 4 to Nov 8, weekly: buckets Nov 1 and Nov 8, and only acceptances from Nov 4 to Nov 8 count.
 *   bucket Nov 1  : R2, R3, R4 = 20, 1000, 61 -> sorted 20, 61, 1000 -> 61; count 3 (R1 is before from)
 *   bucket Nov 8  : R5 = 60; count 1 (R6 is after to)
 *
 * Oct 15 to Nov 30, monthly: buckets Oct 1 and Nov 1.
 *   bucket Oct 1  : null, 0
 *   bucket Nov 1  : R1 to R7 and R10 = 10, 15, 20, 30, 60, 61, 300, 1000 -> (30 + 60) / 2 = 45; count 8
 *
 * Closed requests (accepted long before, on Jul 1), by the Riyadh date they closed:
 *   completed: Oct 31 23:30, Nov 10 12:00, Nov 21 23:30, Nov 22 00:30 (UTC still says Nov 21)
 *   withdrawn: R9 on Nov 11, and one withdrawn in triage on Oct 30
 *   Nov 1 to Nov 21: completed 2 (Nov 10, Nov 21), withdrawn 1 (Nov 11)
 *   Oct 15 to Nov 30: completed 4, withdrawn 2
 *
 * Logged on behalf, by the Riyadh date submitted (A = the requester already had an active account):
 *   R8 Nov 9 10:00 A, L1 Nov 3 10:00, L2 Nov 5 10:00 A, L3 Nov 21 23:30,
 *   L4 Nov 22 00:30 (UTC still says Nov 21), L5 Oct 31 23:30
 *   Nov 1 to Nov 21: total 4 (R8, L1, L2, L3), fromActiveAccounts 2 (R8, L2)
 *   Nov 4 to Nov 8: total 1 (L2), fromActiveAccounts 1
 *   Oct 15 to Nov 30: total 6, fromActiveAccounts 2
 *
 * Another tenant holds a 5 minute acceptance on Nov 3, a completed and a withdrawn closing, and a
 * logged request, all inside the periods, and none of them may show.
 */
const t = useTestDeps();

/** A Riyadh wall-clock time such as '2026-11-08 00:01' as the instant it is. */
const at = (local: string) => new Date(`${local.replace(' ', 'T')}:00+03:00`);
const MINUTE = 60_000;
const depsAt = (when: Date) => ({ ...t.deps, now: fixedNow(when) });

const actorOf = (tenantId: string, userId: string, role: Role): Actor => ({
  tenantId,
  userId,
  roles: [role],
  permissions: permissionsOf([role]),
});

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let people = 0;
const gcOf = (tenant: Tenant) => actorOf(tenant.tenantId, tenant.gc.id, 'gc');

/** A request accepted at `acceptedAt` (Riyadh) after waiting `waited` minutes in triage. */
async function acceptedAfter(tenant: Tenant, acceptedAt: string, waited: number) {
  const accepted = at(acceptedAt);
  const submitted = new Date(accepted.getTime() - waited * MINUTE);
  const { id } = await submitRequest(depsAt(submitted), tenant, `Person${people++}`);
  await acceptRequest(depsAt(accepted), gcOf(tenant), id, { handlerId: tenant.handlerOne.id });
  return id;
}

/** A request accepted on Jul 1 and closed `completed` at `closedAt`, set directly on the row. */
async function completedAt(tenant: Tenant, closedAt: string) {
  const id = await acceptedAfter(tenant, '2026-07-01 10:00', 30);
  await t.deps.db
    .updateTable('requests')
    .set({
      state: 'closed',
      stage_key: 'closed',
      outcome: 'completed',
      closed_at: at(closedAt),
    })
    .where('tenant_id', '=', tenant.tenantId)
    .where('id', '=', id)
    .execute();
}

/** A request submitted at `submittedAt` and withdrawn by its requester in triage at `withdrawnAt`. */
async function withdrawnInTriage(tenant: Tenant, submittedAt: string, withdrawnAt: string) {
  const { id, requester } = await submitRequest(
    depsAt(at(submittedAt)),
    tenant,
    `Person${people++}`,
  );
  await withdrawRequest(
    depsAt(at(withdrawnAt)),
    actorOf(tenant.tenantId, requester.id, 'requester'),
    id,
  );
}

/** A request the GC logged at `loggedAt`, for a new address or for an active requester. */
async function loggedAt(
  tenant: Tenant,
  loggedAt: string,
  { forActive = false, acceptNow = false } = {},
) {
  const email = forActive
    ? (await addRequester(t.deps, tenant, `Active${people++}`)).email
    : `new-${randomUUID()}@${tenant.domain}`;
  await createRequest(depsAt(at(loggedAt)), gcOf(tenant), {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Lease renewal',
    description: 'The landlord called with revised terms.',
    attachmentIds: [],
    onBehalfOf: { email, name: 'Khalid Al-Harbi', channel: 'call' },
    acceptNow: acceptNow ? { handlerId: tenant.handlerOne.id } : null,
  });
}

let tenant: Tenant;
let gc: Actor;

beforeAll(async () => {
  tenant = await makeTenant(t.deps);
  gc = gcOf(tenant);

  await acceptedAfter(tenant, '2026-11-02 09:10', 10); // R1
  await acceptedAfter(tenant, '2026-11-04 00:00', 20); // R2
  await acceptedAfter(tenant, '2026-11-05 01:40', 1000); // R3
  await acceptedAfter(tenant, '2026-11-07 23:59', 61); // R4
  await acceptedAfter(tenant, '2026-11-08 00:01', 60); // R5
  await acceptedAfter(tenant, '2026-11-10 09:30', 30); // R6
  await acceptedAfter(tenant, '2026-11-12 09:00', 300); // R7
  await acceptedAfter(tenant, '2026-11-22 12:00', 15); // R10
  await withdrawnInTriage(tenant, '2026-11-10 09:00', '2026-11-11 09:00'); // R9
  await withdrawnInTriage(tenant, '2026-10-30 09:00', '2026-10-30 10:00');

  await completedAt(tenant, '2026-10-31 23:30');
  await completedAt(tenant, '2026-11-10 12:00');
  await completedAt(tenant, '2026-11-21 23:30');
  await completedAt(tenant, '2026-11-22 00:30');

  await loggedAt(tenant, '2026-11-09 10:00', { forActive: true, acceptNow: true }); // R8
  await loggedAt(tenant, '2026-11-03 10:00'); // L1
  await loggedAt(tenant, '2026-11-05 10:00', { forActive: true }); // L2
  await loggedAt(tenant, '2026-11-21 23:30'); // L3
  await loggedAt(tenant, '2026-11-22 00:30'); // L4
  await loggedAt(tenant, '2026-10-31 23:30'); // L5

  // Another tenant's, inside every period.
  const other = await makeTenant(t.deps);
  await acceptedAfter(other, '2026-11-03 09:05', 5);
  await completedAt(other, '2026-11-10 12:00');
  await withdrawnInTriage(other, '2026-11-10 09:00', '2026-11-11 09:00');
  await loggedAt(other, '2026-11-05 10:00', { forActive: true });
});

const period = (from: string, to: string, bucket?: 'week' | 'month') =>
  getOversight(depsAt(DEMO_INSTANT), gc, bucket ? { from, to, bucket } : { from, to });

describe('getOversight period figures', () => {
  it('gives the weekly medians, the empty bucket, and the closed and logged counts', async () => {
    const result = await period('2026-11-01', '2026-11-21', 'week');

    expect(result.timeToAccept).toEqual([
      { periodStart: '2026-11-01', medianMinutes: 41, count: 4 },
      { periodStart: '2026-11-08', medianMinutes: 60, count: 3 },
      { periodStart: '2026-11-15', medianMinutes: null, count: 0 },
    ]);
    expect(result.counts).toMatchObject({ closedCompleted: 2, closedWithdrawn: 1 });
    expect(result.loggedOnBehalf).toEqual({ total: 4, fromActiveAccounts: 2 });
  });

  it('counts only acceptances inside the period, both ends inclusive, in a bucket that starts earlier', async () => {
    const result = await period('2026-11-04', '2026-11-08', 'week');

    expect(result.timeToAccept).toEqual([
      { periodStart: '2026-11-01', medianMinutes: 61, count: 3 },
      { periodStart: '2026-11-08', medianMinutes: 60, count: 1 },
    ]);
    expect(result.counts).toMatchObject({ closedCompleted: 0, closedWithdrawn: 0 });
    expect(result.loggedOnBehalf).toEqual({ total: 1, fromActiveAccounts: 1 });
  });

  it('treats a one day period as both ends inclusive', async () => {
    const result = await period('2026-11-04', '2026-11-04');

    expect(result.timeToAccept).toEqual([
      { periodStart: '2026-11-01', medianMinutes: 20, count: 1 },
    ]);
  });

  it('buckets by month, with an empty first month present', async () => {
    const result = await period('2026-10-15', '2026-11-30', 'month');

    expect(result.timeToAccept).toEqual([
      { periodStart: '2026-10-01', medianMinutes: null, count: 0 },
      { periodStart: '2026-11-01', medianMinutes: 45, count: 8 },
    ]);
    expect(result.counts).toMatchObject({ closedCompleted: 4, closedWithdrawn: 2 });
    expect(result.loggedOnBehalf).toEqual({ total: 6, fromActiveAccounts: 2 });
  });

  it('defaults to the 90 days ending on and including today in the tenant zone, with weekly buckets', async () => {
    // Today is Sun Nov 8 (Riyadh) and from is today minus 89 days. Counted by hand: Nov 8 back to
    // Nov 1 is 7, to Oct 1 is 38 (31 days in October), to Sep 1 is 68 (30 in September), so Sep 1
    // is 68 back and Aug 11 is 68 + 21 = 89 back: the period is Aug 11 to Nov 8, 90 days with both
    // ends counted. Aug 9 is a Sunday, so the first bucket starts on Aug 9 (before from) and the
    // weeks run to Sun Nov 8: 13 weeks after Aug 9 is 91 days, so 14 buckets.
    const fresh = await makeTenant(t.deps);
    await completedAt(fresh, '2026-08-10 23:59'); // the day before from
    await completedAt(fresh, '2026-08-11 00:00'); // first instant of from
    await completedAt(fresh, '2026-11-08 09:00'); // today
    await completedAt(fresh, '2026-11-09 00:00'); // tomorrow

    const result = await getOversight(depsAt(DEMO_INSTANT), gcOf(fresh));

    expect(result.counts.closedCompleted).toBe(2);
    expect(result.timeToAccept).toHaveLength(14);
    expect(result.timeToAccept[0]).toMatchObject({ periodStart: '2026-08-09' });
    expect(result.timeToAccept[13]).toMatchObject({ periodStart: '2026-11-08' });
  });

  it('defaults from to the given to minus 89 days', async () => {
    // to Nov 8, from Aug 11 as above; a request closed Aug 10 is out, Aug 11 is in.
    const fresh = await makeTenant(t.deps);
    await completedAt(fresh, '2026-08-10 12:00');
    await completedAt(fresh, '2026-08-11 12:00');

    const result = await getOversight(depsAt(DEMO_INSTANT), gcOf(fresh), { to: '2026-11-08' });

    expect(result.counts.closedCompleted).toBe(1);
  });

  it('accepts a period of 731 days inclusive and refuses 732 with 422 invalid_value on from', async () => {
    // 2024-11-07 to 2026-11-07: two years of 365 days (no Feb 29 inside) is 730 days between, so
    // 731 counting both ends. One day earlier is 732.
    await expect(period('2024-11-07', '2026-11-07')).resolves.toBeDefined();
    await expect(period('2024-11-06', '2026-11-07')).rejects.toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'from', code: 'invalid_value' }],
    });
  });

  it('refuses from after to with 422 invalid_value on from', async () => {
    await expect(period('2026-11-10', '2026-11-01')).rejects.toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'from', code: 'invalid_value' }],
    });
  });
});

/**
 * The section case. Section A (manager Mona, handler Hana) and section B (manager Nadia, handler
 * Hadi); every request below is stamped by the handler's section when it is accepted, and a closed
 * one keeps its stamp.
 *
 * Nov 1 to Nov 21, weekly:
 *   A accepted: Nov 5 after 20 min, Nov 9 after 100 min    -> Nov 1 bucket 20 (1), Nov 8 bucket 100 (1)
 *   B accepted: Nov 6 after 40 min                         -> Nov 1 bucket 40 (1)
 *   A closed: completed Nov 10 (accepted Oct 1); B closed: completed Nov 12 and withdrawn Nov 13
 *   Logged on behalf, both accepted at once by Hana: a request on Nov 3 and the GC's investigation
 *   on Nov 4, which is stamped for no one: and one on Nov 8 for Mona herself, unstamped; the GC's total is 3, A's is 1, B's is 0.
 * Hana then moves to B: no figure of A or B changes.
 */
describe('getOversight period figures for a section manager (T15)', () => {
  it('counts only the stamped set, closed requests included, and keeps them when a handler moves', async () => {
    const tenant = await makeTenant(t.deps);
    const mona = await addUser(t.deps, tenant, 'MonaPeriod', 'section_manager');
    const nadia = await addUser(t.deps, tenant, 'NadiaPeriod', 'section_manager');
    const hana = await addUser(t.deps, tenant, 'HanaPeriod', 'handler');
    const hadi = await addUser(t.deps, tenant, 'HadiPeriod', 'handler');
    await seedSection(t.deps, tenant.tenantId, 'Period A', {
      managerId: mona.id,
      handlerIds: [hana.id],
    });
    const b = await seedSection(t.deps, tenant.tenantId, 'Period B', {
      managerId: nadia.id,
      handlerIds: [hadi.id],
    });
    const gc = gcOf(tenant);
    const accepted = async (acceptedAt: string, waited: number, handlerId: string) => {
      const when = at(acceptedAt);
      const { id } = await submitRequest(
        depsAt(new Date(when.getTime() - waited * MINUTE)),
        tenant,
        `Person${people++}`,
      );
      await acceptRequest(depsAt(when), gc, id, { handlerId });
      return id;
    };
    const close = (id: string, outcome: 'completed' | 'withdrawn', closedAt: string) =>
      t.deps.db
        .updateTable('requests')
        .set({ state: 'closed', stage_key: 'closed', outcome, closed_at: at(closedAt) })
        .where('id', '=', id)
        .execute();
    await accepted('2026-11-05 10:00', 20, hana.id);
    await accepted('2026-11-09 10:00', 100, hana.id);
    await accepted('2026-11-06 10:00', 40, hadi.id);
    await close(await accepted('2026-10-01 10:00', 30, hana.id), 'completed', '2026-11-10 12:00');
    await close(await accepted('2026-10-01 10:00', 30, hadi.id), 'completed', '2026-11-12 12:00');
    await close(await accepted('2026-10-01 10:00', 30, hadi.id), 'withdrawn', '2026-11-13 12:00');
    const logged = (
      day: string,
      serviceType: 'legal_opinion' | 'investigation',
      handlerId = hana.id,
    ) =>
      createRequest(depsAt(at(day)), gc, {
        serviceType,
        priority: 'normal',
        urgentReason: null,
        subject: 'Logged',
        description: 'The landlord called.',
        attachmentIds: [],
        onBehalfOf: {
          email: `new-${randomUUID()}@${tenant.domain}`,
          name: 'Khalid Al-Harbi',
          channel: 'call',
        },
        acceptNow: { handlerId },
      });
    // Visible to Mona (she handles them) but stamped for no section: in none of the figures.
    await accepted('2026-11-07 10:00', 50, mona.id);
    await close(await accepted('2026-10-01 10:00', 30, mona.id), 'completed', '2026-11-14 12:00');
    await logged('2026-11-08 10:00', 'legal_opinion', mona.id);
    await t.deps.db
      .updateTable('requests')
      .set({ section_id: null })
      .where('tenant_id', '=', tenant.tenantId)
      .where('handler_id', '=', mona.id)
      .execute();
    await logged('2026-11-03 10:00', 'legal_opinion');
    await logged('2026-11-04 10:00', 'investigation');

    const view = (userId: string) =>
      getOversight(depsAt(DEMO_INSTANT), actorOf(tenant.tenantId, userId, 'section_manager'), {
        from: '2026-11-01',
        to: '2026-11-21',
        bucket: 'week',
      });
    const expectedA = {
      weeks: [
        { periodStart: '2026-11-01', medianMinutes: 20, count: 1 },
        { periodStart: '2026-11-08', medianMinutes: 100, count: 1 },
        { periodStart: '2026-11-15', medianMinutes: null, count: 0 },
      ],
      closed: { closedCompleted: 1, closedWithdrawn: 0 },
      logged: { total: 1, fromActiveAccounts: 0 },
    };
    const expectedB = {
      weeks: [
        { periodStart: '2026-11-01', medianMinutes: 40, count: 1 },
        { periodStart: '2026-11-08', medianMinutes: null, count: 0 },
        { periodStart: '2026-11-15', medianMinutes: null, count: 0 },
      ],
      closed: { closedCompleted: 1, closedWithdrawn: 1 },
      logged: { total: 0, fromActiveAccounts: 0 },
    };
    const check = async () => {
      for (const [userId, want] of [
        [mona.id, expectedA],
        [nadia.id, expectedB],
      ] as const) {
        const got = await view(userId);
        expect(got.timeToAccept).toEqual(want.weeks);
        expect(got.counts).toMatchObject(want.closed);
        expect(got.loggedOnBehalf).toEqual(want.logged);
      }
    };

    await check();
    const gcView = await getOversight(depsAt(DEMO_INSTANT), gc, {
      from: '2026-11-01',
      to: '2026-11-21',
    });
    expect(gcView.loggedOnBehalf.total).toBe(3);
    expect(gcView.counts).toMatchObject({ closedCompleted: 3, closedWithdrawn: 1 });

    await t.deps.db
      .updateTable('section_members')
      .set({ section_id: b })
      .where('tenant_id', '=', tenant.tenantId)
      .where('user_id', '=', hana.id)
      .execute();
    await check();
  });
});
