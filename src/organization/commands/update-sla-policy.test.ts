import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import { Refusal } from '../../core/refusal.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import { createRequest } from '../../requests/commands/create-request.ts';
import { getRequestDetail } from '../../requests/request-detail.ts';
import { listSlaPolicies } from '../settings.ts';
import { updateSlaPolicy } from './update-sla-policy.ts';

const t = useTestDeps();
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const gcOf = (tenant: Tenant) => testActor(tenant.tenantId, tenant.gc.id, ['gc']);
const adminOf = (tenant: Tenant) =>
  testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);

const OPINION_NORMAL = { serviceType: 'legal_opinion', priority: 'normal' } as const;

const policyOf = async (tenant: Tenant, serviceType: string, priority: string) =>
  (await listSlaPolicies(t.deps, gcOf(tenant))).items.find(
    (item) => item.serviceType === serviceType && item.priority === priority,
  );

const slaEvents = (tenant: Tenant) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('action', '=', 'sla_policy.updated')
    .execute();

async function submit(tenant: Tenant, name: string) {
  const requester = await addRequester(t.deps, tenant, name);
  const { id } = await createRequest(
    t.deps,
    testActor(tenant.tenantId, requester.id, ['requester']),
    {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: `Opinion for ${name}`,
      description: 'Does the new overtime policy comply with the labour law?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    },
  );
  return id;
}

const noticeMinutesOf = async (id: string) =>
  (
    await t.deps.db
      .selectFrom('requests')
      .select('notice_minutes')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).notice_minutes;

async function refusalOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

describe('updateSlaPolicy', () => {
  let tenant: Tenant;
  beforeAll(async () => {
    tenant = await makeTenant(t.deps);
  });

  it('changes one row and writes sla_policy.updated with before and after, for the GC', async () => {
    const own = await makeTenant(t.deps);

    await updateSlaPolicy(t.deps, gcOf(own), {
      ...OPINION_NORMAL,
      slaWorkingDays: 3,
      noticeWorkingHours: 6,
    });

    expect(await policyOf(own, 'legal_opinion', 'normal')).toMatchObject({
      slaWorkingDays: 3,
      noticeWorkingHours: 6,
      updatedAt: t.deps.now().toISOString(),
    });
    // The urgent row of the same service type is untouched.
    expect(await policyOf(own, 'legal_opinion', 'urgent')).toMatchObject({
      slaWorkingDays: 4,
      noticeWorkingHours: 2,
    });
    expect(await slaEvents(own)).toEqual([
      {
        actor_id: own.gc.id,
        target_type: 'sla_policy',
        target_id: own.tenantId,
        data: {
          serviceType: 'legal_opinion',
          priority: 'normal',
          fromSlaWorkingDays: 10,
          toSlaWorkingDays: 3,
          fromNoticeWorkingHours: 8,
          toNoticeWorkingHours: 6,
        },
      },
    ]);
  });

  it('lets the Tenant-Admin change a row too', async () => {
    const own = await makeTenant(t.deps);

    await updateSlaPolicy(t.deps, adminOf(own), {
      serviceType: 'investigation',
      priority: 'urgent',
      slaWorkingDays: 9,
      noticeWorkingHours: 2,
    });

    expect(await policyOf(own, 'investigation', 'urgent')).toMatchObject({ slaWorkingDays: 9 });
    expect((await slaEvents(own)).map((e) => e.actor_id)).toEqual([own.tenantAdmin.id]);
  });

  it('refuses the IT-Admin and a handler with 403 and writes nothing', async () => {
    const itAdmin = testActor(tenant.tenantId, tenant.tenantAdmin.id, ['it_admin']);
    const handler = testActor(tenant.tenantId, tenant.handlerOne.id, ['handler']);

    for (const actor of [itAdmin, handler]) {
      const refusal = await refusalOf(
        updateSlaPolicy(t.deps, actor, {
          ...OPINION_NORMAL,
          slaWorkingDays: 1,
          noticeWorkingHours: 1,
        }),
      );
      expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    }
    expect(await slaEvents(tenant)).toEqual([]);
    expect(await policyOf(tenant, 'legal_opinion', 'normal')).toMatchObject({
      slaWorkingDays: 10,
    });
  });

  it('leaves an accepted deadline unchanged and gives the next accepted request 6 days instead of 10', async () => {
    const own = await makeTenant(t.deps);
    const gc = gcOf(own);
    const first = await submit(own, 'Sara');
    const second = await submit(own, 'Huda');
    // Accepted on Sunday 2026-11-08 at 10:00 in Riyadh (07:00Z): 10 days are 5400 working minutes.
    await acceptRequest(t.deps, gc, first, { handlerId: own.handlerOne.id });
    // 420 minutes are left on the 8th, then 9 full days of 540 make 5280 by Sunday the 22nd, and
    // the last 120 end at 10:00 that day.
    expect((await getRequestDetail(t.deps, gc, first)).clock?.deadlineAt).toBe(
      '2026-11-22T07:00:00.000Z',
    );

    await updateSlaPolicy(t.deps, gc, {
      ...OPINION_NORMAL,
      slaWorkingDays: 6,
      noticeWorkingHours: 8,
    });

    expect((await getRequestDetail(t.deps, gc, first)).clock?.deadlineAt).toBe(
      '2026-11-22T07:00:00.000Z',
    );
    await acceptRequest(t.deps, gc, second, { handlerId: own.handlerOne.id });
    // 6 days are 3240 minutes: 420 on the 8th, 540 each on the 9th to 12th and the 15th make
    // 3120, and the last 120 end at 10:00 on Monday the 16th.
    expect((await getRequestDetail(t.deps, gc, second)).clock?.deadlineAt).toBe(
      '2026-11-16T07:00:00.000Z',
    );
  });

  it('applies a notice change to the next submission only', async () => {
    const own = await makeTenant(t.deps);
    const before = await submit(own, 'Sara');
    expect(await noticeMinutesOf(before)).toBe(480);

    await updateSlaPolicy(t.deps, gcOf(own), {
      ...OPINION_NORMAL,
      slaWorkingDays: 10,
      noticeWorkingHours: 4,
    });
    const after = await submit(own, 'Huda');

    expect(await noticeMinutesOf(before)).toBe(480);
    expect(await noticeMinutesOf(after)).toBe(240);
  });

  // Guard: the CHECK constraints of migration 0023 on sla_policies, behind the contract's maxima.
  it.each([
    ['261 working days', { slaWorkingDays: 261, noticeWorkingHours: 4 }],
    ['241 notice hours', { slaWorkingDays: 3, noticeWorkingHours: 241 }],
  ])('the database refuses %s, so the command fails and writes nothing', async (_name, input) => {
    const own = await makeTenant(t.deps);

    await expect(
      updateSlaPolicy(t.deps, gcOf(own), { ...OPINION_NORMAL, ...input }),
    ).rejects.toThrow(/sla_policies_(sla_working_days|notice_working_hours)_max/);

    expect(await policyOf(own, 'legal_opinion', 'normal')).toMatchObject({ slaWorkingDays: 10 });
    expect(await slaEvents(own)).toEqual([]);
  });

  // Guard: the FOR UPDATE in findSlaPolicyForUpdate (queries.ts), used by this command only.
  it('writes two chained events for two updates of one row at once', async () => {
    const own = await makeTenant(t.deps);
    const gc = gcOf(own);
    // Hold the row so both updates are certainly in flight before either may go on.
    const held = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('sla_policies')
        .select('tenant_id')
        .where('tenant_id', '=', own.tenantId)
        .where('service_type', '=', 'legal_opinion')
        .where('priority', '=', 'normal')
        .forUpdate()
        .execute(),
    );
    const one = updateSlaPolicy(t.deps, gc, {
      ...OPINION_NORMAL,
      slaWorkingDays: 4,
      noticeWorkingHours: 8,
    });
    const two = updateSlaPolicy(t.deps, gc, {
      ...OPINION_NORMAL,
      slaWorkingDays: 3,
      noticeWorkingHours: 8,
    });
    try {
      await waitForLockWaiters(t.deps.db, 2);
    } finally {
      // Release even when the check fails, so a broken lock never leaves a transaction open.
      held.release();
    }
    await Promise.all([one, two, held.done]);

    const events = (await slaEvents(own)).map(
      (e) => e.data as { fromSlaWorkingDays: number; toSlaWorkingDays: number },
    );
    expect(events).toHaveLength(2);
    const first = events.find((d) => d.fromSlaWorkingDays === 10);
    const second = events.find((d) => d !== first);
    expect(first).toBeDefined();
    expect(second?.fromSlaWorkingDays).toBe(first?.toSlaWorkingDays);
    expect((await policyOf(own, 'legal_opinion', 'normal'))?.slaWorkingDays).toBe(
      second?.toSlaWorkingDays,
    );
  });
});

describe('listSlaPolicies', () => {
  it('lists the ten rows in service type then priority order for the GC and the Tenant-Admin', async () => {
    const own = await makeTenant(t.deps);

    for (const actor of [gcOf(own), adminOf(own)]) {
      const { items } = await listSlaPolicies(t.deps, actor);
      expect(items.map((i) => `${i.serviceType} ${i.priority}`)).toEqual([
        'contract_review normal',
        'contract_review urgent',
        'draft_contract normal',
        'draft_contract urgent',
        'legal_opinion normal',
        'legal_opinion urgent',
        'investigation normal',
        'investigation urgent',
        'litigation_case normal',
        'litigation_case urgent',
      ]);
    }
  });

  it('is refused to a handler, a requester, and the IT-Admin', async () => {
    const own = await makeTenant(t.deps);
    for (const role of ['handler', 'requester', 'it_admin'] as const) {
      const refusal = await refusalOf(
        listSlaPolicies(t.deps, testActor(own.tenantId, own.handlerOne.id, [role])),
      );
      expect(refusal).toMatchObject({ kind: 'forbidden' });
    }
  });
});
