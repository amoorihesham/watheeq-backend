import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import {
  makeBareTenant,
  makeTenant,
  TEST_PASSWORD,
  testPasswordHashOf,
} from '../../../test/support/tenant.ts';
import { verifyPassword } from '../../auth/password.ts';
import type { Role } from '../../core/permissions.ts';
import type { Db } from '../../platform/db/db.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { acme } from '../../scripts/demo-tenant.ts';
import { provisionTenant } from './provision-tenant.ts';

const t = useTestDeps();
let acmeId: string;
let ACME: ReturnType<typeof acme>;

beforeAll(async () => {
  ACME = acme(await testPasswordHashOf());
  const result = await provisionTenant(t.deps, ACME.input);
  if (!result.created) throw new Error('Acme should be new in a fresh database');
  acmeId = result.tenantId;
});

const domainsOf = (tenantId: string) =>
  t.deps.db
    .selectFrom('email_domains')
    .select('domain')
    .where('tenant_id', '=', tenantId)
    .execute();

function calendarOf(db: Db, tenantId: string) {
  return db
    .selectFrom('working_calendars')
    .select(['time_zone', 'work_days', 'working_start', 'working_end'])
    .where('tenant_id', '=', tenantId)
    .executeTakeFirstOrThrow();
}

function calendarDaysOf(db: Db, tenantId: string) {
  return db
    .selectFrom('calendar_days')
    .select(['kind', 'label', 'start_date', 'end_date', 'hours_start', 'hours_end'])
    .where('tenant_id', '=', tenantId)
    .orderBy('start_date')
    .orderBy('label')
    .execute();
}

function slaPoliciesOf(db: Db, tenantId: string) {
  return db
    .selectFrom('sla_policies')
    .select(['service_type', 'priority', 'sla_working_days', 'notice_working_hours'])
    .where('tenant_id', '=', tenantId)
    .orderBy('service_type')
    .orderBy('priority')
    .execute();
}

/** Every row the command can write, in a fixed order, to prove a second run touches nothing. */
async function everyRow(db: Db) {
  const tables = [
    'tenants',
    'email_domains',
    'users',
    'role_grants',
    'working_calendars',
    'calendar_days',
    'sla_policies',
    'audit_events',
  ] as const;
  const rows: Record<string, string[]> = {};
  for (const table of tables) {
    const all = await db.selectFrom(table).selectAll().execute();
    // Sorted as text, so the comparison never depends on the order Postgres returns rows in.
    rows[table] = all.map((row) => JSON.stringify(row)).sort();
  }
  return rows;
}

