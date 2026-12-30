import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../test/support/actors.ts';
import { companyHoliday } from '../../test/support/calendar-days.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { submitRequest } from '../../test/support/requests.ts';
import {
  addUser,
  makeTenantWithoutGc,
  makeTenantWithoutSection,
} from '../../test/support/tenant.ts';
import { Refusal } from '../core/refusal.ts';
import { createSection } from '../legal-team/commands/create-section.ts';
import { sectionDeleted, sectionUpdated } from '../legal-team/core/section-events.ts';
import { addCalendarDay } from '../organization/commands/add-calendar-day.ts';
import { addEmailDomain } from '../organization/commands/add-email-domain.ts';
import { changeCalendarDayYear } from '../organization/commands/change-calendar-day-year.ts';
import { removeCalendarDay } from '../organization/commands/remove-calendar-day.ts';
import { removeEmailDomain } from '../organization/commands/remove-email-domain.ts';
import { resetCalendarDayYear } from '../organization/commands/reset-calendar-day-year.ts';
import { updateCalendar } from '../organization/commands/update-calendar.ts';
import { updateCalendarDay } from '../organization/commands/update-calendar-day.ts';
import { updateSlaPolicy } from '../organization/commands/update-sla-policy.ts';
import { appointGc } from '../users/commands/appoint-gc.ts';
import { grantRole } from '../users/commands/grant-role.ts';
import { inviteUser } from '../users/commands/invite-user.ts';
import { removeRole } from '../users/commands/remove-role.ts';
import { recordAuditEvent } from './commands/record-audit-event.ts';
import { listAuditEvents } from './list-audit-events.ts';

const t = useTestDeps();
type Tenant = Awaited<ReturnType<typeof makeTenantWithoutGc>>;

const adminOf = (tenant: { tenantId: string; tenantAdmin: { id: string } }) =>
  testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);

const ref = (user: { id: string; name: string }): PersonShown => ({
  id: user.id,
  name: user.name,
  erased: false,
});

type PersonShown = { id: string; name: string; erased: false };

const RAMADAN_HOURS = {
  kind: 'seasonal_hours' as const,
  nameAr: 'دوام الشتاء',
  nameEn: 'Winter hours',
  startDate: '2031-01-01',
  lengthDays: 30,
  repeats: 'once' as const,
  hours: { start: '10:00', end: '16:00' },
};
const HOLIDAY = companyHoliday('2031-05-04');

async function refusalOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

