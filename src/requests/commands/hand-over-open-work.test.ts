import { describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { heldOpen, waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import { seedSection } from '../../../test/support/sections.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { dueEscalations } from '../core/escalation-rule.ts';
import { getRequestDetail } from '../request-detail.ts';
import { acceptRequest } from './accept-request.ts';
import { closeRequest } from './close-request.ts';
import { createRequest } from './create-request.ts';
import { fireEscalations, listEscalationCandidates } from './fire-escalations.ts';
import { handOverOpenWork } from './hand-over-open-work.ts';

const t = useTestDeps();

const MINUTE = 60_000;
const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});
const depsAt = (at: Date) => ({ ...t.deps, now: fixedNow(at) });

/** A new tenant per test, so counts of alerts and emails are this test's own. */
async function fresh() {
  const tenant = await makeTenant(t.deps);
  return { tenant, gc: actorOf(tenant.tenantId, tenant.gc.id, ['gc']) };
}
type Fresh = Awaited<ReturnType<typeof fresh>>;

let names = 0;
/** An open request handled by handlerOne, filed by a new requester. */
async function openFor(f: Fresh, handlerId = f.tenant.handlerOne.id) {
  const { id } = await submitRequest(t.deps, f.tenant, `Requester${++names}`);
  await acceptRequest(t.deps, f.gc, id, { handlerId });
  return id;
}

/** The handover as the role removal will call it: in a transaction, by the Tenant-Admin. */
function handOver(f: Fresh, at: Date = DEMO_INSTANT) {
  return t.deps.db.transaction().execute((tx) =>
    handOverOpenWork(
      { db: tx, now: fixedNow(at) },
      {
        tenantId: f.tenant.tenantId,
        actorId: f.tenant.tenantAdmin.id,
        userId: f.tenant.handlerOne.id,
      },
    ),
  );
}

const requestRow = (f: Fresh, id: string) =>
  t.deps.db
    .selectFrom('requests')
    .selectAll()
    .where('tenant_id', '=', f.tenant.tenantId)
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const gcAlerts = (f: Fresh) =>
  t.deps.db
    .selectFrom('notifications')
    .select(['kind', 'request_id'])
    .where('tenant_id', '=', f.tenant.tenantId)
    .where('user_id', '=', f.tenant.gc.id)
    .where('kind', '=', 'work_reassigned_to_gc')
    .execute();

const gcEmails = (f: Fresh) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['template', 'link_path', 'request_id'])
    .where('tenant_id', '=', f.tenant.tenantId)
    .where('user_id', '=', f.tenant.gc.id)
    .where('template', '=', 'work_reassigned_to_gc')
    .execute();

const atRiskAlerts = (f: Fresh, id: string) =>
  t.deps.db
    .selectFrom('notifications')
    .select('user_id')
    .where('tenant_id', '=', f.tenant.tenantId)
    .where('request_id', '=', id)
    .where('kind', '=', 'sla_at_risk')
    .execute();

