import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { seedSection } from '../../../test/support/sections.ts';
import { addUser, makeTenant } from '../../../test/support/tenant.ts';
import type { Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { insertSectionIfFree, insertSectionMembersIfFree } from '../queries.ts';
import { createSection } from './create-section.ts';

const t = useTestDeps();
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let tenant: Tenant;
let other: Tenant;

const gcOf = (tn: Tenant) => testActor(tn.tenantId, tn.gc.id, ['gc']);
const adminOf = (tn: Tenant) => testActor(tn.tenantId, tn.tenantAdmin.id, ['tenant_admin']);

let made = 0;
/** A new active person in the tenant with one role, so no test shares a person with another. */
const person = (role: Role, tn: Tenant = tenant) => addUser(t.deps, tn, `P${++made}x`, role);
const manager = () => person('section_manager');
const handler = () => person('handler');

async function refusalOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

/** Everything a refused call must leave untouched, for this tenant. */
async function stateOf(tn: Tenant) {
  const sections = await t.deps.db
    .selectFrom('sections')
    .select(['id', 'name'])
    .where('tenant_id', '=', tn.tenantId)
    .orderBy('id')
    .execute();
  const members = await t.deps.db
    .selectFrom('section_members')
    .select(['user_id', 'section_id', 'is_manager'])
    .where('tenant_id', '=', tn.tenantId)
    .orderBy('user_id')
    .execute();
  const events = await t.deps.db
    .selectFrom('audit_events')
    .select('id')
    .where('tenant_id', '=', tn.tenantId)
    .where('action', 'like', 'section.%')
    .orderBy('id')
    .execute();
  return { sections, members, events };
}

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `create-section-${randomUUID()}.sa` });
  other = await makeTenant(t.deps, { domain: `create-section-other-${randomUUID()}.sa` });
});

