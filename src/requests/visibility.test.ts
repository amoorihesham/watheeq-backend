import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { seedSection } from '../../test/support/sections.ts';
import {
  addUser,
  makeTenantWithoutSection,
  testPasswordHashOf,
} from '../../test/support/tenant.ts';
import type { Actor } from '../core/actor.ts';
import { permissionsOf, type Role } from '../core/permissions.ts';
import type { RequestChannel, ServiceType } from '../platform/db/schema.ts';
import { insertRequest } from './queries.ts';
import { findVisibleRequestForUpdate, visibleRequests } from './visibility.ts';

const t = useTestDeps();

/**
 * Every tenant gets the same four requests, so each case reads as "who sees which of R1 to R4":
 * - R1: Sara's, waiting for triage, no handler.
 * - R2: Sara's, assigned to Omar.
 * - R3: Khalid's investigation, assigned to Omar; it sits in every case, so FR-R11 is checked
 *   against every actor.
 * - R4: Khalid's, logged by Omar on a call, assigned to Lina; logging grants nothing (FR-R10).
 * - R5: Khalid's investigation, logged by the GC on a call, assigned to Omar; it is the case
 *   where only the requester, Omar, and the GC may see it (FR-R11), so Lina, a handler it is not
 *   assigned to, and a section manager must not.
 */
type Fixture = Awaited<ReturnType<typeof seed>>;
type Key = 'r1' | 'r2' | 'r3' | 'r4' | 'r5';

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
    channel,
    ...(loggedBy === null
      ? { loggedBy: null, requesterWasActive: null }
      : { loggedBy, requesterWasActive: true }),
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
  // Visibility is the subject here, not accepting, so the request is opened directly, with
  // the three columns the database requires of an open request.
  if (handlerId) {
    await t.deps.db
      .updateTable('requests')
      .set({ state: 'open', handler_id: handlerId, accepted_at: DEMO_INSTANT, sla_minutes: 2700 })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
  }
  return id;
}