describe('handOverOpenWork', () => {
  it('moves three open requests to the GC and keeps every deadline', async () => {
    const f = await fresh();
    const ids = [await openFor(f), await openFor(f), await openFor(f)];
    const clocks = async (deps: typeof t.deps) =>
      Promise.all(ids.map(async (id) => (await getRequestDetail(deps, f.gc, id)).clock));
    const before = await clocks(t.deps);
    expect(before[0]).toMatchObject({ kind: 'sla', pause: null });

    const moved = await handOver(f);

    expect(moved).toBe(3);
    for (const id of ids) expect((await requestRow(f, id)).handler_id).toBe(f.tenant.gc.id);
    expect(await clocks(t.deps)).toEqual(before);
    const rows = await Promise.all(ids.map((id) => requestRow(f, id)));
    expect(rows.map((r) => r.state)).toEqual(['open', 'open', 'open']);
  });

  it('writes request.reassigned per request, by the removing admin, from the user to the GC', async () => {
    const f = await fresh();
    const id = await openFor(f);

    await handOver(f);

    const events = await t.deps.db
      .selectFrom('audit_events')
      .select(['actor_id', 'data'])
      .where('tenant_id', '=', f.tenant.tenantId)
      .where('target_id', '=', id)
      .where('action', '=', 'request.reassigned')
      .execute();
    expect(events).toEqual([
      {
        actor_id: f.tenant.tenantAdmin.id,
        data: { fromHandlerId: f.tenant.handlerOne.id, toHandlerId: f.tenant.gc.id },
      },
    ]);
  });

  it('alerts the GC once in-app and once by email, whatever the count', async () => {
    const f = await fresh();
    await openFor(f);
    await openFor(f);
    await openFor(f);

    await handOver(f);

    expect(await gcAlerts(f)).toEqual([{ kind: 'work_reassigned_to_gc', request_id: null }]);
    expect(await gcEmails(f)).toEqual([
      { template: 'work_reassigned_to_gc', link_path: '/requests', request_id: null },
    ]);
  });

  it('alerts nobody and moves nothing when the user holds no open request', async () => {
    const f = await fresh();
    const other = await openFor(f, f.tenant.handlerTwo.id);

    expect(await handOver(f)).toBe(0);

    expect(await gcAlerts(f)).toEqual([]);
    expect(await gcEmails(f)).toEqual([]);
    expect((await requestRow(f, other)).handler_id).toBe(f.tenant.handlerTwo.id);
  });

  it('moves nothing and finds no GC to complain about when the user holds no work (no-GC tenant)', async () => {
    const f = await fresh();
    await t.deps.db
      .deleteFrom('role_grants')
      .where('tenant_id', '=', f.tenant.tenantId)
      .where('role', '=', 'gc')
      .execute();

    expect(await handOver(f)).toBe(0);
  });

  it('moves a request the GC filed to the GC (Q8)', async () => {
    const f = await fresh();
    const { id } = await createRequest(t.deps, f.gc, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    await acceptRequest(t.deps, f.gc, id, { handlerId: f.tenant.handlerOne.id });

    expect(await handOver(f)).toBe(1);

    expect(await requestRow(f, id)).toMatchObject({
      requester_id: f.tenant.gc.id,
      handler_id: f.tenant.gc.id,
      state: 'open',
    });
  });

  describe('past 70% (the sla_at_risk level, fire-once insert in the escalations table)', () => {
    /** The instant the request's 70% level is due, as the rule computes it. */
    async function atRiskInstant(id: string) {
      const candidates = await listEscalationCandidates(depsAt(DEMO_INSTANT), { error: () => {} });
      const candidate = candidates.find((c) => c.id === id);
      if (!candidate) throw new Error(`Request ${id} is not listed`);
      const { nextDueAt } = dueEscalations({
        ...candidate,
        sectionManagerId: null,
        now: DEMO_INSTANT,
      });
      if (!nextDueAt) throw new Error('no next level');
      return nextDueAt;
    }

    it('gives the GC one sla_at_risk and the next sweep pass does not refire it', async () => {
      const f = await fresh();
      const id = await openFor(f);
      const at = new Date((await atRiskInstant(id)).getTime() + MINUTE);

      await handOver(f, at);

      expect(await atRiskAlerts(f, id)).toEqual([{ user_id: f.tenant.gc.id }]);
      const next = new Date(at.getTime() + MINUTE);
      const candidates = await listEscalationCandidates(depsAt(next), { error: () => {} });
      const candidate = candidates.find((c) => c.id === id);
      if (!candidate) throw new Error('not listed');
      expect(await fireEscalations(depsAt(next), candidate)).toEqual([]);
      expect(await atRiskAlerts(f, id)).toHaveLength(1);
    });

    it('gives no sla_at_risk one minute before 70%', async () => {
      const f = await fresh();
      const id = await openFor(f);
      const at = new Date((await atRiskInstant(id)).getTime() - MINUTE);

      await handOver(f, at);

      expect(await atRiskAlerts(f, id)).toEqual([]);
    });
  });

  it('locks each request FOR UPDATE (lockOpenRequestsOfHandler): a close queued before it is not undone', async () => {
    const f = await fresh();
    const id = await openFor(f);
    const handlerOne = actorOf(f.tenant.tenantId, f.tenant.handlerOne.id, ['handler']);

    const gate = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('requests')
        .select('id')
        .where('tenant_id', '=', f.tenant.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .execute(),
    );
    const closing = closeRequest(t.deps, handlerOne, id, { outcome: 'withdrawn' });
    await waitForLockWaiters(t.deps.db, 1);
    // Without the handover's own lock it lists the request while it is still open, and then
    // writes the GC onto a closed request once the close commits.
    const handing = handOver(f);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    await closing;
    const moved = await handing;

    expect(moved).toBe(0);
    expect(await requestRow(f, id)).toMatchObject({
      state: 'closed',
      handler_id: f.tenant.handlerOne.id,
    });
    expect(await gcAlerts(f)).toEqual([]);
  });
});

describe('handOverOpenWork, the section stamp (Q3)', () => {
  it('clears the stamp of the requests it moves to the GC', async () => {
    const f = await fresh();
    await seedSection(t.deps, f.tenant.tenantId, 'Handover commercial', {
      handlerIds: [f.tenant.handlerOne.id],
    });
    const id = await openFor(f);
    expect((await requestRow(f, id)).section_id).not.toBeNull();

    await handOver(f);

    expect(await requestRow(f, id)).toMatchObject({
      handler_id: f.tenant.gc.id,
      section_id: null,
    });
  });
});
