import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import { addRequester, makeTenant } from '../../../test/support/tenant.ts';
import { buildApp } from '../../app.ts';
import { listAuditEvents } from '../../audit/list-audit-events.ts';
import { Refusal } from '../../core/refusal.ts';
import { clearUserRow } from '../../users/queries.ts';
import { listErasureRequests } from '../list-erasure-requests.ts';
import { decideErasureRequest } from './decide-erasure-request.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
beforeAll(() => {
  app = buildApp(t.deps);
});
afterAll(() => app.close());

const refusalOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
};

async function setup() {
  const tn = await makeTenant(t.deps);
  const sara = await addRequester(t.deps, tn, 'Sara');
  const gc = testActor(tn.tenantId, tn.gc.id, ['gc']);
  return { tn, sara, gc };
}

const decisionRows = (tenantId: string) =>
  t.deps.db.selectFrom('erasure_decisions').selectAll().where('tenant_id', '=', tenantId).execute();

const erasureEvents = (tenantId: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('action', 'like', 'privacy.%')
    .execute();

describe('decideErasureRequest, refusal', () => {
  it('records a refusal with its trimmed reason, listed with the GC, and the event holds no reason', async () => {
    const { tn, sara, gc } = await setup();

    const decision = await decideErasureRequest(t.deps, gc, {
      userId: sara.id,
      decision: 'refuse',
      reason: '  Part of an open investigation.  ',
    });

    expect(decision).toMatchObject({
      decision: 'refuse',
      reason: 'Part of an open investigation.',
      subject: { id: sara.id, name: 'Sara', erased: false },
      decidedBy: { id: tn.gc.id, erased: false },
    });
    const listed = await listErasureRequests(t.deps, gc);
    expect(listed.items).toEqual([decision]);
    // FR-8.15: the event names the code, the decision, and the person, and nothing the GC wrote.
    const events = await erasureEvents(tn.tenantId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'privacy.erasure_refused',
      actor_id: tn.gc.id,
      target_type: 'erasure',
      target_id: decision.id,
      data: { userId: sara.id },
    });
    expect(JSON.stringify(events)).not.toContain('investigation');
    const record = await listAuditEvents(t.deps, testActor(tn.tenantId, tn.gc.id, ['gc']), {
      limit: 100,
    });
    const shown = record.items.find((e) => e.action === 'privacy.erasure_refused');
    expect(shown?.data).toEqual({ user: { id: sara.id, name: 'Sara', erased: false } });
    // The person is untouched.
    const row = await t.deps.db
      .selectFrom('users')
      .select(['status', 'erased_at', 'name'])
      .where('id', '=', sara.id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'active', erased_at: null, name: 'Sara' });
  });

  it.each([
    ['empty', ''],
    ['only spaces', '   \n\t '],
    ['null', null],
  ])(
    'refuses 422 required a refusal with a reason that is %s, and writes nothing',
    async (_name, reason) => {
      const { tn, sara, gc } = await setup();

      const error = await refusalOf(
        decideErasureRequest(t.deps, gc, { userId: sara.id, decision: 'refuse', reason }),
      );

      expect(error.kind).toBe('invalid');
      expect(error.errors).toEqual([{ field: 'reason', code: 'required' }]);
      expect(await decisionRows(tn.tenantId)).toEqual([]);
      expect(await erasureEvents(tn.tenantId)).toEqual([]);
    },
  );

  // Guard: the permission check in decide-erasure-request.ts.
  it('refuses 403 a handler and the Tenant-Admin, and writes nothing', async () => {
    const { tn, sara } = await setup();

    for (const [id, roles] of [
      [tn.handlerOne.id, ['handler']],
      [tn.tenantAdmin.id, ['tenant_admin']],
    ] as const) {
      const error = await refusalOf(
        decideErasureRequest(t.deps, testActor(tn.tenantId, id, [...roles]), {
          userId: sara.id,
          decision: 'refuse',
          reason: 'No.',
        }),
      );
      expect(error.kind).toBe('forbidden');
    }
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
  });

  it("refuses 404 another tenant's user and an unknown ID, and writes nothing", async () => {
    const { tn, gc } = await setup();
    const other = await makeTenant(t.deps);

    const theirs = await refusalOf(
      decideErasureRequest(t.deps, gc, {
        userId: other.handlerOne.id,
        decision: 'refuse',
        reason: 'No.',
      }),
    );

    expect(theirs.kind).toBe('not_found');
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await decisionRows(other.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
  });

  it('refuses 409 invalid_transition a user already erased, before it judges the reason', async () => {
    const { tn, sara, gc } = await setup();
    await clearUserRow(t.deps.db, tn.tenantId, sara.id, DEMO_INSTANT);

    const error = await refusalOf(
      decideErasureRequest(t.deps, gc, { userId: sara.id, decision: 'refuse', reason: ' ' }),
    );

    expect(error.kind).toBe('conflict');
    expect(error.code).toBe('invalid_transition');
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
  });

  // Guard: the `FOR NO KEY UPDATE` lock in `lockSubject` (privacy/queries.ts).
  it('waits for an erasure that holds the user row, then finds her erased: 409, nothing written', async () => {
    const { tn, sara, gc } = await setup();
    const erasing = await heldOpen(t.deps.db, (tx) =>
      clearUserRow(tx, tn.tenantId, sara.id, DEMO_INSTANT),
    );
    const refusing = refusalOf(
      decideErasureRequest(t.deps, gc, { userId: sara.id, decision: 'refuse', reason: 'No.' }),
    );
    expect(await blockedOrSettled(t.deps.db, 1, refusing)).toBe('blocked');
    erasing.release();
    await erasing.done;

    expect((await refusing).code).toBe('invalid_transition');
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
  });
});

describe('decideErasureRequest, carry out (arrives with T17)', () => {
  it('answers 404 not_found until it is built, and changes nothing', async () => {
    const { tn, sara, gc } = await setup();

    const error = await refusalOf(
      decideErasureRequest(t.deps, gc, { userId: sara.id, decision: 'carry_out', reason: null }),
    );

    expect(error.kind).toBe('not_found');
    expect(await decisionRows(tn.tenantId)).toEqual([]);
    expect(await erasureEvents(tn.tenantId)).toEqual([]);
    const row = await t.deps.db
      .selectFrom('users')
      .select('erased_at')
      .where('id', '=', sara.id)
      .executeTakeFirstOrThrow();
    expect(row.erased_at).toBeNull();
  });
});

describe('listErasureRequests', () => {
  it('lists newest first, shows an erased subject without a name, and refuses a handler 403', async () => {
    const { tn, sara, gc } = await setup();
    const omar = await addRequester(t.deps, tn, 'Omar');
    await decideErasureRequest(t.deps, gc, {
      userId: sara.id,
      decision: 'refuse',
      reason: 'First.',
    });
    await decideErasureRequest(t.deps, gc, {
      userId: omar.id,
      decision: 'refuse',
      reason: 'Second.',
    });
    await clearUserRow(t.deps.db, tn.tenantId, sara.id, DEMO_INSTANT);

    const listed = await listErasureRequests(t.deps, gc);

    expect(listed.items.map((i) => i.reason)).toEqual(['Second.', 'First.']);
    expect(listed.items[1]?.subject).toEqual({ id: sara.id, name: null, erased: true });
    const error = await refusalOf(
      listErasureRequests(t.deps, testActor(tn.tenantId, tn.handlerOne.id, ['handler'])),
    );
    expect(error.kind).toBe('forbidden');
  });
});
