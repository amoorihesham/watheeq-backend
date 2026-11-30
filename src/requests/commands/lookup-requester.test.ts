import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { addRequester, addUser, makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { insertLookup } from '../queries.ts';
import { lookupRequester } from './lookup-requester.ts';
import { LOOKUP_LIMIT } from './take-lookup-slot.ts';

const t = useTestDeps();
const minute = 60 * 1000;
/** The deps with the clock moved `ms` past the pinned instant. */
const at = (ms: number) => ({ ...t.deps, now: fixedNow(new Date(t.deps.now().getTime() + ms)) });

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let globex: Tenant;
let handler: Actor;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

/** A handler of Acme with no lookups counted yet, so a test owns its whole hourly count. */
async function freshHandler(): Promise<Actor> {
  const row = await addUser(t.deps, acme, `Handler${randomUUID().slice(0, 8)}`, 'handler');
  return actorOf(acme.tenantId, row.id, ['handler']);
}

const lookupCount = async (userId: string) =>
  (
    await t.deps.db
      .selectFrom('requester_lookups')
      .select('id')
      .where('user_id', '=', userId)
      .execute()
  ).length;

beforeAll(async () => {
  acme = await makeTenant(t.deps, { domain: `lookup-acme-${randomUUID()}.sa` });
  globex = await makeTenant(t.deps, { domain: `lookup-globex-${randomUUID()}.sa` });
  handler = actorOf(acme.tenantId, acme.handlerOne.id, ['handler']);
});

describe('lookupRequester answers', () => {
  it('names an active requester of the tenant, matching the whole address in any case', async () => {
    const khalid = await addRequester(t.deps, acme, 'Khalid');

    const answer = await lookupRequester(t.deps, handler, { email: khalid.email.toUpperCase() });

    expect(answer).toEqual({
      account: { person: { id: khalid.id, name: 'Khalid', erased: false }, status: 'active' },
      canBeLogged: true,
    });
  });

  it('answers a typo on the registered domain as a new address that can be logged', async () => {
    const khalid = await addRequester(t.deps, acme, 'Khalid2');
    const typo = khalid.email.replace('khalid2', 'khaild2');

    expect(await lookupRequester(t.deps, handler, { email: typo })).toEqual({
      account: null,
      canBeLogged: true,
    });
  });

  it('never matches part of an address', async () => {
    await addRequester(t.deps, acme, 'Saraanne');

    const prefix = await lookupRequester(t.deps, handler, { email: `sara@${acme.domain}` });
    const domainOnly = await lookupRequester(t.deps, handler, {
      email: `saraanne@${acme.domain}.x`,
    });

    expect(prefix.account).toBeNull();
    expect(domainOnly).toEqual({ account: null, canBeLogged: false });
  });

  it('names a deactivated user, who cannot be logged for', async () => {
    const gone = await addRequester(t.deps, acme, 'Gone');
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: t.deps.now() })
      .where('id', '=', gone.id)
      .execute();

    expect(await lookupRequester(t.deps, handler, { email: gone.email })).toEqual({
      account: { person: { id: gone.id, name: 'Gone', erased: false }, status: 'deactivated' },
      canBeLogged: false,
    });
  });

  it('names a user who cannot submit requests (an IT-Admin only), who cannot be logged for', async () => {
    const admin = await addUser(t.deps, acme, 'Itadmin', 'it_admin');

    const answer = await lookupRequester(t.deps, handler, { email: admin.email });

    expect(answer).toEqual({
      account: { person: { id: admin.id, name: 'Itadmin', erased: false }, status: 'active' },
      canBeLogged: false,
    });
  });

  it('accepts an account still waiting for verification, which is already a requester', async () => {
    const email = `waiting-${randomUUID()}@${acme.domain}`;
    const { id } = await t.deps.db
      .insertInto('users')
      .values({
        tenant_id: acme.tenantId,
        email,
        name: 'Waiting',
        status: 'pending_verification',
        created_at: t.deps.now(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: acme.tenantId,
        user_id: id,
        role: 'requester',
        granted_at: t.deps.now(),
      })
      .execute();

    expect(await lookupRequester(t.deps, handler, { email })).toEqual({
      account: { person: { id, name: 'Waiting', erased: false }, status: 'pending_verification' },
      canBeLogged: true,
    });
  });

  it('refuses a new address on a domain the tenant has not registered', async () => {
    const answer = await lookupRequester(t.deps, handler, {
      email: `someone@unregistered-${randomUUID()}.sa`,
    });

    expect(answer).toEqual({ account: null, canBeLogged: false });
  });

  it("answers another tenant's user exactly like an unknown address on an unregistered domain (NFR-3)", async () => {
    const theirs = await addRequester(t.deps, globex, 'Theirs');

    const answer = await lookupRequester(t.deps, handler, { email: theirs.email });
    const unknown = await lookupRequester(t.deps, handler, {
      email: `theirs@unregistered-${randomUUID()}.sa`,
    });

    expect(answer).toEqual({ account: null, canBeLogged: false });
    expect(answer).toEqual(unknown);
  });

  it("refuses a new address on another tenant's domain", async () => {
    const answer = await lookupRequester(t.deps, handler, {
      email: `nobody-${randomUUID()}@${globex.domain}`,
    });

    expect(answer).toEqual({ account: null, canBeLogged: false });
  });

  it('refuses a caller without request.log_on_behalf with 403, and counts nothing', async () => {
    const sara = await addRequester(t.deps, acme, 'Requesting');
    const requester = actorOf(acme.tenantId, sara.id, ['requester']);

    await expect(
      lookupRequester(t.deps, requester, { email: acme.gc.email }),
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(await lookupCount(sara.id)).toBe(0);
  });

  it('lets the GC look up', async () => {
    const gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);

    const answer = await lookupRequester(t.deps, gc, { email: acme.handlerTwo.email });

    expect(answer.canBeLogged).toBe(true);
  });

  it('lets a section manager look up', async () => {
    const row = await addUser(
      t.deps,
      acme,
      `Manager${randomUUID().slice(0, 8)}`,
      'section_manager',
    );
    const manager = actorOf(acme.tenantId, row.id, ['section_manager']);

    const answer = await lookupRequester(t.deps, manager, { email: acme.handlerTwo.email });

    expect(answer.canBeLogged).toBe(true);
  });
});