describe('listAuditEvents', () => {
  let tenant: Tenant;
  let invited: string;
  let requester: { id: string; name: string };
  let requestId: string;
  let domainId: string;
  let adminRef: PersonShown;
  let handlerRef: PersonShown;
  let all: Awaited<ReturnType<typeof listAuditEvents>>;

  beforeAll(async () => {
    // Every command of T4 to T13 runs once, in this order, all at the pinned instant. The tenant
    // has no GC, so `appointGc` can run last.
    tenant = await makeTenantWithoutGc(t.deps);
    const other = await makeTenantWithoutSection(t.deps);
    const admin = adminOf(tenant);
    // Another tenant's event, which must never show below.
    await addEmailDomain(t.deps, adminOf(other), { domain: 'other-tenant-only.sa' });

    domainId = await addEmailDomain(t.deps, admin, { domain: 'extra.sa' });
    await removeEmailDomain(t.deps, admin, { domainId });
    await updateCalendar(t.deps, admin, {
      timezone: 'Asia/Dubai',
      workDays: ['sunday', 'monday'],
      workingHours: { start: '09:00', end: '15:00' },
    });
    const dayId = await addCalendarDay(t.deps, admin, { ...HOLIDAY, repeats: 'yearly' });
    const year = { dayId, repeatYear: 2032 };
    await changeCalendarDayYear(t.deps, admin, { ...year, startDate: '2032-05-05', lengthDays: 1 });
    await resetCalendarDayYear(t.deps, admin, year);
    await updateCalendarDay(t.deps, admin, { dayId, ...RAMADAN_HOURS });
    await removeCalendarDay(t.deps, admin, { dayId });
    await updateSlaPolicy(t.deps, admin, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      slaWorkingDays: 4,
      noticeWorkingHours: 3,
    });
    invited = await inviteUser(t.deps, admin, {
      email: `new@${tenant.domain}`,
      name: 'New Person',
      roles: ['handler'],
    });
    requester = await addUser(t.deps, tenant, 'Regular', 'requester');
    await grantRole(t.deps, admin, requester.id, 'handler');
    await removeRole(t.deps, admin, requester.id, 'handler');
    await appointGc(t.deps, admin, tenant.handlerOne.id);
    requestId = (await submitRequest(t.deps, tenant, 'Asker')).id;

    // Names come from the stored rows, so the expected values do not depend on the roster's wording.
    const names = await t.deps.db
      .selectFrom('users')
      .select(['id', 'name'])
      .where('id', 'in', [tenant.tenantAdmin.id, tenant.handlerOne.id])
      .execute();
    const shown = (id: string): PersonShown => ({
      id,
      name: names.find((n) => n.id === id)?.name ?? '',
      erased: false,
    });
    adminRef = shown(tenant.tenantAdmin.id);
    handlerRef = shown(tenant.handlerOne.id);
    expect(adminRef.name).not.toBe('');

    all = await listAuditEvents(t.deps, admin, { limit: 100 });
  });

  it('lists every code once with its actor and the data keys the contract lists', () => {
    const dayKeys = [
      'kind',
      'builtIn',
      'repeats',
      'startDate',
      'lengthDays',
      'startTime',
      'endTime',
    ];
    const pair = (names: string[]) => names.flatMap((n) => [`from${n}`, `to${n}`]);
    const yearKeys = ['builtIn', 'repeatYear', ...pair(['StartDate', 'LengthDays'])];
    const expected: Record<string, string[]> = {
      'email_domain.added': ['domain'],
      'email_domain.removed': ['domain'],
      'calendar.updated': pair(['Timezone', 'WorkDays', 'StartTime', 'EndTime']),
      'calendar_day.added': dayKeys,
      'calendar_day.removed': dayKeys,
      'calendar_day.year_changed': yearKeys,
      'calendar_day.year_reset': yearKeys,
      'calendar_day.updated': [
        'builtIn',
        'namesChanged',
        'droppedYears',
        ...pair(['Kind', 'Repeats', 'StartDate', 'LengthDays', 'StartTime', 'EndTime']),
      ],
      'sla_policy.updated': [
        'serviceType',
        'priority',
        'fromSlaWorkingDays',
        'toSlaWorkingDays',
        'fromNoticeWorkingHours',
        'toNoticeWorkingHours',
      ],
      'user.invited': ['user', 'roles', 'outsideDomains'],
      'role.granted': ['user', 'role'],
      'role.removed': ['user', 'role'],
      'gc.appointed': ['user', 'previousGc'],
    };

    for (const [action, keys] of Object.entries(expected)) {
      const events = all.items.filter((event) => event.action === action);
      expect(events, action).toHaveLength(1);
      const [event] = events;
      expect(Object.keys(event?.data as object).sort(), action).toEqual([...keys].sort());
      expect(event?.actor, action).toEqual(adminRef);
      expect(event?.at).toBe(t.deps.now().toISOString());
    }
    expect(all.items).toHaveLength(Object.keys(expected).length);
  });

  it('resolves the stored userId to a user PersonRef and keeps plain keys plain', () => {
    const by = (action: string) => all.items.find((event) => event.action === action);
    expect(by('role.granted')).toMatchObject({
      targetType: 'user',
      targetId: requester.id,
      data: { user: ref(requester), role: 'handler' },
    });
    expect(by('gc.appointed')?.data).toEqual({ user: handlerRef, previousGc: null });
    expect(by('user.invited')).toMatchObject({
      targetId: invited,
      data: {
        user: { id: invited, name: 'New Person', erased: false },
        roles: ['handler'],
        outsideDomains: false,
      },
    });
    expect(by('email_domain.removed')).toMatchObject({
      targetType: 'email_domain',
      targetId: domainId,
      data: { domain: 'extra.sa' },
    });
    expect(by('calendar_day.updated')?.data).toMatchObject({
      fromKind: 'holiday',
      toKind: 'seasonal_hours',
      fromStartTime: null,
      toStartTime: '10:00',
    });
  });

  it('lists newest first and never a request event', async () => {
    const stored = await t.deps.db
      .selectFrom('audit_events')
      .select('target_id')
      .where('tenant_id', '=', tenant.tenantId)
      .where('target_type', '=', 'request')
      .execute();
    // Not vacuous: the tenant does hold a request event.
    expect(stored.map((row) => row.target_id)).toContain(requestId);
    expect(all.items.map((event) => event.targetType)).not.toContain('request');
    expect(all.items.map((event) => event.targetId)).not.toContain(requestId);
    expect(all.items.at(0)?.action).toBe('gc.appointed');
    expect(all.items.at(-1)?.action).toBe('email_domain.added');
  });

  it("never shows another tenant's events", () => {
    const domains = all.items
      .filter((event) => event.action === 'email_domain.added')
      .map((event) => (event.data as { domain: string }).domain);
    expect(domains).toEqual(['extra.sa']);
  });

  it('pages through events at the same instant, each exactly once', async () => {
    // Every event shares one instant, so the ID alone decides where a page ends.
    expect(new Set(all.items.map((event) => event.at)).size).toBe(1);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listAuditEvents(t.deps, adminOf(tenant), {
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.items).toHaveLength(1);
      seen.push(...page.items.map((event) => event.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    expect(seen).toEqual(all.items.map((event) => event.id));
  });

  it('refuses a cursor of another list with a field error', async () => {
    const foreign = Buffer.from(
      JSON.stringify({ o: 'history', at: '2026-11-08T07:00:00.000Z', id: requestId }),
    ).toString('base64url');

    const error = await refusalOf(listAuditEvents(t.deps, adminOf(tenant), { cursor: foreign }));

    expect(error.code).toBe('validation_failed');
  });

  it('shows an erased actor and an erased person in data as erased', async () => {
    const own = await makeTenantWithoutSection(t.deps);
    await grantRole(t.deps, adminOf(own), own.handlerOne.id, 'requester');
    await t.deps.db
      .updateTable('users')
      .set({ name: null, email: null, password_hash: null, erased_at: t.deps.now() })
      .where('id', 'in', [own.tenantAdmin.id, own.handlerOne.id])
      .execute();

    const page = await listAuditEvents(t.deps, testActor(own.tenantId, own.gc.id, ['gc']), {});
    const granted = page.items.find((event) => event.action === 'role.granted');

    expect(granted?.actor).toEqual({ id: own.tenantAdmin.id, name: null, erased: true });
    expect((granted?.data as { user: unknown } | undefined)?.user).toEqual({
      id: own.handlerOne.id,
      name: null,
      erased: true,
    });
  });

  it('is open to the GC and the Tenant-Admin, and refuses a handler and an IT-Admin with 403', async () => {
    const own = await makeTenantWithoutSection(t.deps);
    const itAdmin = await addUser(t.deps, own, 'Itadmin', 'it_admin');

    await listAuditEvents(t.deps, testActor(own.tenantId, own.gc.id, ['gc']), {});
    await listAuditEvents(t.deps, adminOf(own), {});
    for (const actor of [
      testActor(own.tenantId, own.handlerOne.id, ['handler']),
      testActor(own.tenantId, itAdmin.id, ['it_admin']),
    ]) {
      expect((await refusalOf(listAuditEvents(t.deps, actor, {}))).code).toBe('forbidden');
    }
  });
});

describe('listAuditEvents of an old gc.appointed', () => {
  it('reads a gc.appointed stored before previousGcId existed as previousGc null', async () => {
    const own = await makeTenantWithoutSection(t.deps);
    await t.deps.db.transaction().execute((tx) =>
      recordAuditEvent(
        { db: tx, now: t.deps.now },
        {
          tenantId: own.tenantId,
          actorId: own.tenantAdmin.id,
          action: 'gc.appointed',
          targetType: 'user',
          targetId: own.handlerOne.id,
          data: { userId: own.handlerOne.id },
        },
      ),
    );

    const stored = await t.deps.db
      .selectFrom('users')
      .select('name')
      .where('id', '=', own.handlerOne.id)
      .executeTakeFirstOrThrow();
    const { items } = await listAuditEvents(t.deps, adminOf(own), { limit: 100 });

    expect(items.find((event) => event.action === 'gc.appointed')?.data).toEqual({
      user: { id: own.handlerOne.id, name: stored.name, erased: false },
      previousGc: null,
    });
  });
});

describe('listAuditEvents of calendar events written before 0.26.0', () => {
  it('lists an old event with its label, endDate, and kind ramadan as they were', async () => {
    const own = await makeTenantWithoutSection(t.deps);
    const data = {
      kind: 'ramadan',
      label: 'ramadan',
      startDate: '2027-02-08',
      endDate: '2027-03-09',
      startTime: '10:00',
      endTime: '16:00',
    };
    await t.deps.db.transaction().execute((tx) =>
      recordAuditEvent(
        { db: tx, now: t.deps.now },
        {
          tenantId: own.tenantId,
          actorId: own.tenantAdmin.id,
          action: 'calendar_day.added',
          targetType: 'calendar_day',
          targetId: '01933b71-0000-7000-8000-0000000000c1',
          data,
        },
      ),
    );

    const { items } = await listAuditEvents(t.deps, adminOf(own), { limit: 100 });

    expect(items.find((event) => event.action === 'calendar_day.added')?.data).toEqual(data);
  });
});

describe('listAuditEvents of section changes', () => {
  it('shows a section manager and handlers as people, a missing manager as null, and erased people as erased', async () => {
    const tenant = await makeTenantWithoutSection(t.deps);
    const mona = await addUser(t.deps, tenant, 'Mona', 'section_manager');
    const sara = await addUser(t.deps, tenant, 'Sara', 'handler');
    const omar = await addUser(t.deps, tenant, 'Omar', 'handler');
    const gc = testActor(tenant.tenantId, tenant.gc.id, ['gc']);
    const id = await createSection(t.deps, gc, {
      name: 'Commercial',
      managerId: mona.id,
      handlerIds: [sara.id, omar.id],
    });
    const lost = { id, name: 'Commercial', managerId: null, handlerIds: [sara.id] };
    await t.deps.db.transaction().execute(async (tx) => {
      for (const event of [
        sectionUpdated(
          { id, name: 'Commercial', managerId: mona.id, handlerIds: [sara.id, omar.id] },
          lost,
        ),
        sectionDeleted(lost),
      ]) {
        await recordAuditEvent(
          { db: tx, now: t.deps.now },
          { tenantId: tenant.tenantId, actorId: tenant.gc.id, ...event },
        );
      }
    });
    await t.deps.db
      .updateTable('users')
      .set({ name: null, email: null, password_hash: null, erased_at: t.deps.now() })
      .where('id', '=', omar.id)
      .execute();

    const { items } = await listAuditEvents(t.deps, adminOf(tenant), { limit: 100 });

    const person = (user: { id: string; name: string }) => ({
      id: user.id,
      name: user.name,
      erased: false,
    });
    const erased = { id: omar.id, name: null, erased: true };
    const byAction = (action: string) => items.find((i) => i.action === action)?.data;
    const handlers = [erased, person(sara)].sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(byAction('section.created')).toEqual({
      name: 'Commercial',
      manager: person(mona),
      handlers,
    });
    expect(byAction('section.updated')).toEqual({
      fromName: 'Commercial',
      toName: 'Commercial',
      fromManager: person(mona),
      toManager: null,
      fromHandlers: handlers,
      toHandlers: [person(sara)],
    });
    expect(byAction('section.deleted')).toEqual({
      name: 'Commercial',
      manager: null,
      handlers: [person(sara)],
    });
  });
});

describe('listAuditEvents actorKind', () => {
  it('reads user, system, and a watheeq event with no actor, and resolves a watheeq invite change', async () => {
    const own = await makeTenantWithoutSection(t.deps);
    const invitee = await addUser(t.deps, own, 'Invitee', 'requester');
    const write = (
      event: ({ actorId: string } | { actorId: null; actorKind?: 'watheeq' }) & {
        action: string;
        targetId: string;
        data: Record<string, string>;
      },
    ) =>
      t.deps.db
        .transaction()
        .execute((tx) =>
          recordAuditEvent(
            { db: tx, now: t.deps.now },
            { tenantId: own.tenantId, targetType: 'user', ...event },
          ),
        );
    await write({
      actorId: own.tenantAdmin.id,
      action: 'role.granted',
      targetId: invitee.id,
      data: { userId: invitee.id, role: 'handler' },
    });
    await write({
      actorId: null,
      action: 'user.deactivated',
      targetId: invitee.id,
      data: { userId: invitee.id },
    });
    await write({
      actorId: null,
      actorKind: 'watheeq',
      action: 'user.invite_changed',
      targetId: invitee.id,
      data: { userId: invitee.id },
    });

    const { items } = await listAuditEvents(t.deps, adminOf(own), { limit: 100 });

    const kinds = Object.fromEntries(
      items.map((event) => [event.action, [event.actorKind, event.actor === null]]),
    );
    expect(kinds).toEqual({
      'role.granted': ['user', false],
      'user.deactivated': ['system', true],
      'user.invite_changed': ['watheeq', true],
    });
    expect(items.find((event) => event.action === 'user.invite_changed')?.data).toEqual({
      user: { id: invitee.id, name: invitee.name, erased: false },
    });
  });
});
