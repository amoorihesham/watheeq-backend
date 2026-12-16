import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { seedSection } from '../../test/support/sections.ts';
import { addRequester, addUser, makeTenantWithoutSection } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import { type ListUsersQuery, listUsers } from './list-users.ts';

const t = useTestDeps();
const DAY = 24 * 60 * 60_000;

function actorOf(tenantId: string, userId: string, role: Role): Actor {
  return { tenantId, userId, roles: [role], permissions: permissionsOf([role]) };
}

let tenant: Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let gc: Actor;
let ids: { sara: string; manager: string; gone: string; past: string; erased: string };

/** The names on one page, in order. */
async function namesOf(query: ListUsersQuery, actor = gc) {
  const page = await listUsers(t.deps, actor, query);
  return page.items.map((item) => item.name);
}

beforeAll(async () => {
  tenant = await makeTenantWithoutSection(t.deps, {
    name: 'Acme',
    domain: `users-${randomUUID()}.sa`,
  });
  gc = actorOf(tenant.tenantId, tenant.gc.id, 'gc');
  const sara = await addRequester(t.deps, tenant, 'Sara');
  const manager = await addUser(t.deps, tenant, 'Mona', 'section_manager');
  await t.deps.db
    .updateTable('role_grants')
    .set({ granted_by: tenant.gc.id })
    .where('user_id', '=', manager.id)
    .execute();
  const gone = await addUser(t.deps, tenant, 'Gone_Handler', 'handler');
  await t.deps.db
    .updateTable('users')
    .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
    .where('id', '=', gone.id)
    .execute();
  // An outgoing GC whose access ended yesterday: the grant is no longer a role.
  const past = await addUser(t.deps, tenant, 'Past', 'requester');
  await t.deps.db
    .insertInto('role_grants')
    .values({
      tenant_id: tenant.tenantId,
      user_id: past.id,
      role: 'outgoing_gc',
      granted_at: new Date(DEMO_INSTANT.getTime() - 30 * DAY),
      granted_by: tenant.gc.id,
      ends_at: new Date(DEMO_INSTANT.getTime() - DAY),
    })
    .execute();
  const erased = await addUser(t.deps, tenant, 'Erased', 'requester');
  await t.deps.db
    .updateTable('users')
    .set({ name: null, email: null, password_hash: null, erased_at: DEMO_INSTANT })
    .where('id', '=', erased.id)
    .execute();
  ids = { sara: sara.id, manager: manager.id, gone: gone.id, past: past.id, erased: erased.id };
});

