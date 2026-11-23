import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { makeTenant, testPasswordHashOf } from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import type { RequestChannel, ServiceType } from '../platform/db/schema.ts';
import { insertRequest } from './queries.ts';
import { visibleRequests } from './visibility.ts';

const t = useTestDeps();

/**
 * Every tenant gets the same four requests, so each case reads as "who sees which of R1 to R4":
 * - R1: Sara's, waiting for triage, no handler.
 * - R2: Sara's, assigned to Omar.
 * - R3: Khalid's investigation, assigned to Omar; it sits in every case, so FR-R11 is checked
 *   against every actor.
 * - R4: Khalid's, logged by Omar on a call, assigned to Lina; logging grants nothing (FR-R10).
 */
type Fixture = Awaited<ReturnType<typeof seed>>;
type Key = 'r1' | 'r2' | 'r3' | 'r4';

async function addRequester(tenantId: string, domain: string, name: string) {
  return t.deps.db
    .insertInto('users')
    .values({
      tenant_id: tenantId,
      email: `${name.toLowerCase()}@${domain}`,
      name,
      password_hash: await testPasswordHashOf(),
      status: 'active',
      created_at: DEMO_INSTANT,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
}

async function addRequest(
  tenantId: string,
  number: number,
  {
    requesterId,
    serviceType,
    handlerId,
    loggedBy = null,
    channel = null,
  }: {
    requesterId: string;
    serviceType: ServiceType;
    handlerId: string | null;
    loggedBy?: string | null;
    channel?: RequestChannel | null;
  },
) {
  const { id } = await insertRequest(t.deps.db, {
    tenantId,
    reference: { year: 2026, number },
    requesterId,
    loggedBy,
    channel,
    state: 'waiting_triage',
    serviceType,
    definitionVersion: 1,
    stageKey: 'new',
    noticeMinutes: 240,
    priority: 'normal',
    urgentReason: null,
    subject: `Request ${number}`,
    description: 'Description',
    submittedAt: DEMO_INSTANT,
  });
  // Accepting a request is phase 2, so the assignment is set here directly.
  if (handlerId) {
    await t.deps.db
      .updateTable('requests')
      .set({ handler_id: handlerId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
  }
  return id;
}

async function seed() {
  const tenant = await makeTenant(t.deps);
  const sara = await addRequester(tenant.tenantId, tenant.domain, 'Sara');
  const khalid = await addRequester(tenant.tenantId, tenant.domain, 'Khalid');
  const omar = tenant.handlerOne.id;
  const lina = tenant.handlerTwo.id;

  const requests: Record<Key, string> = {
    r1: await addRequest(tenant.tenantId, 1, {
      requesterId: sara.id,
      serviceType: 'legal_opinion',
      handlerId: null,
    }),
    r2: await addRequest(tenant.tenantId, 2, {
      requesterId: sara.id,
      serviceType: 'contract_review',
      handlerId: omar,
    }),
    r3: await addRequest(tenant.tenantId, 3, {
      requesterId: khalid.id,
      serviceType: 'investigation',
      handlerId: omar,
    }),
    r4: await addRequest(tenant.tenantId, 4, {
      requesterId: khalid.id,
      serviceType: 'contract_review',
      handlerId: lina,
      loggedBy: omar,
      channel: 'call',
    }),
  };

  return {
    tenantId: tenant.tenantId,
    users: {
      sara: sara.id,
      khalid: khalid.id,
      omar,
      lina,
      gc: tenant.gc.id,
      tenantAdmin: tenant.tenantAdmin.id,
    },
    requests,
  };
}

let a: Fixture;
let b: Fixture;

beforeAll(async () => {
  a = await seed();
  b = await seed();
});

function actor(tenantId: string, userId: string, roles: Role[]): Actor {
  return { tenantId, userId, roles, permissions: permissionsOf(roles) };
}

async function visibleIds(who: Actor) {
  const rows = await visibleRequests(t.deps.db, who).select('id').execute();
  return rows.map((row) => row.id).sort();
}

function idsOf(fixture: Fixture, keys: Key[]) {
  return keys.map((key) => fixture.requests[key]).sort();
}

const ALL: Key[] = ['r1', 'r2', 'r3', 'r4'];

describe('visibleRequests', () => {
  // Every case asserts the exact set: the bug to catch is seeing too much, which a
  // "contains" check would let through.
  it.each([
    {
      name: 'Sara, a requester, sees her own',
      user: 'sara',
      roles: ['requester'],
      sees: ['r1', 'r2'],
    },
    {
      name: 'Khalid, a requester, sees his own, investigation included',
      user: 'khalid',
      roles: ['requester'],
      sees: ['r3', 'r4'],
    },
    {
      name: 'Omar, a handler, sees his assigned ones, not the one he only logged',
      user: 'omar',
      roles: ['handler'],
      sees: ['r2', 'r3'],
    },
    {
      name: 'Lina, a handler, sees her assigned one',
      user: 'lina',
      roles: ['handler'],
      sees: ['r4'],
    },
    {
      name: 'Omar after losing the handler role sees nothing still assigned to him',
      user: 'omar',
      roles: ['requester'],
      sees: [],
    },
    { name: 'the GC sees the whole tenant', user: 'gc', roles: ['gc'], sees: ALL },
    {
      name: 'the outgoing GC sees the whole tenant',
      user: 'gc',
      roles: ['outgoing_gc'],
      sees: ALL,
    },
    { name: 'an IT-Admin sees nothing', user: 'tenantAdmin', roles: ['it_admin'], sees: [] },
    { name: 'a Tenant-Admin sees nothing', user: 'tenantAdmin', roles: ['tenant_admin'], sees: [] },
  ] satisfies {
    name: string;
    user: keyof Fixture['users'];
    roles: Role[];
    sees: Key[];
  }[])('$name', async ({ user, roles, sees }) => {
    expect(await visibleIds(actor(a.tenantId, a.users[user], roles))).toEqual(idsOf(a, sees));
  });

  it("stops the GC's read_all at the tenant boundary", async () => {
    expect(await visibleIds(actor(b.tenantId, b.users.gc, ['gc']))).toEqual(idsOf(b, ALL));
  });

  // A real tenant B user never matches tenant A's handler_id, so only this case tells
  // `tenant AND (requester OR handler)` apart from `tenant AND requester OR handler`: the
  // handler grant matches R2 and R3 in tenant A, and only the fence around it hides them.
  it("finds nothing for Omar's ID under another tenant's ID", async () => {
    expect(await visibleIds(actor(b.tenantId, a.users.omar, ['handler']))).toEqual([]);
  });
});
