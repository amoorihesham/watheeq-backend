import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import { seedSection } from '../../../test/support/sections.ts';
import { addUser, makeTenant } from '../../../test/support/tenant.ts';
import type { Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import { closeRequest } from '../../requests/commands/close-request.ts';
import { reassignRequest } from '../../requests/commands/reassign-request.ts';
import {
  deleteSectionMembers,
  deleteSectionRow,
  lockSectionForDelete,
  renameSection,
} from '../queries.ts';
import { deleteSection } from './delete-section.ts';

const t = useTestDeps();
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let tenant: Tenant;
let other: Tenant;

const gcOf = (tn: Tenant) => testActor(tn.tenantId, tn.gc.id, ['gc']);

let made = 0;
const person = (role: Role) => addUser(t.deps, tenant, `D${++made}x`, role);

async function refusalOf(work: Promise<unknown>) {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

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

beforeAll(async () => {
  tenant = await makeTenant(t.deps, { domain: `delete-section-${randomUUID()}.sa` });
  other = await makeTenant(t.deps, { domain: `delete-section-other-${randomUUID()}.sa` });
});

describe('deleteSection', () => {
  it('removes the section and its members, frees them, and writes one event', async () => {
    const mona = await person('section_manager');
    const sara = await person('handler');
    const keep = await seedSection(t.deps, tenant.tenantId, 'Kept section', {});
    const id = await seedSection(t.deps, tenant.tenantId, 'Doomed', {
      managerId: mona.id,
      handlerIds: [sara.id],
    });

    await deleteSection(t.deps, gcOf(tenant), id);

    const state = await stateOf(tenant);
    expect(state.sections.map((s) => s.id)).toContain(keep);
    expect(state.sections.map((s) => s.id)).not.toContain(id);
    expect(state.members.filter((m) => m.section_id === id)).toEqual([]);
    expect(await eventsOf(id)).toEqual([
      {
        actor_id: tenant.gc.id,
        action: 'section.deleted',
        target_type: 'section',
        data: { name: 'Doomed', manager: mona.id, handlers: [sara.id] },
      },
    ]);
  });

  it('lets the Tenant-Admin remove a managerless section', async () => {
    const id = await seedSection(t.deps, tenant.tenantId, 'Managerless delete', {});

    await deleteSection(
      t.deps,
      testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']),
      id,
    );

    const [event] = await eventsOf(id);
    expect(event?.data).toEqual({ name: 'Managerless delete', manager: null, handlers: [] });
  });

  it.each([
    ['a handler', 'handler'],
    ['a section manager', 'section_manager'],
    ['a requester', 'requester'],
    ['the IT-Admin', 'it_admin'],
  ] as const)('refuses %s with 403 and writes nothing', async (_name, role) => {
    const mona = await person('section_manager');
    const id = await seedSection(t.deps, tenant.tenantId, `Forbidden ${++made}`, {
      managerId: mona.id,
    });
    const caller = await person(role);
    const before = await stateOf(tenant);

    const refusal = await refusalOf(
      deleteSection(t.deps, testActor(tenant.tenantId, caller.id, [role]), id),
    );

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(await stateOf(tenant)).toEqual(before);
  });

  it('answers 404 for an unknown ID and another tenant section, before the 403', async () => {
    const theirs = await seedSection(t.deps, other.tenantId, 'Theirs delete', {});
    const before = await stateOf(tenant);
    const beforeOther = await stateOf(other);

    for (const [actor, id] of [
      [gcOf(tenant), randomUUID()],
      [gcOf(tenant), theirs],
      [testActor(tenant.tenantId, tenant.handlerOne.id, ['handler']), theirs],
    ] as const) {
      const refusal = await refusalOf(deleteSection(t.deps, actor, id));
      expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
    }

    expect(await stateOf(tenant)).toEqual(before);
    expect(await stateOf(other)).toEqual(beforeOther);
  });

  it('answers 404 the second time', async () => {
    const id = await seedSection(t.deps, tenant.tenantId, 'Twice', {});
    await deleteSection(t.deps, gcOf(tenant), id);

    const refusal = await refusalOf(deleteSection(t.deps, gcOf(tenant), id));

    expect(refusal).toMatchObject({ kind: 'not_found' });
    expect(await eventsOf(id)).toHaveLength(1);
  });

  // Guard: the `FOR UPDATE` of `lockSectionForDelete` called in delete-section.ts. A change that
  // holds the row finishes first, and the event records what the section held after it.
  it('waits for a change in flight and records its result as what was removed', async () => {
    const mona = await person('section_manager');
    const id = await seedSection(t.deps, tenant.tenantId, 'Delete race start', {
      managerId: mona.id,
    });
    const change = await heldOpen(t.deps.db, async (tx) => {
      await renameSection(tx, tenant.tenantId, id, 'Delete race renamed');
    });

    const removal = deleteSection(t.deps, gcOf(tenant), id);
    await waitForLockWaiters(t.deps.db, 1);
    change.release();
    await change.done;
    await removal;

    const [event] = await eventsOf(id);
    expect(event?.data).toEqual({
      name: 'Delete race renamed',
      manager: mona.id,
      handlers: [],
    });
  });

  // Guard: `if (!section) throw not_found` inside the transaction of delete-section.ts. A delete in
  // flight holds the row; the second delete passed its plain 404 read, waits, and must find the
  // section gone and answer 404, not fail on a missing row.
  it('answers 404, not 500, to a second delete that waited for the first', async () => {
    const mona = await person('section_manager');
    const id = await seedSection(t.deps, tenant.tenantId, 'Double delete', { managerId: mona.id });
    const first = await heldOpen(t.deps.db, async (tx) => {
      await lockSectionForDelete(tx, tenant.tenantId, id);
      await deleteSectionMembers(tx, tenant.tenantId, id);
      await deleteSectionRow(tx, tenant.tenantId, id);
    });
    const before = await stateOf(tenant);

    const second = refusalOf(deleteSection(t.deps, gcOf(tenant), id));
    await waitForLockWaiters(t.deps.db, 1);
    first.release();
    await first.done;

    expect(await second).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect(await eventsOf(id)).toEqual([]);
    expect((await stateOf(tenant)).events).toEqual(before.events);
  });

  // Guard: the tenant filter of `lockSectionRow` (queries.ts). `sectionExists` filters by tenant
  // too, so the lock's filter is reached only when another tenant holds a section with the same
  // ID (the key is `(tenant_id, id)`, so the database allows it). Without the filter the lock
  // returns the other tenant's row and the event records its name.
  it('locks and records its own tenant section when another tenant has the same section ID', async () => {
    const id = randomUUID();
    await t.deps.db
      .insertInto('sections')
      .values({ tenant_id: other.tenantId, id, name: 'Theirs same id', created_at: t.deps.now() })
      .execute();
    await t.deps.db
      .insertInto('sections')
      .values({ tenant_id: tenant.tenantId, id, name: 'Ours same id', created_at: t.deps.now() })
      .execute();

    await deleteSection(t.deps, gcOf(tenant), id);

    const [event] = await eventsOf(id);
    expect(event?.data).toMatchObject({ name: 'Ours same id' });
    expect((await stateOf(other)).sections.map((s) => s.name)).toContain('Theirs same id');
  });
});

describe('deleteSection and the request stamp (Q3)', () => {
  const stampOf = async (id: string) =>
    (
      await t.deps.db
        .selectFrom('requests')
        .select(['section_id', 'handler_id', 'state'])
        .where('tenant_id', '=', tenant.tenantId)
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).section_id;
  let named = 0;
  const filed = async () => (await submitRequest(t.deps, tenant, `StampReq${++named}x`)).id;

  it('clears the stamp of open and closed requests, and leaves other sections untouched', async () => {
    const omar = await person('handler');
    const ali = await person('handler');
    const doomed = await seedSection(t.deps, tenant.tenantId, 'Stamp doomed', {
      handlerIds: [omar.id],
    });
    const kept = await seedSection(t.deps, tenant.tenantId, 'Stamp kept', { handlerIds: [ali.id] });
    const [openId, closedId, keptId] = [await filed(), await filed(), await filed()] as [
      string,
      string,
      string,
    ];
    await acceptRequest(t.deps, gcOf(tenant), openId, { handlerId: omar.id });
    await acceptRequest(t.deps, gcOf(tenant), closedId, { handlerId: omar.id });
    await acceptRequest(t.deps, gcOf(tenant), keptId, { handlerId: ali.id });
    await closeRequest(t.deps, testActor(tenant.tenantId, omar.id, ['handler']), closedId, {
      outcome: 'withdrawn',
    });
    expect(await stampOf(closedId)).toBe(doomed);

    await deleteSection(t.deps, gcOf(tenant), doomed);

    expect(await stampOf(openId)).toBeNull();
    expect(await stampOf(closedId)).toBeNull();
    expect(await stampOf(keptId)).toBe(kept);
  });

  // Guard: requests are cleared before the section is locked (delete-section.ts). The delete
  // clears the request's stamp first, so it holds the request while it waits for the section's row
  // (held by a transaction), and the reassign waits behind it. Locking the section first instead
  // leaves the delete queued on the section with no request, so the reassign locks the request and
  // queues behind the delete on the section; when the hold ends, the delete takes the section and
  // waits for the request while the reassign waits for the section: a deadlock. (The reassign
  // reads the new handler's user row before it locks the request, so that row cannot be the hold.)
  it('ends without a deadlock when a reassign into the section is in flight', async () => {
    const omar = await person('handler');
    const ali = await person('handler');
    const doomed = await seedSection(t.deps, tenant.tenantId, 'Stamp deadlock', {
      handlerIds: [omar.id, ali.id],
    });
    const id = await filed();
    await acceptRequest(t.deps, gcOf(tenant), id, { handlerId: omar.id });
    const sectionHeld = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('sections')
        .select('id')
        .where('tenant_id', '=', tenant.tenantId)
        .where('id', '=', doomed)
        .forUpdate()
        .execute(),
    );
    const deleting = deleteSection(t.deps, gcOf(tenant), doomed);
    await waitForLockWaiters(t.deps.db, 1);
    const reassigning = reassignRequest(t.deps, gcOf(tenant), id, { handlerId: ali.id });
    await waitForLockWaiters(t.deps.db, 2);
    sectionHeld.release();
    await sectionHeld.done;
    await Promise.all([reassigning, deleting]);

    expect(await stampOf(id)).toBeNull();
    const gone = await t.deps.db
      .selectFrom('sections')
      .select('id')
      .where('tenant_id', '=', tenant.tenantId)
      .where('id', '=', doomed)
      .execute();
    expect(gone).toEqual([]);
  });
});
