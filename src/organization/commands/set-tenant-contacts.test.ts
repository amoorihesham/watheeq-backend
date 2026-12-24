import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, liveDay, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import {
  addActiveOperator,
  clearOperators,
  runWhileActorChanges,
} from '../../../test/support/operators.ts';
import { makeBareTenant } from '../../../test/support/tenant.ts';
import {
  deletionDay,
  endDateOnDay,
  lastReadOnlyDay,
  markDeleted,
  openSuspensionRow,
  setEndsOn,
} from '../../../test/support/tenant-lifecycle.ts';
import { Refusal } from '../../core/refusal.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { riyadhDate } from '../core/tenant-lifecycle.ts';
import { findCustomerContactsOf } from '../queries.ts';
import { setTenantContacts } from './set-tenant-contacts.ts';

const t = useTestDeps();
beforeEach(() => clearOperators(t.ownerUrl));

const alpha = { name: 'Alpha Example', email: 'alpha@customer.example', locale: 'ar' } as const;
const beta = { name: 'Beta Example', email: 'beta@customer.example', locale: 'en' } as const;

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Refusal)) throw new Error(`expected a Refusal, got ${String(error)}`);
  return error;
}

const contactsOf = async (tenantId: string) =>
  (await findCustomerContactsOf(t.deps.db, [tenantId])).map(({ name, email, locale }) => ({
    name,
    email,
    locale,
  }));

const records = async (tenantId: string) => ({
  audit: await t.deps.db
    .selectFrom('audit_events')
    .select('action')
    .where('tenant_id', '=', tenantId)
    .execute(),
  operator: await t.deps.db
    .selectFrom('operator_events')
    .select(['action', 'operator_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tenantId)
    .execute(),
});

async function setUp(role: 'owner' | 'billing' | 'support' = 'owner') {
  const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role });
  const tenant = await makeBareTenant(t.deps);
  return { actor: { operatorId: operator.operatorId, role }, tenantId: tenant.tenantId };
}

async function expectNothingWritten(tenantId: string, contacts: unknown[] = []) {
  expect(await contactsOf(tenantId)).toEqual(contacts);
  expect(await records(tenantId)).toEqual({ audit: [], operator: [] });
}