describe('createSection', () => {
  it('writes the section, its members, and one event', async () => {
    const mona = await manager();
    const sara = await handler();
    const omar = await handler();
    const before = await stateOf(tenant);

    const id = await createSection(t.deps, gcOf(tenant), {
      name: '  Commercial create  ',
      managerId: mona.id,
      handlerIds: [sara.id, omar.id],
    });

    const after = await stateOf(tenant);
    expect(after.sections).toHaveLength(before.sections.length + 1);
    expect(after.sections).toContainEqual({ id, name: 'Commercial create' });
    expect(after.members.filter((m) => m.section_id === id)).toEqual(
      [
        { user_id: mona.id, section_id: id, is_manager: true },
        { user_id: sara.id, section_id: id, is_manager: false },
        { user_id: omar.id, section_id: id, is_manager: false },
      ].sort((a, b) => (a.user_id < b.user_id ? -1 : 1)),
    );
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select(['actor_id', 'action', 'target_type', 'target_id', 'data'])
      .where('tenant_id', '=', tenant.tenantId)
      .where('target_id', '=', id)
      .execute();
    expect(events).toEqual([
      {
        actor_id: tenant.gc.id,
        action: 'section.created',
        target_type: 'section',
        target_id: id,
        data: {
          name: 'Commercial create',
          manager: mona.id,
          handlers: [sara.id, omar.id].sort(),
        },
      },
    ]);
  });

  it('lets the Tenant-Admin build one with no handlers', async () => {
    const mona = await manager();

    const id = await createSection(t.deps, adminOf(tenant), {
      name: 'Alone',
      managerId: mona.id,
      handlerIds: [],
    });

    const state = await stateOf(tenant);
    expect(state.members.filter((m) => m.section_id === id)).toEqual([
      { user_id: mona.id, section_id: id, is_manager: true },
    ]);
  });

  it('lets a person who holds both roles be the manager', async () => {
    const mona = await manager();
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: tenant.tenantId,
        user_id: mona.id,
        role: 'handler',
        granted_at: t.deps.now(),
      })
      .execute();

    await createSection(t.deps, gcOf(tenant), {
      name: 'Both roles',
      managerId: mona.id,
      handlerIds: [],
    });

    expect((await stateOf(tenant)).members.map((m) => m.user_id)).toContain(mona.id);
  });

  it.each([
    ['a handler', 'handler'],
    ['a section manager', 'section_manager'],
    ['a requester', 'requester'],
    ['the IT-Admin', 'it_admin'],
  ] as const)('refuses %s with 403 and writes nothing', async (_name, role) => {
    const mona = await manager();
    const caller = await person(role);
    const before = await stateOf(tenant);

    const refusal = await refusalOf(
      createSection(t.deps, testActor(tenant.tenantId, caller.id, [role]), {
        name: 'Forbidden',
        managerId: mona.id,
        handlerIds: [],
      }),
    );

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(await stateOf(tenant)).toEqual(before);
  });

  it('refuses a name another section has, ignoring case and spaces, with 409 section_name_taken', async () => {
    await seedSection(t.deps, tenant.tenantId, 'Disputes taken', {});
    const mona = await manager();
    const before = await stateOf(tenant);

    const refusal = await refusalOf(
      createSection(t.deps, gcOf(tenant), {
        name: '  DISPUTES TAKEN ',
        managerId: mona.id,
        handlerIds: [],
      }),
    );

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'section_name_taken' });
    expect(await stateOf(tenant)).toEqual(before);
  });

  it('lets another tenant use the same name', async () => {
    await seedSection(t.deps, other.tenantId, 'Shared name', {});
    const mona = await manager();

    await createSection(t.deps, gcOf(tenant), {
      name: 'Shared name',
      managerId: mona.id,
      handlerIds: [],
    });
  });

  it.each([
    [
      'a handler',
      async () => ({ managerId: (await manager()).id, handlerIds: [await inSection('handler')] }),
    ],
    [
      'the manager of another section',
      async () => ({ managerId: await inSection('manager'), handlerIds: [] }),
    ],
  ] as const)(
    'refuses %s who is already in a section with 409 handler_in_other_section (FR-1.9)',
    async (_name, build) => {
      const input = await build();
      const before = await stateOf(tenant);

      const refusal = await refusalOf(
        createSection(t.deps, gcOf(tenant), { name: `Second ${++made}`, ...input }),
      );

      expect(refusal).toMatchObject({ kind: 'conflict', code: 'handler_in_other_section' });
      expect(await stateOf(tenant)).toEqual(before);
    },
  );

  it('answers section_name_taken when both 409 rules apply', async () => {
    const member = await inSection('handler');
    await seedSection(t.deps, tenant.tenantId, 'Both conflicts', {});
    const mona = await manager();

    const refusal = await refusalOf(
      createSection(t.deps, gcOf(tenant), {
        name: 'both conflicts',
        managerId: mona.id,
        handlerIds: [member],
      }),
    );

    expect(refusal).toMatchObject({ code: 'section_name_taken' });
  });

  it('answers 409 before 422 when a person is in a section and another is ineligible', async () => {
    const member = await inSection('handler');
    const requester = await person('requester');
    const mona = await manager();
    const before = await stateOf(tenant);

    const refusal = await refusalOf(
      createSection(t.deps, gcOf(tenant), {
        name: `Order ${++made}`,
        managerId: mona.id,
        handlerIds: [member, requester.id],
      }),
    );

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'handler_in_other_section' });
    expect(await stateOf(tenant)).toEqual(before);
  });

  it('answers 409 before 422 for a name of only spaces', async () => {
    const member = await inSection('handler');
    const mona = await manager();

    const refusal = await refusalOf(
      createSection(t.deps, gcOf(tenant), {
        name: '   ',
        managerId: mona.id,
        handlerIds: [member],
      }),
    );

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'handler_in_other_section' });
  });

  it('refuses a name of only spaces with 422 required, and writes nothing', async () => {
    const mona = await manager();
    const before = await stateOf(tenant);

    const refusal = await refusalOf(
      createSection(t.deps, gcOf(tenant), { name: '   ', managerId: mona.id, handlerIds: [] }),
    );

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'name', code: 'required' }]);
    expect(await stateOf(tenant)).toEqual(before);
  });

  it('refuses the manager among the handlers with 422 invalid_value, and writes nothing', async () => {
    const mona = await manager();
    const sara = await handler();
    const before = await stateOf(tenant);

    const refusal = await refusalOf(
      createSection(t.deps, gcOf(tenant), {
        name: `Self ${++made}`,
        managerId: mona.id,
        handlerIds: [sara.id, mona.id],
      }),
    );

    expect(refusal.errors).toEqual([{ field: 'handlerIds.1', code: 'invalid_value' }]);
    expect(await stateOf(tenant)).toEqual(before);
  });

  it('refuses each person who may not be there with 422 handler_not_eligible, and writes nothing', async () => {
    const asHandler = await handler();
    const requester = await person('requester');
    const sara = await handler();
    const gone = await handler();
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: t.deps.now() })
      .where('id', '=', gone.id)
      .execute();
    const foreign = await handler().then(() => person('handler', other));
    const before = await stateOf(tenant);

    const refusal = await refusalOf(
      createSection(t.deps, gcOf(tenant), {
        name: `Ineligible ${++made}`,
        managerId: asHandler.id,
        handlerIds: [sara.id, requester.id, tenant.gc.id, gone.id, foreign.id, randomUUID()],
      }),
    );

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([
      { field: 'managerId', code: 'handler_not_eligible' },
      { field: 'handlerIds.1', code: 'handler_not_eligible' },
      { field: 'handlerIds.2', code: 'handler_not_eligible' },
      { field: 'handlerIds.3', code: 'handler_not_eligible' },
      { field: 'handlerIds.4', code: 'handler_not_eligible' },
      { field: 'handlerIds.5', code: 'handler_not_eligible' },
    ]);
    expect(await stateOf(tenant)).toEqual(before);
    expect((await stateOf(other)).members.map((m) => m.user_id)).not.toContain(foreign.id);
  });

  it('refuses a GC who also holds the section_manager role, as the manager', async () => {
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: tenant.tenantId,
        user_id: tenant.gc.id,
        role: 'section_manager',
        granted_at: t.deps.now(),
      })
      .onConflict((c) => c.doNothing())
      .execute();
    const before = await stateOf(tenant);

    const refusal = await refusalOf(
      createSection(t.deps, gcOf(tenant), {
        name: `Gc ${++made}`,
        managerId: tenant.gc.id,
        handlerIds: [],
      }),
    );

    expect(refusal.errors).toEqual([{ field: 'managerId', code: 'handler_not_eligible' }]);
    expect(await stateOf(tenant)).toEqual(before);
  });

  // Guard: the ON CONFLICT DO NOTHING in `insertSectionMembersIfFree` (legal-team/queries.ts).
  // With a plain insert the loser's primary key violation escapes as a defect (500), not a 409.
  it('gives two sections taking one handler at once one 201 and one 409', async () => {
    const shared = await handler();
    const monaOne = await manager();
    const monaTwo = await manager();
    const winner = await heldOpen(t.deps.db, async (tx) => {
      const id = await insertSectionIfFree(
        tx,
        tenant.tenantId,
        `Race members one ${made}`,
        t.deps.now(),
      );
      await insertSectionMembersIfFree(tx, tenant.tenantId, id ?? '', [
        { userId: shared.id, isManager: false },
      ]);
    });
    const eventsBefore = (await stateOf(tenant)).events;

    const loser = refusalOf(
      createSection(t.deps, gcOf(tenant), {
        name: `Race members two ${made}`,
        managerId: monaTwo.id,
        handlerIds: [shared.id],
      }),
    );
    await waitForLockWaiters(t.deps.db, 1);
    winner.release();
    await winner.done;

    expect(await loser).toMatchObject({ kind: 'conflict', code: 'handler_in_other_section' });
    const state = await stateOf(tenant);
    expect(state.members.filter((m) => m.user_id === shared.id)).toHaveLength(1);
    expect(state.members.map((m) => m.user_id)).not.toContain(monaTwo.id);
    expect(state.sections.map((s) => s.name)).not.toContain(`Race members two ${made}`);
    expect(state.events).toEqual(eventsBefore);
    expect(monaOne.id).not.toBe(monaTwo.id);
  });

  // Guard: the ON CONFLICT DO NOTHING in `insertSectionIfFree` (legal-team/queries.ts).
  it('gives two sections with one name at once one 201 and one 409', async () => {
    const name = `Race name ${randomUUID()}`;
    const mona = await manager();
    const eventsBefore = (await stateOf(tenant)).events;
    const winner = await heldOpen(t.deps.db, (tx) =>
      insertSectionIfFree(tx, tenant.tenantId, name, t.deps.now()),
    );

    const loser = refusalOf(
      createSection(t.deps, gcOf(tenant), {
        name: name.toUpperCase(),
        managerId: mona.id,
        handlerIds: [],
      }),
    );
    await waitForLockWaiters(t.deps.db, 1);
    winner.release();
    await winner.done;

    expect(await loser).toMatchObject({ kind: 'conflict', code: 'section_name_taken' });
    const state = await stateOf(tenant);
    expect(state.sections.filter((s) => s.name.toLowerCase() === name.toLowerCase())).toHaveLength(
      1,
    );
    expect(state.members.map((m) => m.user_id)).not.toContain(mona.id);
    expect(state.events).toEqual(eventsBefore);
  });
});

/** A new person already in a section of their own, as its manager or as a handler; their ID. */
async function inSection(as: 'manager' | 'handler'): Promise<string> {
  const user = as === 'manager' ? await manager() : await handler();
  await seedSection(t.deps, tenant.tenantId, `Existing ${++made}`, {
    ...(as === 'manager' ? { managerId: user.id } : { handlerIds: [user.id] }),
  });
  return user.id;
}