async function seed() {
  const tenant = await makeTenantWithoutSection(t.deps);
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
    r5: await addRequest(tenant.tenantId, 5, {
      requesterId: khalid.id,
      serviceType: 'investigation',
      handlerId: omar,
      loggedBy: tenant.gc.id,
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

const ALL: Key[] = ['r1', 'r2', 'r3', 'r4', 'r5'];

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
      sees: ['r3', 'r4', 'r5'],
    },
    {
      name: 'Omar, a handler, sees his assigned ones, not the one he only logged',
      user: 'omar',
      roles: ['handler'],
      sees: ['r2', 'r3', 'r5'],
    },
    {
      name: 'Lina, a handler, sees her assigned one',
      user: 'lina',
      roles: ['handler'],
      sees: ['r4'],
    },
    {
      name: 'Lina as a section manager sees only what is assigned to her, no investigation',
      user: 'lina',
      roles: ['section_manager'],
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

describe('visibleRequests, the section manager grant (FR-R10a, Q3)', () => {
  /**
   * Mona manages "Commercial" (Omar a member); "Disputes" has Lina. Each request is stamped by
   * hand, as accept would, so the grant is judged by the stamp alone:
   * - c1: contract_review, Omar's, stamped Commercial.
   * - c2: contract_review, Lina's, stamped Disputes.
   * - c3: investigation, Omar's (never stamped).
   * - c4: contract_review, Lina's, stamped Commercial: Lina has since moved to Disputes.
   * - c5: contract_review, Omar's, stamped nothing: Omar joined Commercial after it was accepted.
   */
  async function seedSections() {
    const tenant = await makeTenantWithoutSection(t.deps);
    const sara = await addRequester(tenant.tenantId, tenant.domain, 'Sara');
    const mona = await addUser(t.deps, tenant, 'Mona', 'section_manager');
    const omar = tenant.handlerOne.id;
    const lina = tenant.handlerTwo.id;
    const commercial = await seedSection(t.deps, tenant.tenantId, 'Commercial', {
      managerId: mona.id,
      handlerIds: [omar],
    });
    const disputes = await seedSection(t.deps, tenant.tenantId, 'Disputes', { handlerIds: [lina] });
    const make = async (
      number: number,
      serviceType: ServiceType,
      handlerId: string,
      stamp: string | null,
    ) => {
      const id = await addRequest(tenant.tenantId, number, {
        requesterId: sara.id,
        serviceType,
        handlerId,
      });
      await t.deps.db
        .updateTable('requests')
        .set({ section_id: stamp })
        .where('tenant_id', '=', tenant.tenantId)
        .where('id', '=', id)
        .execute();
      return id;
    };
    const c1 = await make(1, 'contract_review', omar, commercial);
    const c2 = await make(2, 'contract_review', lina, disputes);
    const c3 = await make(3, 'investigation', omar, null);
    const c4 = await make(4, 'contract_review', lina, commercial);
    const c5 = await make(5, 'contract_review', omar, null);
    return { tenant, mona: mona.id, omar, lina, commercial, disputes, c1, c2, c3, c4, c5 };
  }

  const asManager = (
    f: Awaited<ReturnType<typeof seedSections>>,
    roles: Role[] = ['section_manager'],
  ) => actor(f.tenant.tenantId, f.mona, roles);

  it('shows the manager what is stamped with their section, whoever handles it, and nothing else', async () => {
    const f = await seedSections();
    // c1 (stamped), c4 (handler moved away, stamp stays). Not c2 (other section), c3 (the
    // investigation of their own handler), c5 (a handler who joined after it was accepted).
    expect(await visibleIds(asManager(f))).toEqual([f.c1, f.c4].sort());
  });

  it('follows the stamp when a handler moves: the old manager keeps the request, the new one does not get it', async () => {
    const f = await seedSections();
    await t.deps.db
      .updateTable('section_members')
      .set({ section_id: f.disputes })
      .where('tenant_id', '=', f.tenant.tenantId)
      .where('user_id', '=', f.omar)
      .execute();
    expect(await visibleIds(asManager(f))).toEqual([f.c1, f.c4].sort());
  });

  it('shows a new manager the whole history of the section, and the old one nothing', async () => {
    const f = await seedSections();
    const ali = await addUser(t.deps, f.tenant, 'Ali', 'section_manager');
    await t.deps.db
      .updateTable('section_members')
      .set({ is_manager: false })
      .where('tenant_id', '=', f.tenant.tenantId)
      .where('user_id', '=', f.mona)
      .execute();
    await t.deps.db
      .insertInto('section_members')
      .values({
        tenant_id: f.tenant.tenantId,
        section_id: f.commercial,
        user_id: ali.id,
        is_manager: true,
      })
      .execute();
    expect(await visibleIds(asManager(f))).toEqual([]);
    expect(await visibleIds(actor(f.tenant.tenantId, ali.id, ['section_manager']))).toEqual(
      [f.c1, f.c4].sort(),
    );
  });

  it('shows nothing once the actor no longer holds oversight.section', async () => {
    const f = await seedSections();
    expect(await visibleIds(asManager(f, ['handler']))).toEqual([]);
  });

  // Guard: the tenant filter inside `managedSectionIds` (legal-team/section-membership.ts). The
  // key is (tenant_id, id), so tenant B holds a section with the same ID as Commercial; an actor
  // carrying B's manager ID under tenant A's ID must not match A's stamped requests through it.
  it("does not let another tenant's manager row of a section with the same ID match", async () => {
    const f = await seedSections();
    const other = await makeTenantWithoutSection(t.deps);
    const stranger = await addUser(t.deps, other, 'Stranger', 'section_manager');
    await t.deps.db
      .insertInto('sections')
      .values({
        tenant_id: other.tenantId,
        id: f.commercial,
        name: 'Commercial',
        created_at: DEMO_INSTANT,
      })
      .execute();
    await t.deps.db
      .insertInto('section_members')
      .values({
        tenant_id: other.tenantId,
        section_id: f.commercial,
        user_id: stranger.id,
        is_manager: true,
      })
      .execute();
    expect(await visibleIds(actor(f.tenant.tenantId, stranger.id, ['section_manager']))).toEqual(
      [],
    );
  });

  it("stops at the tenant boundary: another tenant's section ID grants nothing", async () => {
    const f = await seedSections();
    const other = await seedSections();
    expect(await visibleIds(actor(other.tenant.tenantId, f.mona, ['section_manager']))).toEqual([]);
  });
});

describe('findVisibleRequestForUpdate', () => {
  const gcOf = (fixture: Fixture) => actor(fixture.tenantId, fixture.users.gc, ['gc']);

  /** A request of its own, so changing it cannot disturb the visibility cases above. */
  async function freshRequest(number: number) {
    return addRequest(a.tenantId, number, {
      requesterId: a.users.sara,
      serviceType: 'legal_opinion',
      handlerId: null,
    });
  }

  /** Has this backend been waiting on a lock (a row lock shows as `Lock`)? */
  async function waitsOnLock(pid: number) {
    const { rows } = await sql<{ wait_event_type: string | null }>`
      SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${pid}
    `.execute(t.deps.db);
    return rows[0]?.wait_event_type === 'Lock';
  }

  it('makes a second transaction wait for the first, then read what the first committed', async () => {
    const requestId = await freshRequest(6);
    const gc = gcOf(a);
    let firstHoldsLock!: () => void;
    let firstMayCommit!: () => void;
    const lockTaken = new Promise<void>((resolve) => (firstHoldsLock = resolve));
    const commitAllowed = new Promise<void>((resolve) => (firstMayCommit = resolve));

    const first = t.deps.db.transaction().execute(async (tx) => {
      await findVisibleRequestForUpdate(tx, gc, requestId);
      await tx
        .updateTable('requests')
        .set({ confirmed_subject: 'Changed by the first' })
        .where('tenant_id', '=', a.tenantId)
        .where('id', '=', requestId)
        .execute();
      firstHoldsLock();
      await commitAllowed;
    });
    await lockTaken;

    let secondPid!: number;
    let secondFinished = false;
    const second = t.deps.db.transaction().execute(async (tx) => {
      const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx);
      secondPid = rows[0]?.pid ?? Number.NaN;
      const row = await findVisibleRequestForUpdate(tx, gc, requestId);
      secondFinished = true;
      return row;
    });

    try {
      // No sleep: Postgres itself reports the second backend blocked on the first one's lock.
      await expect.poll(() => secondPid !== undefined && waitsOnLock(secondPid)).toBe(true);
      expect(secondFinished).toBe(false);
    } finally {
      // Commit even when the check fails, so a broken lock never leaves a transaction open.
      firstMayCommit();
    }
    await first;
    const seen = await second;

    // The second read the row as committed, not a copy from before the first changed it.
    expect(seen?.confirmed_subject).toBe('Changed by the first');
  });

  it("finds nothing under another tenant's ID, even for that tenant's GC", async () => {
    const found = await t.deps.db
      .transaction()
      .execute((tx) => findVisibleRequestForUpdate(tx, gcOf(b), a.requests.r1));

    expect(found).toBeUndefined();
  });

  it('finds nothing the actor may not see', async () => {
    const omar = actor(a.tenantId, a.users.omar, ['handler']);
    const found = await t.deps.db
      .transaction()
      .execute((tx) => findVisibleRequestForUpdate(tx, omar, a.requests.r1));

    expect(found).toBeUndefined();
  });

  it('finds a visible request with every column a command needs', async () => {
    const found = await t.deps.db
      .transaction()
      .execute((tx) => findVisibleRequestForUpdate(tx, gcOf(a), a.requests.r1));

    expect(found).toMatchObject({
      id: a.requests.r1,
      tenant_id: a.tenantId,
      requester_id: a.users.sara,
      state: 'waiting_triage',
      stage_key: 'new',
    });
  });

  it('refuses to run outside a transaction, where the lock would protect nothing', () => {
    expect(() => findVisibleRequestForUpdate(t.deps.db, gcOf(a), a.requests.r1)).toThrow(
      'needs a transaction',
    );
  });
});
