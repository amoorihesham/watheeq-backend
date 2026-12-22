import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDeps } from '../../../test/support/deps.ts';
import { waitForLockWaiters } from '../../../test/support/lock-waiters.ts';
import {
  type ApprovalFixture,
  makeApprovalFixture,
} from '../../../test/support/section-approval.ts';
import { seedSection } from '../../../test/support/sections.ts';
import { addRequester, addUser, makeTenantWithoutSection } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { ServiceTypeKey } from '../core/service-types.ts';
import { acceptRequest } from './accept-request.ts';
import { createRequest } from './create-request.ts';
import { editRequestInTriage } from './edit-request-in-triage.ts';
import { moveRequestStage } from './move-request-stage.ts';
import { sendBackRequest } from './send-back-request.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let acme: Tenant;
let gc: Actor;
let handler: Actor;
let sara: Actor;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

beforeAll(async () => {
  acme = await makeTenantWithoutSection(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
  handler = actorOf(acme.tenantId, acme.handlerOne.id, ['handler']);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
});

/** Sara's request, waiting for triage. Triage may confirm another type, so the type is a parameter. */
async function submit(serviceType: ServiceTypeKey) {
  const { id } = await createRequest(t.deps, sara, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Overtime policy for Ramadan',
    description: 'Does the new overtime policy comply with the labour law?',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  });
  if (serviceType !== 'legal_opinion')
    await editRequestInTriage(t.deps, gc, id, {
      serviceType,
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
    });
  return id;
}

/** An open request of the type, assigned to `handler`, put straight at `stageKey`. */
async function openAt(serviceType: ServiceTypeKey, stageKey: string) {
  const id = await submit(serviceType);
  await acceptRequest(t.deps, gc, id, { handlerId: handler.userId });
  await t.deps.db
    .updateTable('requests')
    .set({ stage_key: stageKey })
    .where('tenant_id', '=', acme.tenantId)
    .where('id', '=', id)
    .execute();
  return id;
}