describe('the hourly limit of 60 lookups per user', () => {
  it('refuses the 61st lookup within an hour with the wait until the first leaves the window', async () => {
    const caller = await freshHandler();
    const email = `limit-${randomUUID()}@${acme.domain}`;
    await lookupRequester(t.deps, caller, { email });
    for (let call = 1; call < LOOKUP_LIMIT; call++) {
      await lookupRequester(at(10 * minute), caller, { email });
    }

    await expect(lookupRequester(at(20 * minute), caller, { email })).rejects.toMatchObject({
      kind: 'rate_limited',
      code: 'too_many_attempts',
      retryAfterSeconds: 40 * 60,
    });
    expect(await lookupCount(caller.userId)).toBe(LOOKUP_LIMIT);
  });

  it('lets a lookup through again once the oldest leaves the hour', async () => {
    const caller = await freshHandler();
    await insertLookup(t.deps.db, acme.tenantId, caller.userId, t.deps.now());
    for (let call = 1; call < LOOKUP_LIMIT; call++) {
      await insertLookup(t.deps.db, acme.tenantId, caller.userId, at(30 * minute).now());
    }
    const email = `again-${randomUUID()}@${acme.domain}`;
    await expect(lookupRequester(at(59 * minute), caller, { email })).rejects.toMatchObject({
      retryAfterSeconds: 60,
    });

    const answer = await lookupRequester(at(60 * minute), caller, { email });

    expect(answer).toEqual({ account: null, canBeLogged: true });
  });

  it("counts per user: one handler's spent hour leaves another's untouched", async () => {
    const spent = await freshHandler();
    const other = await freshHandler();
    for (let call = 0; call < LOOKUP_LIMIT; call++) {
      await insertLookup(t.deps.db, acme.tenantId, spent.userId, t.deps.now());
    }
    const email = `per-user-${randomUUID()}@${acme.domain}`;

    await expect(lookupRequester(t.deps, spent, { email })).rejects.toMatchObject({
      kind: 'rate_limited',
    });
    expect(await lookupRequester(t.deps, other, { email })).toEqual({
      account: null,
      canBeLogged: true,
    });
  });

  it('lets only one of three lookups at the same instant take the last free slot', async () => {
    const caller = await freshHandler();
    for (let call = 1; call < LOOKUP_LIMIT; call++) {
      await insertLookup(t.deps.db, acme.tenantId, caller.userId, t.deps.now());
    }
    const email = `race-${randomUUID()}@${acme.domain}`;

    const results = await Promise.allSettled(
      Array.from({ length: 3 }, () => lookupRequester(t.deps, caller, { email })),
    );

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await lookupCount(caller.userId)).toBe(LOOKUP_LIMIT);
  });
});
