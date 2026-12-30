import { sql } from 'kysely';
import { beforeEach, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  clearOperators,
  runWhileActorChanges,
} from '../../../test/support/operators.ts';
import { makeBareTenant, makeTenant } from '../../../test/support/tenant.ts';
import type { OperatorActor } from '../../core/operator-actor.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Db } from '../../platform/db/db.ts';
import { listCalendarSuggestions } from '../settings.ts';
import { getWorkingCalendar } from '../working-calendar.ts';
import { type CreateTenantInput, createTenant } from './create-tenant.ts';

const t = useTestDeps();
const asSupport = (operatorId: string): OperatorActor => ({ operatorId, role: 'support' });

beforeEach(() => clearOperators(t.ownerUrl));

const input = (overrides: Partial<CreateTenantInput> = {}): CreateTenantInput => ({
  name: 'Nakheel',
  adminEmail: 'Admin@Nakheel.sa',
  adminName: 'Layla Al-Otaibi',
  domain: 'nakheel.sa',
  ...overrides,
});

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Refusal)) throw new Error(`expected a Refusal, got ${String(error)}`);
  return error;
}

/** Everything createTenant can write, as counts, so a refusal can be shown to have written nothing. */
async function writes(db: Db) {
  const tables = [
    'tenants',
    'email_domains',
    'users',
    'role_grants',
    'invitations',
    'working_calendars',
    'calendar_days',
    'sla_policies',
    'audit_events',
    'outbox_emails',
    'operator_events',
  ] as const;
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const row = await db
      .selectFrom(table)
      .select(sql<number>`count(*)`.as('n'))
      .executeTakeFirstOrThrow();
    counts[table] = Number(row.n);
  }
  return counts;
}

const tenantsNamed = (name: string) =>
  t.deps.db.selectFrom('tenants').select('id').where('name', '=', name).execute();