const requestRow = (id: string) =>
  t.deps.db
    .selectFrom('requests')
    .selectAll()
    .where('tenant_id', '=', acme.tenantId)
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const movesOf = (id: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'action', 'data', 'at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('target_id', '=', id)
    .where('action', '=', 'request.moved')
    .orderBy('id')
    .execute();

/** Runs a move expected to be refused, and checks the request and its audit trail are untouched. */
async function expectRefusedWithNoChange(actor: Actor, id: string, toStageKey: string) {
  const before = { request: await requestRow(id), moves: await movesOf(id) };
  const refusal = await moveRequestStage(t.deps, actor, id, { toStageKey }).then(
    () => expect.unreachable('the move went through'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect({ request: await requestRow(id), moves: await movesOf(id) }).toEqual(before);
  return refusal as Refusal;
}

describe('moveRequestStage', () => {
  it('moves one stage forward and writes one request.moved event with both stage keys', async () => {
    const id = await openAt('contract_review', 'in_review');
    const before = await requestRow(id);

    await moveRequestStage(t.deps, handler, id, { toStageKey: 'negotiation' });

    expect(await requestRow(id)).toEqual({ ...before, stage_key: 'negotiation' });
    expect(await movesOf(id)).toEqual([
      {
        actor_id: handler.userId,
        action: 'request.moved',
        data: { fromStageKey: 'in_review', toStageKey: 'negotiation' },
        at: expect.any(Date),
      },
    ]);
  });

  it('lets a litigation_case skip the optional Appeal, from Judgment to Enforcement', async () => {
    const id = await openAt('litigation_case', 'judgment');

    await moveRequestStage(t.deps, handler, id, { toStageKey: 'enforcement' });

    expect(await requestRow(id)).toMatchObject({ stage_key: 'enforcement' });
    expect(await movesOf(id)).toHaveLength(1);
  });

  it('lets a handler move back, from Negotiation to In review', async () => {
    const id = await openAt('contract_review', 'negotiation');

    await moveRequestStage(t.deps, handler, id, { toStageKey: 'in_review' });

    expect(await requestRow(id)).toMatchObject({ stage_key: 'in_review' });
    expect((await movesOf(id))[0]?.data).toEqual({
      fromStageKey: 'negotiation',
      toStageKey: 'in_review',
    });
  });

  it('refuses the GC, who can see the request but is not its handler, with 403, leaving no change', async () => {
    const id = await openAt('contract_review', 'in_review');

    const refusal = await expectRefusedWithNoChange(gc, id, 'negotiation');

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it('refuses a closed request with 409, leaving no change', async () => {
    const id = await openAt('contract_review', 'in_review');
    await t.deps.db
      .updateTable('requests')
      .set({ state: 'closed', stage_key: 'closed', outcome: 'withdrawn', closed_at: new Date() })
      .where('tenant_id', '=', acme.tenantId)
      .where('id', '=', id)
      .execute();

    const refusal = await expectRefusedWithNoChange(handler, id, 'negotiation');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('refuses a request waiting for triage with 409, leaving no change', async () => {
    const id = await submit('contract_review');

    const refusal = await expectRefusedWithNoChange(gc, id, 'in_review');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('refuses a move that skips a required stage with 409, leaving no change', async () => {
    const id = await openAt('contract_review', 'assigned');

    const refusal = await expectRefusedWithNoChange(handler, id, 'negotiation');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('refuses any move out of Approval with 409, leaving no change', async () => {
    const id = await openAt('contract_review', 'approval');

    const refusal = await expectRefusedWithNoChange(handler, id, 'negotiation');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('refuses a key that is no stage of the type with 422, leaving no change', async () => {
    const id = await openAt('contract_review', 'in_review');

    const refusal = await expectRefusedWithNoChange(handler, id, 'drafting');

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'toStageKey', code: 'invalid_value' }]);
  });

  it('lets only one of two simultaneous moves to the same stage through', async () => {
    const id = await openAt('contract_review', 'in_review');

    // The gate holds the row lock while both moves start, so both are in flight together.
    // With the lock in moveRequestStage, the second queues at its SELECT ... FOR UPDATE and then
    // reads the stage the first left, so it is refused as a move to the stage it is already at.
    // Without it, both read in_review, both pass every rule, and both succeed.
    let rowLocked = () => {};
    const locked = new Promise<void>((resolve) => {
      rowLocked = resolve;
    });
    let openGate = () => {};
    const gateOpened = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const gate = t.deps.db.transaction().execute(async (tx) => {
      await tx
        .selectFrom('requests')
        .select('id')
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .execute();
      rowLocked();
      await gateOpened;
    });
    await locked;

    const outcomes = Promise.allSettled([
      moveRequestStage(t.deps, handler, id, { toStageKey: 'negotiation' }),
      moveRequestStage(t.deps, handler, id, { toStageKey: 'negotiation' }),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    openGate();
    await gate;
    const settled = await outcomes;

    expect(settled.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const rejected = settled.find((outcome) => outcome.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toMatchObject({
      kind: 'conflict',
      code: 'invalid_transition',
    });
    expect(await requestRow(id)).toMatchObject({ stage_key: 'negotiation' });
    expect(await movesOf(id)).toHaveLength(1);
  });
});

describe('moveRequestStage into Approval: the approval notice (Q4)', () => {
  let f: ApprovalFixture;
  beforeAll(async () => {
    f = await makeApprovalFixture(t.deps);
  });

  /** What the approver was told about one request: in-app notices and outbox emails, by person. */
  async function toldAbout(id: string) {
    const notices = await t.deps.db
      .selectFrom('notifications')
      .select(['user_id', 'kind'])
      .where('tenant_id', '=', f.tenantId)
      .where('request_id', '=', id)
      .where('kind', '=', 'approval_requested')
      .orderBy('id')
      .execute();
    const emails = await t.deps.db
      .selectFrom('outbox_emails')
      .select(['user_id', 'template', 'link_path', 'status'])
      .where('tenant_id', '=', f.tenantId)
      .where('request_id', '=', id)
      .where('template', '=', 'approval_requested')
      .orderBy('id')
      .execute();
    return { notices, emails };
  }

  const told = (userId: string, id: string) => ({
    notices: [{ user_id: userId, kind: 'approval_requested' }],
    emails: [
      {
        user_id: userId,
        template: 'approval_requested',
        link_path: `/requests/${id}`,
        status: 'pending',
      },
    ],
  });

  it('tells the manager of the stamped section, in-app and by email', async () => {
    const id = await f.openAt('contract_review', 'negotiation', f.omar);

    await moveRequestStage(t.deps, f.omar, id, { toStageKey: 'approval' });

    expect(await toldAbout(id)).toEqual(told(f.mona.userId, id));
  });

  it('tells the GC for an investigation, though its handler sits in a section', async () => {
    const id = await f.openAt('investigation', 'report', f.omar);

    await moveRequestStage(t.deps, f.omar, id, { toStageKey: 'approval' });

    expect(await toldAbout(id)).toEqual(told(f.gc.userId, id));
  });

  it('tells the GC when the handler has no section (a null stamp)', async () => {
    const id = await f.openAt('contract_review', 'negotiation', f.hana);

    await moveRequestStage(t.deps, f.hana, id, { toStageKey: 'approval' });

    expect(await toldAbout(id)).toEqual(told(f.gc.userId, id));
  });

  it('tells the GC when the stamped section has no manager', async () => {
    const quiet = await addUser(
      t.deps,
      { tenantId: f.tenantId, domain: 'x.sa' },
      'Quiet',
      'handler',
    );
    const section = await seedSection(t.deps, f.tenantId, 'Managerless', {
      handlerIds: [quiet.id],
    });
    const quietActor = actorOf(f.tenantId, quiet.id, ['handler']);
    const id = await f.openAt('contract_review', 'negotiation', quietActor);
    expect((await f.requestRow(id)).section_id).toBe(section);

    await moveRequestStage(t.deps, quietActor, id, { toStageKey: 'approval' });

    expect(await toldAbout(id)).toEqual(told(f.gc.userId, id));
  });

  it('tells the GC when the manager handles the request', async () => {
    const id = await f.openAt('contract_review', 'negotiation', f.mona);

    await moveRequestStage(t.deps, f.mona, id, { toStageKey: 'approval' });

    expect(await toldAbout(id)).toEqual(told(f.gc.userId, id));
  });

  it('tells the GC when the manager filed the request', async () => {
    const id = await f.openAt('contract_review', 'negotiation', f.omar, f.mona);

    await moveRequestStage(t.deps, f.omar, id, { toStageKey: 'approval' });

    expect(await toldAbout(id)).toEqual(told(f.gc.userId, id));
  });

  it('tells again after a send-back and a second move into Approval', async () => {
    const id = await f.openAt('contract_review', 'negotiation', f.omar);
    await moveRequestStage(t.deps, f.omar, id, { toStageKey: 'approval' });
    await sendBackRequest(t.deps, f.mona, id, { reason: 'Please fix clause 4.' });
    await moveRequestStage(t.deps, f.omar, id, { toStageKey: 'approval' });

    const { notices, emails } = await toldAbout(id);
    expect(notices.map((n) => n.user_id)).toEqual([f.mona.userId, f.mona.userId]);
    expect(emails.map((e) => e.user_id)).toEqual([f.mona.userId, f.mona.userId]);
  });

  it('tells nobody for a move that does not enter Approval', async () => {
    const id = await f.openAt('contract_review', 'in_review', f.omar);

    await moveRequestStage(t.deps, f.omar, id, { toStageKey: 'negotiation' });

    expect(await toldAbout(id)).toEqual({ notices: [], emails: [] });
  });

  it('tells nobody when the approver is the person who made the move (the GC handling it)', async () => {
    const id = await f.openAt('contract_review', 'negotiation', f.gc);

    await moveRequestStage(t.deps, f.gc, id, { toStageKey: 'approval' });

    expect((await f.requestRow(id)).stage_key).toBe('approval');
    expect(await toldAbout(id)).toEqual({ notices: [], emails: [] });
  });
});

describe('moveRequestStage into Approval in a tenant with no approver', () => {
  it('moves the request and tells nobody when there is no GC and no manager', async () => {
    // Its own tenant, so deleting the GC grant touches no other test.
    const own = await makeApprovalFixture(t.deps);
    const id = await own.openAt('contract_review', 'negotiation', own.hana);
    await t.deps.db
      .deleteFrom('role_grants')
      .where('tenant_id', '=', own.tenantId)
      .where('role', '=', 'gc')
      .execute();

    await moveRequestStage(t.deps, own.hana, id, { toStageKey: 'approval' });

    expect((await own.requestRow(id)).stage_key).toBe('approval');
    const notices = await t.deps.db
      .selectFrom('notifications')
      .select('id')
      .where('tenant_id', '=', own.tenantId)
      .where('request_id', '=', id)
      .where('kind', '=', 'approval_requested')
      .execute();
    const emails = await t.deps.db
      .selectFrom('outbox_emails')
      .select('id')
      .where('tenant_id', '=', own.tenantId)
      .where('request_id', '=', id)
      .where('template', '=', 'approval_requested')
      .execute();
    expect({ notices, emails }).toEqual({ notices: [], emails: [] });
  });
});

describe('moveRequestStage into Approval: one transaction', () => {
  // Guard: the stage, the notification, and the email are written in one transaction
  // (move-request-stage.ts). A trigger refuses the email row of this tenant only, after the
  // stage update and the notification insert have run, so nothing may be left of either.
  it('leaves the stage, the notification, and the email unchanged when the email write fails', async () => {
    const own = await makeApprovalFixture(t.deps);
    const id = await own.openAt('contract_review', 'negotiation', own.omar);
    await sql`
      create function fail_approval_email() returns trigger language plpgsql as
      $$ begin
        if new.tenant_id::text = ${sql.lit(own.tenantId)} then
          raise exception 'email refused for the test';
        end if;
        return new;
      end $$
    `.execute(t.ownerDb);
    await sql`
      create trigger fail_approval_email before insert on outbox_emails
      for each row execute function fail_approval_email()
    `.execute(t.ownerDb);
    try {
      await expect(
        moveRequestStage(t.deps, own.omar, id, { toStageKey: 'approval' }),
      ).rejects.toThrow();
    } finally {
      await sql`drop trigger fail_approval_email on outbox_emails`.execute(t.ownerDb);
      await sql`drop function fail_approval_email()`.execute(t.ownerDb);
    }

    expect((await own.requestRow(id)).stage_key).toBe('negotiation');
    const notices = await t.deps.db
      .selectFrom('notifications')
      .select('id')
      .where('tenant_id', '=', own.tenantId)
      .where('request_id', '=', id)
      .where('kind', '=', 'approval_requested')
      .execute();
    const emails = await t.deps.db
      .selectFrom('outbox_emails')
      .select('id')
      .where('tenant_id', '=', own.tenantId)
      .where('request_id', '=', id)
      .where('template', '=', 'approval_requested')
      .execute();
    const moved = await t.deps.db
      .selectFrom('audit_events')
      .select('id')
      .where('tenant_id', '=', own.tenantId)
      .where('target_id', '=', id)
      .where('action', '=', 'request.moved')
      .execute();
    expect({ notices, emails, moved }).toEqual({ notices: [], emails: [], moved: [] });
  });
});