describe('listUsers', () => {
  it('lists everyone by name, the erased user last', async () => {
    expect(await namesOf({})).toEqual([
      'Acme Admin',
      'Acme GC',
      'Acme Handler 1',
      'Acme Handler 2',
      'Acme IT',
      'Gone_Handler',
      'Mona',
      'Past',
      'Sara',
      null,
    ]);
  });

  it('with assignable=true lists active users holding request.work: handlers, the section manager, the GC', async () => {
    expect(await namesOf({ assignable: true })).toEqual([
      'Acme GC',
      'Acme Handler 1',
      'Acme Handler 2',
      'Mona',
    ]);
  });

  it('never lists an erased handler as assignable, even with status left active', async () => {
    const other = await makeTenantWithoutSection(t.deps, { domain: `users-${randomUUID()}.sa` });
    await t.deps.db
      .updateTable('users')
      .set({ name: null, email: null, password_hash: null, erased_at: DEMO_INSTANT })
      .where('id', '=', other.handlerTwo.id)
      .execute();
    const otherGc = actorOf(other.tenantId, other.gc.id, 'gc');

    const page = await listUsers(t.deps, otherGc, { assignable: true });

    expect(page.items.map((item) => item.id)).toEqual([other.gc.id, other.handlerOne.id]);
  });

  it('shows deactivatedAt on a deactivated user, and keeps them out of assignable=true', async () => {
    const all = (await listUsers(t.deps, gc, {})).items;
    const assignable = (await listUsers(t.deps, gc, { assignable: true })).items;

    expect(all.find((item) => item.id === ids.gone)).toMatchObject({
      status: 'deactivated',
      deactivatedAt: DEMO_INSTANT.toISOString(),
    });
    expect(all.find((item) => item.id === ids.sara)?.deactivatedAt).toBeNull();
    expect(assignable.map((item) => item.id)).not.toContain(ids.gone);
  });

  it('with assignable=false lists everyone else, including the deactivated handler', async () => {
    expect(await namesOf({ assignable: false })).toEqual([
      'Acme Admin',
      'Acme IT',
      'Gone_Handler',
      'Past',
      'Sara',
      null,
    ]);
  });

  it('filters by a live role only, so an ended outgoing GC grant matches nothing', async () => {
    expect(await namesOf({ role: 'handler' })).toEqual([
      'Acme Handler 1',
      'Acme Handler 2',
      'Gone_Handler',
    ]);
    expect(await namesOf({ role: 'outgoing_gc' })).toEqual([]);
  });

  it('filters by status, and combines filters', async () => {
    expect(await namesOf({ status: 'deactivated' })).toEqual(['Gone_Handler']);
    expect(await namesOf({ role: 'handler', status: 'active' })).toEqual([
      'Acme Handler 1',
      'Acme Handler 2',
    ]);
  });

  it('matches q anywhere in the name or email, ignoring case, with % and _ taken literally', async () => {
    expect(await namesOf({ q: 'HANDLER' })).toEqual([
      'Acme Handler 1',
      'Acme Handler 2',
      'Gone_Handler',
    ]);
    expect(await namesOf({ q: ` sara@${tenant.domain} ` })).toEqual(['Sara']);
    expect(await namesOf({ q: 'e_h' })).toEqual(['Gone_Handler']);
    expect(await namesOf({ q: '%' })).toEqual([]);
    expect(await namesOf({ q: '   ' })).toHaveLength(10);
  });

  it('gives each user their live roles and who granted them', async () => {
    const page = await listUsers(t.deps, gc, { q: 'Mona' });

    expect(page.items).toEqual([
      {
        id: ids.manager,
        name: 'Mona',
        email: `mona@${tenant.domain}`,
        status: 'active',
        roles: [
          {
            role: 'section_manager',
            grantedAt: DEMO_INSTANT.toISOString(),
            grantedBy: { id: tenant.gc.id, name: 'Acme GC', erased: false },
            endsAt: null,
          },
        ],
        sectionId: null,
        outsideDomains: false,
        erased: false,
        createdAt: DEMO_INSTANT.toISOString(),
        deactivatedAt: null,
      },
    ]);
  });

  it('leaves out a role grant that has ended', async () => {
    const [past] = (await listUsers(t.deps, gc, { q: 'Past' })).items;

    expect(past?.roles.map((grant) => grant.role)).toEqual(['requester']);
  });

  it('shows an erased user with no name or email', async () => {
    const page = await listUsers(t.deps, gc, { status: 'active' });

    expect(page.items.at(-1)).toMatchObject({
      id: ids.erased,
      name: null,
      email: null,
      erased: true,
    });
  });

  it('pages by name with no user twice or missing, across the erased user', async () => {
    const seen: (string | null)[] = [];
    let cursor: string | undefined;
    do {
      const page = await listUsers(t.deps, gc, { limit: 2, ...(cursor ? { cursor } : {}) });
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    const all = (await listUsers(t.deps, gc, {})).items.map((item) => item.id);
    expect(seen).toEqual(all);
  });

  it('refuses a cursor it did not write with cursor: invalid_value', async () => {
    const foreign = Buffer.from(
      JSON.stringify({ o: 'newest', at: DEMO_INSTANT.toISOString(), id: randomUUID() }),
    ).toString('base64url');

    for (const cursor of ['not-a-cursor', foreign]) {
      await expect(listUsers(t.deps, gc, { cursor })).rejects.toMatchObject({
        kind: 'invalid',
        code: 'validation_failed',
        errors: [{ field: 'cursor', code: 'invalid_value' }],
      });
    }
  });

  it.each(['tenant_admin', 'it_admin'] as const)('lets the %s list users', async (role) => {
    const admin = actorOf(tenant.tenantId, tenant.tenantAdmin.id, role);
    expect(await namesOf({ assignable: true }, admin)).toHaveLength(4);
  });

  it.each(['requester', 'handler', 'section_manager'] as const)(
    'refuses a %s with forbidden',
    async (role) => {
      const caller = actorOf(tenant.tenantId, ids.sara, role);
      await expect(listUsers(t.deps, caller, {})).rejects.toMatchObject({
        kind: 'forbidden',
        code: 'forbidden',
      });
    },
  );

  it("never lists another tenant's users", async () => {
    const other = await makeTenantWithoutSection(t.deps, {
      domain: `users-other-${randomUUID()}.sa`,
    });
    const otherGc = actorOf(other.tenantId, other.gc.id, 'gc');

    const listed = (await listUsers(t.deps, otherGc, {})).items.map((item) => item.id);

    expect(listed).toHaveLength(5);
    expect(listed).not.toContain(tenant.gc.id);
  });
});

describe('listUsers sectionId', () => {
  it('fills each member with their section in one page', async () => {
    const own = await makeTenantWithoutSection(t.deps, {
      domain: `users-sections-${randomUUID()}.sa`,
    });
    const sectionId = await seedSection(t.deps, own.tenantId, 'Commercial', {
      handlerIds: [own.handlerOne.id],
    });

    const page = await listUsers(t.deps, actorOf(own.tenantId, own.gc.id, 'gc'), {});
    const sectionOf = Object.fromEntries(page.items.map((item) => [item.id, item.sectionId]));

    expect(sectionOf[own.handlerOne.id]).toBe(sectionId);
    expect(sectionOf[own.gc.id]).toBeNull();
  });
});