describe('provisionTenant with the Acme seed', () => {
  it('stores the FR-1.2 calendar: Riyadh, Sunday to Thursday, 08:00 to 17:00', async () => {
    expect(await calendarOf(t.deps.db, acmeId)).toEqual({
      time_zone: 'Asia/Riyadh',
      work_days: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
      working_start: '08:00',
      working_end: '17:00',
    });
  });

  it('stores Ramadan at 10:00 to 16:00, both 4-day Eids, Founding Day, and National Day for 1448 and 1449', async () => {
    const holiday = (label: string, start_date: string, end_date: string) => ({
      kind: 'holiday',
      label,
      start_date,
      end_date,
      hours_start: null,
      hours_end: null,
    });
    const ramadan = (start_date: string, end_date: string) => ({
      kind: 'ramadan',
      label: 'ramadan',
      start_date,
      end_date,
      hours_start: '10:00',
      hours_end: '16:00',
    });
    expect(await calendarDaysOf(t.deps.db, acmeId)).toEqual([
      holiday('national_day', '2026-09-23', '2026-09-23'),
      ramadan('2027-02-08', '2027-03-08'),
      holiday('founding_day', '2027-02-22', '2027-02-22'),
      holiday('eid_al_fitr', '2027-03-09', '2027-03-12'),
      holiday('eid_al_adha', '2027-05-16', '2027-05-19'),
      holiday('national_day', '2027-09-23', '2027-09-23'),
      ramadan('2028-01-28', '2028-02-25'),
      holiday('founding_day', '2028-02-22', '2028-02-22'),
      holiday('eid_al_fitr', '2028-02-26', '2028-02-29'),
      holiday('eid_al_adha', '2028-05-05', '2028-05-08'),
    ]);
  });

  it('stores the FR-1.4 SLA table', async () => {
    // service type, SLA normal, SLA urgent (working days); notice is 8 and 2 working hours.
    // In the PRD's order, which is also the enum's, and an enum sorts by declaration order.
    const fr14 = [
      ['contract_review', 5, 2],
      ['draft_contract', 7, 3],
      ['legal_opinion', 10, 4],
      ['investigation', 20, 10],
      ['litigation_case', 15, 5],
    ] as const;
    expect(await slaPoliciesOf(t.deps.db, acmeId)).toEqual(
      fr14.flatMap(([service_type, normal, urgent]) => [
        { service_type, priority: 'normal', sla_working_days: normal, notice_working_hours: 8 },
        { service_type, priority: 'urgent', sla_working_days: urgent, notice_working_hours: 2 },
      ]),
    );
  });

  it('stores acme.sa, a Tenant-Admin, an IT-Admin, a GC, two handlers, a section manager, and a Commercial handler, all active', async () => {
    const domains = await t.deps.db
      .selectFrom('email_domains')
      .select('domain')
      .where('tenant_id', '=', acmeId)
      .execute();
    expect(domains).toEqual([{ domain: 'acme.sa' }]);

    const users = await t.deps.db
      .selectFrom('users')
      .innerJoin('role_grants', (join) =>
        join
          .onRef('role_grants.tenant_id', '=', 'users.tenant_id')
          .onRef('role_grants.user_id', '=', 'users.id'),
      )
      .select(['users.email', 'users.status', 'role_grants.role', 'role_grants.granted_by'])
      .where('users.tenant_id', '=', acmeId)
      .orderBy('users.email')
      .execute();
    expect(users).toEqual([
      { email: 'admin@acme.sa', status: 'active', role: 'tenant_admin', granted_by: null },
      { email: 'commercial@acme.sa', status: 'active', role: 'handler', granted_by: null },
      { email: 'gc@acme.sa', status: 'active', role: 'gc', granted_by: null },
      { email: 'handler1@acme.sa', status: 'active', role: 'handler', granted_by: null },
      { email: 'handler2@acme.sa', status: 'active', role: 'handler', granted_by: null },
      { email: 'it@acme.sa', status: 'active', role: 'it_admin', granted_by: null },
      { email: 'manager@acme.sa', status: 'active', role: 'section_manager', granted_by: null },
    ]);
  });

  it('seeds the section Commercial with manager@acme.sa and commercial@acme.sa, and no one else', async () => {
    const sections = await t.deps.db
      .selectFrom('sections')
      .select(['id', 'name'])
      .where('tenant_id', '=', acmeId)
      .execute();
    expect(sections.map((s) => s.name)).toEqual(['Commercial']);

    const members = await t.deps.db
      .selectFrom('section_members')
      .innerJoin('users', 'users.id', 'section_members.user_id')
      .select(['users.email', 'section_members.is_manager'])
      .where('section_members.tenant_id', '=', acmeId)
      .where('section_members.section_id', '=', sections[0]?.id ?? '')
      .orderBy('users.email')
      .execute();
    expect(members).toEqual([
      { email: 'commercial@acme.sa', is_manager: false },
      { email: 'manager@acme.sa', is_manager: true },
    ]);
  });

  it('stores the password hash it is given, so a seeded user can log in', async () => {
    const { password_hash } = await t.deps.db
      .selectFrom('users')
      .select('password_hash')
      .where('tenant_id', '=', acmeId)
      .where('email', '=', 'gc@acme.sa')
      .executeTakeFirstOrThrow();

    expect(password_hash).toBe(await testPasswordHashOf());
    expect(await verifyPassword(TEST_PASSWORD, password_hash ?? '')).toBe(true);
  });

  it('leaves the password empty when given none', async () => {
    const result = await provisionTenant(t.deps, {
      name: 'No Password',
      domain: 'no-password.sa',
      users: [{ email: 'gc@no-password.sa', name: 'GC', roles: ['gc'], passwordHash: null }],
    });
    if (!result.created) throw new Error('expected a new tenant');

    const { password_hash } = await t.deps.db
      .selectFrom('users')
      .select('password_hash')
      .where('tenant_id', '=', result.tenantId)
      .executeTakeFirstOrThrow();
    expect(password_hash).toBeNull();
  });

  it('changes nothing when run again, even a day later', async () => {
    const before = await everyRow(t.deps.db);
    const later = fixedNow(new Date(DEMO_INSTANT.getTime() + 24 * 60 * 60 * 1000));

    const again = await provisionTenant({ db: t.deps.db, now: later }, ACME.input);

    expect(again).toEqual({ created: false, tenantId: acmeId });
    expect(await everyRow(t.deps.db)).toEqual(before);
  });
});