describe('setTenantContacts', () => {
  it.each(['owner', 'billing'] as const)(
    'sets the list for %s and writes tenant.contacts_set with a count to the operator record only',
    async (role) => {
      const { actor, tenantId } = await setUp(role);

      await setTenantContacts(t.deps, actor, tenantId, { contacts: [alpha, beta] });

      expect(await contactsOf(tenantId)).toEqual([alpha, beta]);
      expect(await records(tenantId)).toEqual({
        audit: [],
        operator: [
          {
            action: 'tenant.contacts_set',
            operator_id: actor.operatorId,
            target_type: 'tenant',
            target_id: tenantId,
            data: { count: 2 },
          },
        ],
      });
    },
  );

  it('keeps the order of the list and lowercases the address', async () => {
    const { actor, tenantId } = await setUp();

    await setTenantContacts(t.deps, actor, tenantId, {
      contacts: [beta, { ...alpha, email: 'Alpha@Customer.EXAMPLE' }],
    });

    expect((await contactsOf(tenantId)).map((c) => c.email)).toEqual([
      'beta@customer.example',
      'alpha@customer.example',
    ]);
  });

  it('replaces the whole list and records each set', async () => {
    const { actor, tenantId } = await setUp();
    await setTenantContacts(t.deps, actor, tenantId, { contacts: [alpha, beta] });

    await setTenantContacts(t.deps, actor, tenantId, {
      contacts: [{ ...beta, name: 'Beta B.' }],
    });

    expect(await contactsOf(tenantId)).toEqual([{ ...beta, name: 'Beta B.' }]);
    expect((await records(tenantId)).operator.map((e) => e.data)).toEqual([
      { count: 2 },
      { count: 1 },
    ]);
  });

  it('writes no name or address into either record', async () => {
    const { actor, tenantId } = await setUp();

    await setTenantContacts(t.deps, actor, tenantId, { contacts: [alpha, beta] });

    const written = JSON.stringify(await records(tenantId)).toLowerCase();
    for (const text of ['alpha', 'beta', 'customer.example']) {
      expect(written).not.toContain(text);
    }
  });

  it('answers the same list again without writing anything more', async () => {
    const { actor, tenantId } = await setUp();
    await setTenantContacts(t.deps, actor, tenantId, { contacts: [alpha, beta] });
    const before = await records(tenantId);

    await setTenantContacts(t.deps, actor, tenantId, { contacts: [alpha, beta] });

    expect(await records(tenantId)).toEqual(before);
  });

  it('records a list with the same contacts in another order', async () => {
    const { actor, tenantId } = await setUp();
    await setTenantContacts(t.deps, actor, tenantId, { contacts: [alpha, beta] });

    await setTenantContacts(t.deps, actor, tenantId, { contacts: [beta, alpha] });

    expect(await contactsOf(tenantId)).toEqual([beta, alpha]);
    expect((await records(tenantId)).operator).toHaveLength(2);
  });

  it('accepts five contacts', async () => {
    const { actor, tenantId } = await setUp();
    const five = [1, 2, 3, 4, 5].map((n) => ({ ...alpha, email: `c${n}@customer.example` }));

    await setTenantContacts(t.deps, actor, tenantId, { contacts: five });

    expect(await contactsOf(tenantId)).toHaveLength(5);
  });

  it('is 403 for Support before the tenant is judged, writing nothing (guard: requireOperatorPermission)', async () => {
    const { actor, tenantId } = await setUp('support');

    const refused = await refusal(
      setTenantContacts(t.deps, actor, tenantId, { contacts: [alpha] }),
    );

    expect(refused).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    await expectNothingWritten(tenantId);
  });

  it('is 403 for a Support caller before any row is read (guard: requireOperatorPermission)', async () => {
    const unknown = {
      operatorId: '00000000-0000-7000-8000-000000000001',
      role: 'support',
    } as const;

    const refused = await refusal(
      setTenantContacts(t.deps, unknown, '00000000-0000-7000-8000-000000000000', {
        contacts: [alpha],
      }),
    );

    expect(refused).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('is 422 too_few for an empty list, keeping the old list (guard: the lower bound)', async () => {
    const { actor, tenantId } = await setUp();
    await setTenantContacts(t.deps, actor, tenantId, { contacts: [alpha] });
    const before = await records(tenantId);

    const refused = await refusal(setTenantContacts(t.deps, actor, tenantId, { contacts: [] }));

    expect(refused).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'contacts', code: 'too_few' }],
    });
    expect(await contactsOf(tenantId)).toEqual([alpha]);
    expect(await records(tenantId)).toEqual(before);
  });

  it('is 422 too_many for six contacts, writing nothing (guard: the upper bound)', async () => {
    const { actor, tenantId } = await setUp();
    const six = [1, 2, 3, 4, 5, 6].map((n) => ({ ...alpha, email: `c${n}@customer.example` }));

    const refused = await refusal(setTenantContacts(t.deps, actor, tenantId, { contacts: six }));

    expect(refused).toMatchObject({
      code: 'validation_failed',
      errors: [{ field: 'contacts', code: 'too_many' }],
    });
    await expectNothingWritten(tenantId);
  });

  it.each([
    ['an address with no domain', { ...alpha, email: 'alpha' }, 'contacts.1.email'],
    ['an address with a space', { ...alpha, email: 'hu da@customer.example' }, 'contacts.1.email'],
    ['an empty name', { ...alpha, email: 'a@customer.example', name: '' }, 'contacts.1.name'],
    ['a name of blanks', { ...alpha, email: 'a@customer.example', name: '   ' }, 'contacts.1.name'],
  ])(
    'is 422 invalid_format on the contact at fault for %s (guard: parseOperatorInput in checkContacts)',
    async (_what, bad, field) => {
      const { actor, tenantId } = await setUp();

      const refused = await refusal(
        setTenantContacts(t.deps, actor, tenantId, { contacts: [alpha, bad] }),
      );

      expect(refused).toMatchObject({
        code: 'validation_failed',
        errors: [{ field, code: 'invalid_format' }],
      });
      await expectNothingWritten(tenantId);
    },
  );

  it('is 422 invalid_value on the second of one address twice, whatever its case (guard: the duplicate check)', async () => {
    const { actor, tenantId } = await setUp();

    const refused = await refusal(
      setTenantContacts(t.deps, actor, tenantId, {
        contacts: [alpha, beta, { ...alpha, name: 'Other', email: 'ALPHA@customer.example' }],
      }),
    );

    expect(refused).toMatchObject({
      code: 'validation_failed',
      errors: [{ field: 'contacts.2.email', code: 'invalid_value' }],
    });
    await expectNothingWritten(tenantId);
  });

  it('is 404 for a tenant that does not exist, writing no event', async () => {
    const { actor } = await setUp();
    const missing = '00000000-0000-7000-8000-000000000000';

    const refused = await refusal(setTenantContacts(t.deps, actor, missing, { contacts: [alpha] }));

    expect(refused).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect((await records(missing)).operator).toEqual([]);
  });

  it.each([
    [
      'deleting (from the deletion day)',
      (d: string) => setEndsOn(t.ownerDb, d, endDateOnDay(riyadhDate(DEMO_INSTANT), deletionDay)),
    ],
    [
      'deleted',
      async (d: string) => {
        await setEndsOn(t.ownerDb, d, endDateOnDay(riyadhDate(DEMO_INSTANT), deletionDay + 12));
        await markDeleted(t.deps.db, d, DEMO_INSTANT);
      },
    ],
  ])(
    'is 409 invalid_transition for a %s tenant, keeping its list (guard: the closed check)',
    async (_name, end) => {
      const { actor, tenantId } = await setUp();
      await setTenantContacts(t.deps, actor, tenantId, { contacts: [alpha] });
      const before = await records(tenantId);
      await end(tenantId);

      const refused = await refusal(
        setTenantContacts(t.deps, actor, tenantId, { contacts: [beta] }),
      );

      expect(refused).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
      expect(await contactsOf(tenantId)).toEqual([alpha]);
      expect(await records(tenantId)).toEqual(before);
    },
  );

  it.each([
    ['suspended', (d: string) => openSuspensionRow(t.deps.db, d, DEMO_INSTANT)],
    ['read-only (day 1)', (d: string, today: string) => setEndsOn(t.ownerDb, d, today)],
    [
      'read-only (its last day)',
      (d: string, today: string) => setEndsOn(t.ownerDb, d, endDateOnDay(today, lastReadOnlyDay)),
    ],
  ])(
    'sets the list of a %s tenant, so a contact can be fixed before a notice',
    async (_name, put) => {
      const { actor, tenantId } = await setUp();
      const day = await liveDay(t.deps.db);
      await put(tenantId, day.date);

      await setTenantContacts({ ...t.deps, now: fixedNow(day.instant) }, actor, tenantId, {
        contacts: [alpha],
      });

      expect(await contactsOf(tenantId)).toEqual([alpha]);
    },
  );

  it('keeps one consistent list when two sets race (guard: findTenantRowForUpdate in setTenantContacts)', async () => {
    const a = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const b = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'billing' });
    const tenant = await makeBareTenant(t.deps);
    const holder = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('operators')
        .select('id')
        .where('id', 'in', [a.operatorId, b.operatorId])
        .forUpdate()
        .execute(),
    );
    const racing = Promise.allSettled([
      setTenantContacts(t.deps, { operatorId: a.operatorId, role: 'owner' }, tenant.tenantId, {
        contacts: [alpha, beta],
      }),
      setTenantContacts(t.deps, { operatorId: b.operatorId, role: 'billing' }, tenant.tenantId, {
        contacts: [alpha],
      }),
    ]);
    const where = await blockedOrSettled(t.deps.db, 2, racing);
    holder.release();
    await holder.done;
    const results = await racing;

    expect(where).toBe('blocked');
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const stored = await contactsOf(tenant.tenantId);
    expect([[alpha, beta], [alpha]]).toContainEqual(stored);
    expect((await records(tenant.tenantId)).operator).toHaveLength(2);
  });

  it.each([
    ['deactivated', 'unauthenticated'],
    ['demoted', 'forbidden'],
  ] as const)(
    'refuses a caller %s while the set waits, writing nothing (guard: lockOperatorCaller in setTenantContacts)',
    async (change, kind) => {
      const tenant = await makeBareTenant(t.deps);
      const { where, error } = await runWhileActorChanges(t.deps, change, DEMO_INSTANT, (actor) =>
        setTenantContacts(t.deps, actor, tenant.tenantId, { contacts: [alpha] }),
      );

      expect(where).toBe('blocked');
      expect(error).toMatchObject({ kind });
      await expectNothingWritten(tenant.tenantId);
    },
  );
});
