import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import { addUser, makeTenantWithoutSection, TEST_PASSWORD } from '../../../test/support/tenant.ts';
import { buildApp } from '../../app.ts';
import { listAuditEvents } from '../../audit/list-audit-events.ts';
import { Refusal } from '../../core/refusal.ts';
import { appointGc } from './appoint-gc.ts';
import { endOutgoingGc } from './end-outgoing-gc.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
beforeAll(() => {
  app = buildApp(t.deps);
});
afterAll(() => app.close());

type Tenant = Awaited<ReturnType<typeof makeTenantWithoutSection>>;

const refusalOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
};

/** Huda (the seed's GC, also Tenant-Admin) replaced by Khalid: she is the outgoing GC. */
async function handedOver() {
  const tn = await makeTenantWithoutSection(t.deps);
  const huda = tn.gc;
  await t.deps.db
    .insertInto('role_grants')
    .values({
      tenant_id: tn.tenantId,
      user_id: huda.id,
      role: 'tenant_admin',
      granted_at: DEMO_INSTANT,
    })
    .onConflict((oc) => oc.doNothing())
    .execute();
  const khalid = await addUser(t.deps, tn, 'Khalid', 'requester');
  const adminActor = testActor(tn.tenantId, tn.tenantAdmin.id, ['tenant_admin']);
  await appointGc(t.deps, adminActor, khalid.id);
  const hudaActor = testActor(tn.tenantId, huda.id, ['outgoing_gc', 'tenant_admin']);
  return { tn, huda, khalid, adminActor, hudaActor };
}

const outgoingGrants = (tn: Tenant) =>
  t.deps.db
    .selectFrom('role_grants')
    .select('user_id')
    .where('tenant_id', '=', tn.tenantId)
    .where('role', '=', 'outgoing_gc')
    .execute();

const endedEvents = (tn: Tenant) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_type', 'target_id', 'data'])
    .where('tenant_id', '=', tn.tenantId)
    .where('action', '=', 'gc.outgoing_ended')
    .execute();

async function cookieFor(email: string) {
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: TEST_PASSWORD },
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
  return `${login.cookies[0]?.name}=${login.cookies[0]?.value}`;
}

describe('endOutgoingGc', () => {
  it("ends Huda's access at once: her next read is 404, and the event names her", async () => {
    const { tn, huda, adminActor } = await handedOver();
    const { id } = await submitRequest(t.deps, tn, 'Sami');
    const cookie = await cookieFor(huda.email);
    const read = () =>
      app.inject({
        method: 'GET',
        url: `/api/requests/${id}`,
        headers: { origin: t.deps.config.APP_BASE_URL, cookie },
      });
    expect((await read()).statusCode).toBe(200);

    await endOutgoingGc(t.deps, adminActor);

    expect((await read()).statusCode).toBe(404);
    expect(await outgoingGrants(tn)).toEqual([]);
    expect(await endedEvents(tn)).toEqual([
      {
        actor_id: tn.tenantAdmin.id,
        target_type: 'user',
        target_id: huda.id,
        data: { userId: huda.id },
      },
    ]);
    const listed = await listAuditEvents(t.deps, adminActor, { limit: 100 });
    expect(listed.items.find((e) => e.action === 'gc.outgoing_ended')?.data).toEqual({
      user: { id: huda.id, name: expect.any(String), erased: false },
    });
  });

  it('refuses 409 invalid_transition when the tenant has no outgoing GC, and writes nothing', async () => {
    const tn = await makeTenantWithoutSection(t.deps);

    const error = await refusalOf(
      endOutgoingGc(t.deps, testActor(tn.tenantId, tn.tenantAdmin.id, ['tenant_admin'])),
    );

    expect(error.kind).toBe('conflict');
    expect(error.code).toBe('invalid_transition');
    expect(await endedEvents(tn)).toEqual([]);
  });

  it('refuses 409 when her month already ran out, and leaves the expired grant', async () => {
    const { tn, huda, adminActor } = await handedOver();
    await t.deps.db
      .updateTable('role_grants')
      .set({ ends_at: new Date(DEMO_INSTANT.getTime() - 1000) })
      .where('user_id', '=', huda.id)
      .where('role', '=', 'outgoing_gc')
      .execute();

    expect((await refusalOf(endOutgoingGc(t.deps, adminActor))).code).toBe('invalid_transition');
    expect(await endedEvents(tn)).toEqual([]);
  });

  it('refuses 403 a GC, who lacks roles.manage_admin, and keeps the grant', async () => {
    const { tn, khalid } = await handedOver();

    const error = await refusalOf(endOutgoingGc(t.deps, testActor(tn.tenantId, khalid.id, ['gc'])));

    expect(error.kind).toBe('forbidden');
    expect((await outgoingGrants(tn)).length).toBe(1);
    expect(await endedEvents(tn)).toEqual([]);
  });

  // Guard: the outgoing-GC check in end-outgoing-gc.ts (Q11).
  it('refuses 403 Huda ending her own month, and writes nothing', async () => {
    const { tn, huda, hudaActor } = await handedOver();

    const error = await refusalOf(endOutgoingGc(t.deps, hudaActor));

    expect(error.kind).toBe('forbidden');
    expect((await outgoingGrants(tn)).map((g) => g.user_id)).toEqual([huda.id]);
    expect(await endedEvents(tn)).toEqual([]);
  });

  it('waits for a handover that holds the grant, then finds it gone: 409, no deadlock', async () => {
    const { tn, adminActor } = await handedOver();
    const handover = await heldOpen(t.deps.db, async (tx) => {
      await tx
        .deleteFrom('role_grants')
        .where('tenant_id', '=', tn.tenantId)
        .where('role', '=', 'outgoing_gc')
        .execute();
    });
    const ending = refusalOf(endOutgoingGc(t.deps, adminActor));
    expect(await blockedOrSettled(t.deps.db, 1, ending)).toBe('blocked');
    handover.release();
    await handover.done;

    expect((await ending).code).toBe('invalid_transition');
    expect(await endedEvents(tn)).toEqual([]);
  });
});
