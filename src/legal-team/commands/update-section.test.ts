import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { seedSection } from '../../../test/support/sections.ts';
import { addUser, makeTenant } from '../../../test/support/tenant.ts';
import type { Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import {
  deleteSectionMembers,
  deleteSectionRow,
  insertSectionMembersIfFree,
  lockSectionForDelete,
  renameSection,
} from '../queries.ts';
import { updateSection } from './update-section.ts';

const t = useTestDeps();
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let tenant: Tenant;
let other: Tenant;

const gcOf = (tn: Tenant) => testActor(tn.tenantId, tn.gc.id, ['gc']);
const adminOf = (tn: Tenant) => testActor(tn.tenantId, tn.tenantAdmin.id, ['tenant_admin']);

let made = 0;
const person = (role: Role, tn: Tenant = tenant) => addUser(t.deps, tn, `U${++made}x`, role);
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

const eventsOf = (id: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'action', 'target_type', 'data'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('target_id', '=', id)
    .orderBy('id')
    .execute();

const membersOf = (id: string) =>
  t.deps.db
    .selectFrom('section_members')
    .select(['user_id', 'is_manager'])
    .where('section_id', '=', id)
    .orderBy('user_id')
    .execute();

const byId = (rows: { user_id: string; is_manager: boolean }[]) =>
  [...rows].sort((a, b) => (a.user_id < b.user_id ? -1 : 1));

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `update-section-${randomUUID()}.sa` });
  other = await makeTenant(t.deps, { domain: `update-section-other-${randomUUID()}.sa` });
});