describe('makeTenant', () => {
  it('builds a second tenant the same way, on its own domain', async () => {
    const other = await makeTenant(t.deps);

    expect(other.tenantId).not.toBe(acmeId);
    expect(other.domain).toMatch(/^tenant-\d+\.sa$/);
    expect(other.gc.email).toBe(`gc@${other.domain}`);
    expect(await calendarOf(t.deps.db, other.tenantId)).toEqual(
      await calendarOf(t.deps.db, acmeId),
    );
    expect(await calendarDaysOf(t.deps.db, other.tenantId)).toEqual(
      await calendarDaysOf(t.deps.db, acmeId),
    );
    expect(await slaPoliciesOf(t.deps.db, other.tenantId)).toEqual(
      await slaPoliciesOf(t.deps.db, acmeId),
    );
  });
});

describe('provisionTenant without a domain', () => {
  it('builds a tenant with no email_domains row, and a second call builds a second tenant', async () => {
    const input = { name: 'No Domain', users: [] };
    const first = await provisionTenant(t.deps, input);
    const second = await provisionTenant(t.deps, input);
    if (!first.created || !second.created) throw new Error('expected two new tenants');

    expect(second.tenantId).not.toBe(first.tenantId);
    expect(await domainsOf(first.tenantId)).toEqual([]);
    expect(await domainsOf(second.tenantId)).toEqual([]);
    expect(await calendarOf(t.deps.db, first.tenantId)).toEqual(
      await calendarOf(t.deps.db, acmeId),
    );
  });
});

describe('provisionTenant with an ineligible section member', () => {
  const person = (email: string, roles: Role[]) => ({
    email,
    name: email,
    roles,
    passwordHash: null,
  });

  // The guard is `ineligiblePeople` in `buildSectionAtSetup` (legal-team/commands).
  it.each([
    ['a manager without section_manager', ['handler'], ['handler']],
    ['a handler without handler', ['section_manager'], ['requester']],
    ['the GC as a handler', ['section_manager'], ['gc']],
  ] as const)('rolls the whole setup back for %s', async (_label, managerRoles, memberRoles) => {
    const domain = `ineligible-${managerRoles.join('')}-${memberRoles.join('')}.sa`;
    await expect(
      provisionTenant(t.deps, {
        name: 'Ineligible',
        domain,
        users: [
          person(`m@${domain}`, [...managerRoles]),
          person(`h@${domain}`, [...memberRoles]),
        ],
        sections: [{ name: 'Bad', managerEmail: `m@${domain}`, handlerEmails: [`h@${domain}`] }],
      }),
    ).rejects.toThrow(/may not be in it/);

    const left = await t.deps.db
      .selectFrom('email_domains')
      .select('tenant_id')
      .where('domain', '=', domain)
      .execute();
    expect(left).toEqual([]);
  });

  it('refuses a person put in two sections', async () => {
    const domain = 'twice.sa';
    await expect(
      provisionTenant(t.deps, {
        name: 'Twice',
        domain,
        users: [
          person(`m1@${domain}`, ['section_manager']),
          person(`m2@${domain}`, ['section_manager']),
          person(`h@${domain}`, ['handler']),
        ],
        sections: [
          { name: 'One', managerEmail: `m1@${domain}`, handlerEmails: [`h@${domain}`] },
          { name: 'Two', managerEmail: `m2@${domain}`, handlerEmails: [`h@${domain}`] },
        ],
      }),
    ).rejects.toThrow(/already in a section/);
  });
});

describe('makeBareTenant', () => {
  it('holds only a Tenant-Admin and no domain', async () => {
    const bare = await makeBareTenant(t.deps);

    const users = await t.deps.db
      .selectFrom('users')
      .innerJoin('role_grants', 'role_grants.user_id', 'users.id')
      .select(['users.id', 'role_grants.role'])
      .where('users.tenant_id', '=', bare.tenantId)
      .execute();
    expect(users).toEqual([{ id: bare.tenantAdmin.id, role: 'tenant_admin' }]);
    expect(await domainsOf(bare.tenantId)).toEqual([]);
  });
});