describe('createTenant', () => {
  it('starts the tenant with no entry, all five suggestions, and no calendar_day.added event', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });

    const tenantId = await createTenant(
      t.deps,
      asSupport(operator.operatorId),
      input({ name: 'Yasmin', adminEmail: 'admin@yasmin.sa', domain: 'yasmin.sa' }),
    );

    expect((await getWorkingCalendar(t.deps.db, tenantId)).days).toEqual([]);
    const admin = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow();
    const { items } = await listCalendarSuggestions(
      t.deps,
      testActor(tenantId, admin.id, ['tenant_admin']),
    );
    expect(items.map((item) => [item.builtIn, item.startDate])).toEqual([
      ['ramadan', '2027-02-08'],
      ['founding_day', '2027-02-22'],
      ['eid_al_fitr', '2027-03-09'],
      ['eid_al_adha', '2027-05-16'],
      ['national_day', '2027-09-23'],
    ]);
    expect(
      await t.deps.db
        .selectFrom('audit_events')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('action', '=', 'calendar_day.added')
        .execute(),
    ).toEqual([]);
  });

  it('builds the defaults and one invited Tenant-Admin, and writes the three events and the email', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const reference = await makeBareTenant(t.deps);

    const tenantId = await createTenant(t.deps, asSupport(operator.operatorId), input());

    const rowsOf = async (id: string) => ({
      calendar: await t.deps.db
        .selectFrom('working_calendars')
        .select(['time_zone', 'work_days', 'working_start', 'working_end'])
        .where('tenant_id', '=', id)
        .execute(),
      days: (await getWorkingCalendar(t.deps.db, id)).days,
      sla: await t.deps.db
        .selectFrom('sla_policies')
        .select(['service_type', 'priority', 'sla_working_days', 'notice_working_hours'])
        .where('tenant_id', '=', id)
        .orderBy('service_type')
        .orderBy('priority')
        .execute(),
    });
    const created = await rowsOf(tenantId);
    expect(created.calendar).toEqual([
      {
        time_zone: 'Asia/Riyadh',
        work_days: expect.any(Array),
        working_start: expect.anything(),
        working_end: expect.anything(),
      },
    ]);
    expect(created.days).toEqual([]);
    expect(created.sla).toHaveLength(10);
    expect(created.sla[0]).toEqual({
      service_type: 'contract_review',
      priority: 'normal',
      sla_working_days: 5,
      notice_working_hours: 8,
    });
    // The same rows a provisioned tenant holds: both come from one builder.
    expect(created).toEqual(await rowsOf(reference.tenantId));

    expect(
      await t.deps.db.selectFrom('tenants').select('name').where('id', '=', tenantId).execute(),
    ).toEqual([{ name: 'Nakheel' }]);
    expect(
      await t.deps.db
        .selectFrom('email_domains')
        .select('domain')
        .where('tenant_id', '=', tenantId)
        .execute(),
    ).toEqual([{ domain: 'nakheel.sa' }]);
    const users = await t.deps.db
      .selectFrom('users')
      .select(['id', 'email', 'name', 'status', 'outside_domains'])
      .where('tenant_id', '=', tenantId)
      .execute();
    expect(users).toEqual([
      {
        id: expect.any(String),
        email: 'admin@nakheel.sa',
        name: 'Layla Al-Otaibi',
        status: 'invited',
        outside_domains: false,
      },
    ]);
    const adminId = users[0]?.id ?? '';
    expect(
      await t.deps.db
        .selectFrom('role_grants')
        .select(['user_id', 'role', 'granted_by'])
        .where('tenant_id', '=', tenantId)
        .execute(),
    ).toEqual([{ user_id: adminId, role: 'tenant_admin', granted_by: null }]);
    expect(
      await t.deps.db
        .selectFrom('outbox_emails')
        .select(['user_id', 'template', 'link_path'])
        .where('tenant_id', '=', tenantId)
        .execute(),
    ).toEqual([
      {
        user_id: adminId,
        template: 'user_invited',
        link_path: expect.stringMatching(/^\/accept-invite\?token=.+/),
      },
    ]);

    expect(
      await t.deps.db
        .selectFrom('audit_events')
        .select(['action', 'actor_id', 'actor_kind', 'target_type', 'target_id', 'data'])
        .where('tenant_id', '=', tenantId)
        .orderBy('action')
        .execute(),
    ).toEqual([
      {
        action: 'tenant.created',
        actor_id: null,
        actor_kind: 'watheeq',
        target_type: 'tenant',
        target_id: tenantId,
        data: { name: 'Nakheel', domain: 'nakheel.sa' },
      },
      {
        action: 'user.invited',
        actor_id: null,
        actor_kind: 'watheeq',
        target_type: 'user',
        target_id: adminId,
        data: { userId: adminId, roles: ['tenant_admin'], outsideDomains: false },
      },
    ]);
    expect(
      await t.deps.db
        .selectFrom('operator_events')
        .select(['action', 'operator_id', 'tenant_id', 'target_type', 'target_id', 'data'])
        .where('tenant_id', '=', tenantId)
        .execute(),
    ).toEqual([
      {
        action: 'tenant.created',
        operator_id: operator.operatorId,
        tenant_id: tenantId,
        target_type: 'tenant',
        target_id: tenantId,
        data: { name: 'Nakheel', domain: 'nakheel.sa' },
      },
    ]);
  });

  it('creates a tenant with no domain, whose Tenant-Admin is outside every domain', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });

    const tenantId = await createTenant(
      t.deps,
      { operatorId: operator.operatorId, role: 'owner' },
      input({ name: 'Bare', adminEmail: 'bare@bare.sa', domain: null }),
    );

    expect(
      await t.deps.db
        .selectFrom('email_domains')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .execute(),
    ).toEqual([]);
    expect(
      (
        await t.deps.db
          .selectFrom('users')
          .select('outside_domains')
          .where('tenant_id', '=', tenantId)
          .executeTakeFirstOrThrow()
      ).outside_domains,
    ).toBe(true);
    expect(
      (
        await t.deps.db
          .selectFrom('audit_events')
          .select('data')
          .where('tenant_id', '=', tenantId)
          .where('action', '=', 'tenant.created')
          .executeTakeFirstOrThrow()
      ).data,
    ).toEqual({ name: 'Bare', domain: null });
  });

  it('is 422 public_email_domain for gmail.com, in any case, writing nothing', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const before = await writes(t.deps.db);

    const refused = await refusal(
      createTenant(t.deps, asSupport(operator.operatorId), input({ domain: 'GMail.com' })),
    );

    expect(refused).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'domain', code: 'public_email_domain' }],
    });
    expect(await writes(t.deps.db)).toEqual(before);
  });

  it('is 422 for a blank name, a malformed domain, and a bad admin address, writing nothing', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const before = await writes(t.deps.db);

    const refused = await refusal(
      createTenant(
        t.deps,
        asSupport(operator.operatorId),
        input({ name: '   ', adminEmail: 'not-an-email', domain: 'acme' }),
      ),
    );

    expect(refused).toMatchObject({
      code: 'validation_failed',
      errors: [
        { field: 'name', code: 'invalid_format' },
        { field: 'adminEmail', code: 'invalid_format' },
        { field: 'domain', code: 'invalid_value' },
      ],
    });
    expect(await writes(t.deps.db)).toEqual(before);
  });

  it('reports both admin fields when both are invalid, writing nothing', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const before = await writes(t.deps.db);

    const refused = await refusal(
      createTenant(
        t.deps,
        asSupport(operator.operatorId),
        input({ adminEmail: 'not-an-email', adminName: 'a\nb' }),
      ),
    );

    expect(refused).toMatchObject({
      code: 'validation_failed',
      errors: [
        { field: 'adminEmail', code: 'invalid_format' },
        { field: 'adminName', code: 'invalid_format' },
      ],
    });
    expect(await writes(t.deps.db)).toEqual(before);
  });

  it('is 409 domain_taken for a domain another tenant holds, writing nothing', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const other = await makeTenant(t.deps, { domain: 'held.sa' });
    const before = await writes(t.deps.db);

    const refused = await refusal(
      createTenant(
        t.deps,
        asSupport(operator.operatorId),
        input({ adminEmail: 'a@held.sa', domain: 'held.sa' }),
      ),
    );

    expect(refused).toMatchObject({ kind: 'conflict', code: 'domain_taken' });
    expect(await writes(t.deps.db)).toEqual(before);
    expect(other.domain).toBe('held.sa');
  });

  it.each([
    ['no first domain', null, 'theirs-a.sa'],
    ['a different first domain', 'mine.sa', 'theirs-b.sa'],
  ])(
    "is 422 domain_not_registered on adminEmail for another tenant's domain, with %s, writing nothing",
    async (_, domain, theirs) => {
      const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
      await makeTenant(t.deps, { domain: theirs });
      const before = await writes(t.deps.db);

      const refused = await refusal(
        createTenant(
          t.deps,
          asSupport(operator.operatorId),
          input({ adminEmail: `Someone@${theirs.toUpperCase()}`, domain }),
        ),
      );

      expect(refused).toMatchObject({
        kind: 'invalid',
        code: 'validation_failed',
        errors: [{ field: 'adminEmail', code: 'domain_not_registered' }],
      });
      expect(await writes(t.deps.db)).toEqual(before);
    },
  );

  it('is 409 domain_taken, not 422, when the admin address is on the domain being created', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    await makeTenant(t.deps, { domain: 'held2.sa' });

    const refused = await refusal(
      createTenant(
        t.deps,
        asSupport(operator.operatorId),
        input({ adminEmail: 'x@held2.sa', domain: 'held2.sa' }),
      ),
    );

    expect(refused).toMatchObject({ kind: 'conflict', code: 'domain_taken' });
  });

  it('is 409 email_taken for an address that has an account outside every domain, writing nothing', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    await createTenant(
      t.deps,
      asSupport(operator.operatorId),
      input({ name: 'Has Account', adminEmail: 'dup@dup.sa', domain: null }),
    );
    const before = await writes(t.deps.db);

    const refused = await refusal(
      createTenant(
        t.deps,
        asSupport(operator.operatorId),
        input({ adminEmail: 'DUP@dup.sa', domain: null }),
      ),
    );

    expect(refused).toMatchObject({ kind: 'conflict', code: 'email_taken' });
    expect(await writes(t.deps.db)).toEqual(before);
  });

  it('is 403 for Billing, before anything else is judged, writing nothing', async () => {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'billing' });
    const before = await writes(t.deps.db);

    const refused = await refusal(
      createTenant(
        t.deps,
        { operatorId: operator.operatorId, role: 'billing' },
        input({ domain: 'gmail.com' }),
      ),
    );

    expect(refused).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(await writes(t.deps.db)).toEqual(before);
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['moved_to_billing', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the create waits, writing nothing (guard: lockOperatorCaller in createTenant)',
    async (change, kind) => {
      const before = await writes(t.deps.db);
      const { where, error } = await runWhileActorChanges(t.deps, change, DEMO_INSTANT, (actor) =>
        createTenant(
          t.deps,
          actor,
          input({ name: `Late ${change}`, domain: null, adminEmail: `late-${change}@late.sa` }),
        ),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      expect(await tenantsNamed(`Late ${change}`)).toEqual([]);
      expect(await writes(t.deps.db)).toEqual(before);
    },
  );

  async function raceTwo(inputs: [CreateTenantInput, CreateTenantInput]) {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    const b = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    // Both callers' rows are held, so both creates are certainly in flight before either runs.
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('operators')
        .select('id')
        .where('id', 'in', [a.operatorId, b.operatorId])
        .forUpdate()
        .execute(),
    );
    const racing = Promise.allSettled([
      createTenant(t.deps, asSupport(a.operatorId), inputs[0]),
      createTenant(t.deps, asSupport(b.operatorId), inputs[1]),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    return { where, results: await racing };
  }

  it('ends with one tenant when two creates take one domain at once (guard: insertEmailDomainIfFree in createTenant)', async () => {
    const { where, results } = await raceTwo([
      input({ name: 'Race D1', adminEmail: 'one@race-d1.sa', domain: 'race-d.sa' }),
      input({ name: 'Race D2', adminEmail: 'two@race-d2.sa', domain: 'race-d.sa' }),
    ]);

    expect(where).toBe('blocked');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      results
        .filter((r) => r.status === 'rejected')
        .map((r) => (r as PromiseRejectedResult).reason),
    ).toMatchObject([{ kind: 'conflict', code: 'domain_taken' }]);
    expect(
      await t.deps.db
        .selectFrom('email_domains')
        .select('id')
        .where('domain', '=', 'race-d.sa')
        .execute(),
    ).toHaveLength(1);
    expect([...(await tenantsNamed('Race D1')), ...(await tenantsNamed('Race D2'))]).toHaveLength(
      1,
    );
  });

  it('ends with one tenant when two creates invite one address at once (guard: the email_taken check in createTenant)', async () => {
    const { where, results } = await raceTwo([
      input({ name: 'Race E1', adminEmail: 'same@race-e.sa', domain: null }),
      input({ name: 'Race E2', adminEmail: 'same@race-e.sa', domain: null }),
    ]);

    expect(where).toBe('blocked');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      results
        .filter((r) => r.status === 'rejected')
        .map((r) => (r as PromiseRejectedResult).reason),
    ).toMatchObject([{ kind: 'conflict', code: 'email_taken' }]);
    expect(
      await t.deps.db
        .selectFrom('users')
        .select('id')
        .where('email', '=', 'same@race-e.sa')
        .execute(),
    ).toHaveLength(1);
    expect([...(await tenantsNamed('Race E1')), ...(await tenantsNamed('Race E2'))]).toHaveLength(
      1,
    );
  });
});
