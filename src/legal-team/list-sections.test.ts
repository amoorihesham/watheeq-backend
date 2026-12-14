import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../test/support/actors.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { seedSection } from '../../test/support/sections.ts';
import { addUser, makeTenantWithoutSection } from '../../test/support/tenant.ts';
import { Refusal } from '../core/refusal.ts';
import { listSections } from './list-sections.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let other: Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let mona: { id: string };
let ali: { id: string };
let sara: { id: string };
let omar: { id: string };
let dina: { id: string };
let commercial: string;
let disputes: string;

const ref = (id: string, name: string) => ({ id, name, erased: false });

beforeAll(async () => {
  tenant = await makeTenantWithoutSection(t.deps, { domain: `list-sections-${randomUUID()}.sa` });
  other = await makeTenantWithoutSection(t.deps, {
    domain: `list-sections-other-${randomUUID()}.sa`,
  });
  mona = await addUser(t.deps, tenant, 'Mona', 'section_manager');
  ali = await addUser(t.deps, tenant, 'Ali', 'section_manager');
  sara = await addUser(t.deps, tenant, 'Sara', 'handler');
  omar = await addUser(t.deps, tenant, 'Omar', 'handler');
  dina = await addUser(t.deps, tenant, 'Dina', 'handler');
  // Created out of name order, to see the list sorted.
  disputes = await seedSection(t.deps, tenant.tenantId, 'disputes', {
    handlerIds: [omar.id],
  });
  commercial = await seedSection(t.deps, tenant.tenantId, 'Commercial', {
    managerId: mona.id,
    handlerIds: [sara.id, dina.id],
  });
  await seedSection(t.deps, other.tenantId, 'Theirs', {});
});

describe('listSections', () => {
  const expected = () => [
    {
      id: commercial,
      name: 'Commercial',
      manager: ref(mona.id, 'Mona'),
      handlers: [ref(dina.id, 'Dina'), ref(sara.id, 'Sara')],
    },
    { id: disputes, name: 'disputes', manager: null, handlers: [ref(omar.id, 'Omar')] },
  ];

  it('gives the GC every section in name order, a managerless one with manager null', async () => {
    const reply = await listSections(t.deps, testActor(tenant.tenantId, tenant.gc.id, ['gc']));

    expect(reply).toEqual({ items: expected() });
  });

  it("gives the Tenant-Admin every section too, and never another tenant's", async () => {
    const reply = await listSections(
      t.deps,
      testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']),
    );

    expect(reply.items.map((s) => s.name)).toEqual(['Commercial', 'disputes']);
  });

  it('gives a section manager only the section they manage', async () => {
    const reply = await listSections(
      t.deps,
      testActor(tenant.tenantId, mona.id, ['section_manager']),
    );

    expect(reply).toEqual({ items: [expected()[0]] });
  });

  it('gives a section manager of no section an empty list', async () => {
    const reply = await listSections(
      t.deps,
      testActor(tenant.tenantId, ali.id, ['section_manager']),
    );

    expect(reply).toEqual({ items: [] });
  });

  it('shows an erased member as erased, with no name', async () => {
    const lina = await addUser(t.deps, tenant, 'Lina', 'handler');
    const id = await seedSection(t.deps, tenant.tenantId, 'Erased member', {
      handlerIds: [lina.id],
    });
    await t.deps.db
      .updateTable('users')
      .set({ name: null, email: null, password_hash: null, erased_at: t.deps.now() })
      .where('id', '=', lina.id)
      .execute();

    const reply = await listSections(t.deps, testActor(tenant.tenantId, tenant.gc.id, ['gc']));

    expect(reply.items.find((s) => s.id === id)?.handlers).toEqual([
      { id: lina.id, name: null, erased: true },
    ]);
  });

  it.each([
    ['handler', () => tenant.handlerOne.id],
    ['requester', () => tenant.handlerTwo.id],
    ['it_admin', () => tenant.itAdmin.id],
  ] as const)('refuses a %s with 403', async (role, userId) => {
    const refusal = await listSections(t.deps, testActor(tenant.tenantId, userId(), [role])).then(
      () => null,
      (e: unknown) => e,
    );

    expect(refusal).toBeInstanceOf(Refusal);
    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });
});