describe('updateSection', () => {
  it('replaces manager and handlers, moves memberships, and writes one event', async () => {
    const mona = await manager();
    const ali = await manager();
    const sara = await handler();
    const omar = await handler();
    const lina = await handler();
    const id = await seedSection(t.deps, tenant.tenantId, 'Before replace', {
      managerId: mona.id,
      handlerIds: [sara.id, omar.id],
    });

    await updateSection(t.deps, gcOf(tenant), id, {
      name: '  After replace ',
      managerId: ali.id,
      handlerIds: [omar.id, lina.id],
    });

    expect(await membersOf(id)).toEqual(
      byId([
        { user_id: ali.id, is_manager: true },
        { user_id: omar.id, is_manager: false },
        { user_id: lina.id, is_manager: false },
      ]),
    );
    const name = await t.deps.db
      .selectFrom('sections')
      .select('name')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(name.name).toBe('After replace');
    expect(await eventsOf(id)).toEqual([
      {
        actor_id: tenant.gc.id,
        action: 'section.updated',
        target_type: 'section',
        data: {
          fromName: 'Before replace',
          toName: 'After replace',
          fromManager: mona.id,
          toManager: ali.id,
          fromHandlers: [sara.id, omar.id].sort(),
          toHandlers: [omar.id, lina.id].sort(),
        },
      },
    ]);
    // Sara left: she is free to join another section now.
    expect(await membersOf(id)).not.toContainEqual({ user_id: sara.id, is_manager: false });
  });

  // Guard: the no-change return in update-section.ts; always writing the event turns this red.
  it('writes no event for an update that changes nothing, in any handler order', async () => {
    const mona = await manager();
    const sara = await handler();
    const omar = await handler();
    const id = await seedSection(t.deps, tenant.tenantId, 'No change', {
      managerId: mona.id,
      handlerIds: [sara.id, omar.id],
    });
    const before = await stateOf(tenant);
    const body = { name: ' No change ', managerId: mona.id, handlerIds: [omar.id, sara.id] };

    await updateSection(t.deps, gcOf(tenant), id, body);
    await updateSection(t.deps, gcOf(tenant), id, body);

    expect(await stateOf(tenant)).toEqual(before);
    expect(await eventsOf(id)).toEqual([]);
  });

  it('writes one event for an update, and none for the identical second one', async () => {
    const mona = await manager();
    const id = await seedSection(t.deps, tenant.tenantId, 'Twice start', { managerId: mona.id });
    const body = { name: 'Twice done', managerId: mona.id, handlerIds: [] };

    await updateSection(t.deps, gcOf(tenant), id, body);
    await updateSection(t.deps, gcOf(tenant), id, body);

    expect(await eventsOf(id)).toHaveLength(1);
  });

  it('still refuses an invalid body that names the current state', async () => {
    const mona = await manager();
    const id = await seedSection(t.deps, tenant.tenantId, 'No change refused', {
      managerId: mona.id,
    });
    const refusal = await refusalOf(
      updateSection(t.deps, gcOf(tenant), id, { name: '  ', managerId: mona.id, handlerIds: [] }),
    );
    expect(refusal.errors).toEqual([{ field: 'name', code: 'required' }]);
  });

  it('lets the Tenant-Admin rename a section and keeps its own name as no repeat', async () => {
    const mona = await manager();
    const id = await seedSection(t.deps, tenant.tenantId, 'Own Name', { managerId: mona.id });

    await updateSection(t.deps, adminOf(tenant), id, {
      name: 'OWN NAME',
      managerId: mona.id,
      handlerIds: [],
    });

    const row = await t.deps.db
      .selectFrom('sections')
      .select('name')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row.name).toBe('OWN NAME');
  });

  it('gives a managerless section a manager again', async () => {
    const sara = await handler();
    const mona = await manager();
    const id = await seedSection(t.deps, tenant.tenantId, 'Managerless restore', {
      handlerIds: [sara.id],
    });

    await updateSection(t.deps, gcOf(tenant), id, {
      name: 'Managerless restore',
      managerId: mona.id,
      handlerIds: [sara.id],
    });

    expect(await membersOf(id)).toEqual(
      byId([
        { user_id: mona.id, is_manager: true },
        { user_id: sara.id, is_manager: false },
      ]),
    );
    const [event] = await eventsOf(id);
    expect(event?.data).toMatchObject({ fromManager: null, toManager: mona.id });
  });

  it('lets a handler of this section become its manager', async () => {
    const both = await manager();
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: tenant.tenantId,
        user_id: both.id,
        role: 'handler',
        granted_at: t.deps.now(),
      })
      .execute();
    const id = await seedSection(t.deps, tenant.tenantId, 'Promote', { handlerIds: [both.id] });

    await updateSection(t.deps, gcOf(tenant), id, {
      name: 'Promote',
      managerId: both.id,
      handlerIds: [],
    });

    expect(await membersOf(id)).toEqual([{ user_id: both.id, is_manager: true }]);
  });

  it.each([
    ['a handler', 'handler'],
    ['a section manager', 'section_manager'],
    ['a requester', 'requester'],
    ['the IT-Admin', 'it_admin'],
  ] as const)('refuses %s with 403 and writes nothing', async (_name, role) => {
    const mona = await manager();
    const id = await seedSection(t.deps, tenant.tenantId, `Forbidden ${++made}`, {
      managerId: mona.id,
    });
    const caller = await person(role);
    const before = await stateOf(tenant);

    const refusal = await refusalOf(
      updateSection(t.deps, testActor(tenant.tenantId, caller.id, [role]), id, {
        name: 'Changed',
        managerId: mona.id,
        handlerIds: [],
      }),
    );

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(await stateOf(tenant)).toEqual(before);
  });

  it('answers 404 for an unknown ID and for another tenant section, before the 403', async () => {
    const mona = await manager();
    const theirs = await seedSection(t.deps, other.tenantId, 'Theirs', {});
    const handlerActor = testActor(tenant.tenantId, tenant.handlerOne.id, ['handler']);
    const before = await stateOf(tenant);
    const beforeOther = await stateOf(other);

    for (const [actor, id] of [
      [gcOf(tenant), randomUUID()],
      [gcOf(tenant), theirs],
      [handlerActor, theirs],
    ] as const) {
      const refusal = await refusalOf(
        updateSection(t.deps, actor, id, { name: 'X', managerId: mona.id, handlerIds: [] }),
      );
      expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
    }

    expect(await stateOf(tenant)).toEqual(before);
    expect(await stateOf(other)).toEqual(beforeOther);
  });

  it('refuses a name another section has with 409 section_name_taken, and writes nothing', async () => {
    const mona = await manager();
    await seedSection(t.deps, tenant.tenantId, 'Taken update', {});
    const id = await seedSection(t.deps, tenant.tenantId, 'Free update', { managerId: mona.id });
    const before = await stateOf(tenant);

    const refusal = await refusalOf(
      updateSection(t.deps, gcOf(tenant), id, {
        name: ' taken UPDATE ',
        managerId: mona.id,
        handlerIds: [],
      }),
    );

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'section_name_taken' });
    expect(await stateOf(tenant)).toEqual(before);
  });

  it.each([
    ['a handler', async () => ({ handler: await inSection('handler'), manager: null })],
    ['a manager', async () => ({ handler: null, manager: await inSection('manager') })],
  ] as const)(
    'refuses %s of another section with 409 handler_in_other_section (FR-1.9), and writes nothing',
    async (_name, build) => {
      const found = await build();
      const mona = await manager();
      const id = await seedSection(t.deps, tenant.tenantId, `Own ${++made}`, {
        managerId: mona.id,
      });
      const before = await stateOf(tenant);

      const refusal = await refusalOf(
        updateSection(t.deps, gcOf(tenant), id, {
          name: `Own ${made}`,
          managerId: found.manager ?? mona.id,
          handlerIds: found.handler ? [found.handler] : [],
        }),
      );

      expect(refusal).toMatchObject({ kind: 'conflict', code: 'handler_in_other_section' });
      expect(await stateOf(tenant)).toEqual(before);
    },
  );

  it('answers 409 before 422', async () => {
    const taken = await inSection('handler');
    const requester = await person('requester');
    const mona = await manager();
    const id = await seedSection(t.deps, tenant.tenantId, `Order ${++made}`, {
      managerId: mona.id,
    });

    const refusal = await refusalOf(
      updateSection(t.deps, gcOf(tenant), id, {
        name: `Order ${made}`,
        managerId: mona.id,
        handlerIds: [taken, requester.id],
      }),
    );

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'handler_in_other_section' });
  });

  it('refuses invalid input with 422, and writes nothing', async () => {
    const mona = await manager();
    const sara = await handler();
    const requester = await person('requester');
    const id = await seedSection(t.deps, tenant.tenantId, `Invalid ${++made}`, {
      managerId: mona.id,
    });
    const before = await stateOf(tenant);

    const spaces = await refusalOf(
      updateSection(t.deps, gcOf(tenant), id, { name: '   ', managerId: mona.id, handlerIds: [] }),
    );
    const mixed = await refusalOf(
      updateSection(t.deps, gcOf(tenant), id, {
        name: 'Mixed',
        managerId: sara.id,
        handlerIds: [requester.id, sara.id],
      }),
    );

    expect(spaces.errors).toEqual([{ field: 'name', code: 'required' }]);
    expect(mixed.errors).toEqual([
      { field: 'handlerIds.1', code: 'invalid_value' },
      { field: 'managerId', code: 'handler_not_eligible' },
      { field: 'handlerIds.0', code: 'handler_not_eligible' },
    ]);
    expect(await stateOf(tenant)).toEqual(before);
  });

  // Guard: the section row lock `lockSectionForUpdate` called in update-section.ts. A first change
  // holds the row; the update must wait for it and then record that change as its `from`.
  it('makes a second update wait and record the first one as its from', async () => {
    const mona = await manager();
    const sara = await handler();
    const ali = await manager();
    const omar = await handler();
    const id = await seedSection(t.deps, tenant.tenantId, 'Race start', {
      managerId: mona.id,
      handlerIds: [sara.id],
    });
    const first = await heldOpen(t.deps.db, async (tx) => {
      await renameSection(tx, tenant.tenantId, id, 'Race first');
      await deleteSectionMembers(tx, tenant.tenantId, id);
      await insertSectionMembersIfFree(tx, tenant.tenantId, id, [
        { userId: ali.id, isManager: true },
        { userId: omar.id, isManager: false },
      ]);
    });

    const second = updateSection(t.deps, gcOf(tenant), id, {
      name: 'Race second',
      managerId: mona.id,
      handlerIds: [],
    });
    await waitForLockWaiters(t.deps.db, 1);
    first.release();
    await first.done;
    await second;

    const [event] = await eventsOf(id);
    expect(event?.data).toEqual({
      fromName: 'Race first',
      toName: 'Race second',
      fromManager: ali.id,
      toManager: mona.id,
      fromHandlers: [omar.id],
      toHandlers: [],
    });
    expect(await membersOf(id)).toEqual([{ user_id: mona.id, is_manager: true }]);
  });

  // Guard: the catch of the unique name index in `renameSection` (legal-team/queries.ts): with the
  // catch removed the loser's violation escapes as a 500.
  it('answers 409 section_name_taken to the loser of two renames to one name at once', async () => {
    const mona = await manager();
    const ali = await manager();
    const winnerId = await seedSection(t.deps, tenant.tenantId, `Rename win ${++made}`, {
      managerId: mona.id,
    });
    const loserId = await seedSection(t.deps, tenant.tenantId, `Rename lose ${made}`, {
      managerId: ali.id,
    });
    const name = `Rename race ${randomUUID()}`;
    const winner = await heldOpen(t.deps.db, async (tx) => {
      await renameSection(tx, tenant.tenantId, winnerId, name);
    });

    const loser = refusalOf(
      updateSection(t.deps, gcOf(tenant), loserId, {
        name: name.toUpperCase(),
        managerId: ali.id,
        handlerIds: [],
      }),
    );
    await waitForLockWaiters(t.deps.db, 1);
    winner.release();
    await winner.done;

    expect(await loser).toMatchObject({ kind: 'conflict', code: 'section_name_taken' });
    expect(await eventsOf(loserId)).toEqual([]);
    const row = await t.deps.db
      .selectFrom('sections')
      .select('name')
      .where('id', '=', loserId)
      .executeTakeFirstOrThrow();
    expect(row.name).toBe(`Rename lose ${made}`);
  });

  // Guard: the `ON CONFLICT` in `insertSectionMembersIfFree`, reached from update-section.ts when
  // another section takes the person after the update's read.
  it('answers 409 to the update that loses a person to another section at once', async () => {
    const mona = await manager();
    const ali = await manager();
    const shared = await handler();
    const mine = await seedSection(t.deps, tenant.tenantId, `Member race ${++made}`, {
      managerId: mona.id,
    });
    const taking = await seedSection(t.deps, tenant.tenantId, `Member taker ${made}`, {
      managerId: ali.id,
    });
    const winner = await heldOpen(t.deps.db, async (tx) => {
      await insertSectionMembersIfFree(tx, tenant.tenantId, taking, [
        { userId: shared.id, isManager: false },
      ]);
    });

    const loser = refusalOf(
      updateSection(t.deps, gcOf(tenant), mine, {
        name: `Member race ${made}`,
        managerId: mona.id,
        handlerIds: [shared.id],
      }),
    );
    await waitForLockWaiters(t.deps.db, 1);
    winner.release();
    await winner.done;

    expect(await loser).toMatchObject({ kind: 'conflict', code: 'handler_in_other_section' });
    expect(await membersOf(mine)).toEqual([{ user_id: mona.id, is_manager: true }]);
    expect(await eventsOf(mine)).toEqual([]);
  });

  // Guard: `if (!section) throw not_found` inside the transaction of update-section.ts. A delete in
  // flight holds the row; the update passed its plain 404 read, waits, and must answer 404 and
  // write nothing, not fail reading the missing section.
  it('answers 404, not 500, to an update that waited for a delete', async () => {
    const mona = await manager();
    const sara = await handler();
    const id = await seedSection(t.deps, tenant.tenantId, `Update after delete ${++made}`, {
      managerId: mona.id,
    });
    const removal = await heldOpen(t.deps.db, async (tx) => {
      await lockSectionForDelete(tx, tenant.tenantId, id);
      await deleteSectionMembers(tx, tenant.tenantId, id);
      await deleteSectionRow(tx, tenant.tenantId, id);
    });
    const before = await stateOf(tenant);

    const update = refusalOf(
      updateSection(t.deps, gcOf(tenant), id, {
        name: 'Too late',
        managerId: mona.id,
        handlerIds: [sara.id],
      }),
    );
    await waitForLockWaiters(t.deps.db, 1);
    removal.release();
    await removal.done;

    expect(await update).toMatchObject({ kind: 'not_found', code: 'not_found' });
    const after = await stateOf(tenant);
    expect(after.events).toEqual(before.events);
    expect(after.members.map((m) => m.user_id)).not.toContain(sara.id);
    expect(after.members.map((m) => m.user_id)).not.toContain(mona.id);
  });

  // Guard: the tenant filter of `lockSectionRow` (queries.ts), reached only when another tenant has
  // a section with the same ID, since `sectionExists` filters by tenant first. Without it the lock
  // returns the other tenant's row, and the event's `fromName` is its name.
  it('locks and records its own tenant section when another tenant has the same section ID', async () => {
    const mona = await manager();
    const id = randomUUID();
    await t.deps.db
      .insertInto('sections')
      .values({ tenant_id: other.tenantId, id, name: 'Theirs same id', created_at: t.deps.now() })
      .execute();
    await t.deps.db
      .insertInto('sections')
      .values({ tenant_id: tenant.tenantId, id, name: 'Ours same id', created_at: t.deps.now() })
      .execute();

    await updateSection(t.deps, gcOf(tenant), id, {
      name: 'Ours renamed',
      managerId: mona.id,
      handlerIds: [],
    });

    const [event] = await eventsOf(id);
    expect(event?.data).toMatchObject({ fromName: 'Ours same id', toName: 'Ours renamed' });
    expect((await stateOf(other)).sections.map((s) => s.name)).toContain('Theirs same id');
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
