import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import {
  blockedOrSettled,
  heldOpen,
  waitForLockWaiters,
} from '../../../test/support/lock-waiters.ts';
import { deleteSectionHeldOpen, seedSection } from '../../../test/support/sections.ts';
import { addRequester, addUser, makeTenantWithoutSection } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Priority } from '../../platform/db/schema.ts';
import { removeRole } from '../../users/commands/remove-role.ts';
import { getRequestDetail } from '../request-detail.ts';
import { acceptRequest } from './accept-request.ts';
import { createRequest } from './create-request.ts';
import { editRequestInTriage } from './edit-request-in-triage.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenantWithoutSection>>;
let acme: Tenant;
let globex: Tenant;
let gc: Actor;
let sara: Actor;

const actorOf = (tenantId: string, userId: string, roles: Role[]): Actor => ({
  tenantId,
  userId,
  roles,
  permissions: permissionsOf(roles),
});

beforeAll(async () => {
  acme = await makeTenantWithoutSection(t.deps);
  globex = await makeTenantWithoutSection(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
});

/** FR-1.4 defaults for legal_opinion, at 540 working minutes a day: 10 days normal, 4 urgent. */
const LEGAL_OPINION_SLA = { normal: 5400, urgent: 2160 };

/**
 * Sara's legal_opinion, waiting for triage. legal_opinion needs no attachment at submission,
 * which keeps these tests about accepting.
 */
const submit = (priority: Priority = 'normal', filedBy: Actor = sara) =>
  createRequest(t.deps, filedBy, {
    serviceType: 'legal_opinion',
    priority,
    urgentReason: priority === 'urgent' ? 'The board meets on Monday.' : null,
    subject: 'Overtime policy for Ramadan',
    description: 'Does the new overtime policy comply with the labour law?',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  }).then(({ id }) => id);

const requestRow = (id: string) =>
  t.deps.db
    .selectFrom('requests')
    .selectAll()
    .where('tenant_id', '=', acme.tenantId)
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const eventsOf = (id: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .select(['actor_id', 'action', 'data', 'at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('target_id', '=', id)
    .orderBy('at')
    .orderBy('id')
    .execute();

const notificationsOf = (id: string) =>
  t.deps.db
    .selectFrom('notifications')
    .select(['user_id', 'kind', 'created_at', 'read_at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .orderBy('id')
    .execute();

const emailsOf = (id: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['user_id', 'template', 'link_path', 'created_at'])
    .where('tenant_id', '=', acme.tenantId)
    .where('request_id', '=', id)
    .orderBy('id')
    .execute();

/** Everything accepting writes, so a refusal can be checked to have written none of it. */
const everythingAbout = async (id: string) => ({
  request: await requestRow(id),
  events: await eventsOf(id),
  notifications: await notificationsOf(id),
  emails: await emailsOf(id),
});

/** Runs an accept expected to be refused, and checks that nothing it writes has changed. */
async function expectRefusedWithNoChange(actor: Actor, id: string, handlerId: string) {
  const before = await everythingAbout(id);
  const refusal = await acceptRequest(t.deps, actor, id, { handlerId }).then(
    () => expect.unreachable('the accept went through'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(await everythingAbout(id)).toEqual(before);
  return refusal as Refusal;
}

describe('acceptRequest', () => {
  it('opens the request, snapshots the SLA, and writes the event, notification, and email', async () => {
    const id = await submit();
    const before = await requestRow(id);

    await acceptRequest(t.deps, gc, id, { handlerId: acme.handlerOne.id });

    // Only the accept columns move; the requested values and the notice stay (FR-4.3, FR-4.7).
    expect(await requestRow(id)).toEqual({
      ...before,
      state: 'open',
      stage_key: 'assigned',
      handler_id: acme.handlerOne.id,
      accepted_at: DEMO_INSTANT,
      sla_minutes: LEGAL_OPINION_SLA.normal,
    });
    expect(await eventsOf(id)).toEqual([
      expect.objectContaining({ action: 'request.submitted' }),
      {
        actor_id: gc.userId,
        action: 'request.accepted',
        data: { handlerId: acme.handlerOne.id, slaMinutes: LEGAL_OPINION_SLA.normal },
        at: DEMO_INSTANT,
      },
    ]);
    expect(await notificationsOf(id)).toEqual([
      { user_id: acme.handlerOne.id, kind: 'assigned', created_at: DEMO_INSTANT, read_at: null },
    ]);
    // To the requester, pointing at the request page of the contract; no handler name (D2).
    expect(await emailsOf(id)).toEqual([
      {
        user_id: sara.userId,
        template: 'request_accepted',
        link_path: `/requests/${id}`,
        created_at: DEMO_INSTANT,
      },
    ]);
  });

  it('lets the GC assign the request to themselves (FR-4.8)', async () => {
    const id = await submit();

    await acceptRequest(t.deps, gc, id, { handlerId: gc.userId });

    expect(await requestRow(id)).toMatchObject({ state: 'open', handler_id: gc.userId });
  });

  it.each<[string, () => Actor]>([
    ['a lawyer who filed it', () => actorOf(acme.tenantId, acme.handlerOne.id, ['handler'])],
    ['a GC who filed it and assigns it to themselves', () => gc],
  ])(
    'refuses %s as its handler with 422 handler_not_eligible, leaving no change',
    async (_who, requesterOf) => {
      const requester = requesterOf();
      const id = await submit('normal', requester);

      const refusal = await expectRefusedWithNoChange(gc, id, requester.userId);

      expect(refusal).toMatchObject({
        kind: 'invalid',
        code: 'validation_failed',
        errors: [{ field: 'handlerId', code: 'handler_not_eligible' }],
      });
      expect(await requestRow(id)).toMatchObject({ state: 'waiting_triage', handler_id: null });
    },
  );

  it('lets the GC assign a request they filed to another handler', async () => {
    const id = await submit('normal', gc);

    await acceptRequest(t.deps, gc, id, { handlerId: acme.handlerOne.id });

    expect(await requestRow(id)).toMatchObject({
      state: 'open',
      handler_id: acme.handlerOne.id,
    });
  });

  it('snapshots the SLA of the confirmed priority, not the requested one (FR-4.6)', async () => {
    const id = await submit('urgent');
    await editRequestInTriage(t.deps, gc, id, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Overtime policy for Ramadan',
      description: 'Does the new overtime policy comply with the labour law?',
    });

    await acceptRequest(t.deps, gc, id, { handlerId: acme.handlerOne.id });

    expect(await requestRow(id)).toMatchObject({
      requested_priority: 'urgent',
      sla_minutes: LEGAL_OPINION_SLA.normal,
    });
  });

  it('keeps the deadline when the SLA policy changes afterwards (FR-1.5)', async () => {
    const id = await submit();
    await acceptRequest(t.deps, gc, id, { handlerId: acme.handlerOne.id });
    const before = await getRequestDetail(t.deps, gc, id);

    await t.deps.db
      .updateTable('sla_policies')
      .set({ sla_working_days: 30 })
      .where('tenant_id', '=', acme.tenantId)
      .where('service_type', '=', 'legal_opinion')
      .where('priority', '=', 'normal')
      .execute();

    const after = await getRequestDetail(t.deps, gc, id);
    expect(after.clock).toMatchObject({ kind: 'sla' });
    expect(after.clock?.deadlineAt).toBe(before.clock?.deadlineAt);
    expect((await requestRow(id)).sla_minutes).toBe(LEGAL_OPINION_SLA.normal);
  });

  it('refuses a request that left triage with 409 not_in_triage, leaving no change', async () => {
    const id = await submit();
    await acceptRequest(t.deps, gc, id, { handlerId: acme.handlerOne.id });

    const refusal = await expectRefusedWithNoChange(gc, id, acme.handlerTwo.id);

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'not_in_triage' });
  });

  it('refuses the requester of the request with 403, leaving no change', async () => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(sara, id, acme.handlerOne.id);

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it.each<[string, () => Promise<Actor>]>([
    ['a handler', async () => actorOf(acme.tenantId, acme.handlerOne.id, ['handler'])],
    [
      'a section manager',
      async () => {
        const user = await addUser(t.deps, acme, 'Huda', 'section_manager');
        return actorOf(acme.tenantId, user.id, ['section_manager']);
      },
    ],
    [
      'an IT-Admin',
      async () => {
        const user = await addUser(t.deps, acme, 'Faisal', 'it_admin');
        return actorOf(acme.tenantId, user.id, ['it_admin']);
      },
    ],
    ['a Tenant-Admin', async () => actorOf(acme.tenantId, acme.tenantAdmin.id, ['tenant_admin'])],
    ["another tenant's GC", async () => actorOf(globex.tenantId, globex.gc.id, ['gc'])],
  ])('answers %s 404, since a triage request is invisible to them', async (_who, actorFor) => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(await actorFor(), id, acme.handlerOne.id);

    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
  });

  it('answers an unknown request ID 404', async () => {
    await expect(
      acceptRequest(t.deps, gc, '01933b6e-0000-7000-8000-000000000000', {
        handlerId: acme.handlerOne.id,
      }),
    ).rejects.toMatchObject({ kind: 'not_found', code: 'not_found' });
  });

  it.each<[string, () => Promise<string>]>([
    ['the requester', async () => sara.userId],
    ['a Tenant-Admin', async () => acme.tenantAdmin.id],
    [
      'a deactivated handler',
      async () => {
        const user = await addUser(t.deps, acme, 'Nasser', 'handler');
        await t.deps.db
          .updateTable('users')
          .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
          .where('tenant_id', '=', acme.tenantId)
          .where('id', '=', user.id)
          .execute();
        return user.id;
      },
    ],
    // Without the check, the composite foreign key would refuse this one as a 500.
    ["another tenant's handler", async () => globex.handlerOne.id],
    ['an unknown user ID', async () => '01933b6e-0000-7000-8000-000000000000'],
  ])(
    'refuses %s as the handler with 422 handler_not_eligible, leaving no change',
    async (_who, handlerFor) => {
      const id = await submit();

      const refusal = await expectRefusedWithNoChange(gc, id, await handlerFor());

      expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
      expect(refusal.errors).toEqual([{ field: 'handlerId', code: 'handler_not_eligible' }]);
    },
  );

  it('lets only one of two simultaneous accepts through', async () => {
    const id = await submit();

    // The gate: this transaction holds the row lock while both accepts start, so both are in
    // flight together. With the lock in acceptRequest, both queue at its SELECT ... FOR UPDATE,
    // and the one that goes second reads the request as open. Without it, both read
    // waiting_triage, pass every check, and both updates apply once the gate opens.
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
      acceptRequest(t.deps, gc, id, { handlerId: acme.handlerOne.id }),
      acceptRequest(t.deps, gc, id, { handlerId: acme.handlerTwo.id }),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    openGate();
    await gate;
    const [first, second] = await outcomes;

    const results = [first, second].map((outcome) =>
      outcome.status === 'fulfilled' ? 'accepted' : outcome.reason,
    );
    expect(results.filter((result) => result === 'accepted')).toHaveLength(1);
    expect(results.find((result) => result !== 'accepted')).toMatchObject({
      kind: 'conflict',
      code: 'not_in_triage',
    });
    const winner = first.status === 'fulfilled' ? acme.handlerOne.id : acme.handlerTwo.id;
    expect(await requestRow(id)).toMatchObject({ state: 'open', handler_id: winner });
    expect(
      (await eventsOf(id)).filter((event) => event.action === 'request.accepted'),
    ).toHaveLength(1);
    expect(await notificationsOf(id)).toHaveLength(1);
    expect(await emailsOf(id)).toHaveLength(1);
  });
});

describe('acceptRequest racing the removal of the handler role (findAssignableUser FOR SHARE, shared on purpose)', () => {
  it('moves the request on to the GC, never leaving it with a user who lost the role', async () => {
    const id = await submit();
    const sana = await addUser(t.deps, acme, `Sana${randomUUID().slice(0, 6)}`, 'handler');

    // The accept is held at its write, after its eligibility read, by the GC's user row (its
    // audit actor). Without the FOR SHARE the removal then runs past it, finds no work, and
    // commits; the accept commits Sana as handler of an open request she may no longer work.
    const gcRow = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('users')
        .select('id')
        .where('tenant_id', '=', acme.tenantId)
        .where('id', '=', acme.gc.id)
        .forUpdate()
        .execute(),
    );
    const accepting = Promise.allSettled([acceptRequest(t.deps, gc, id, { handlerId: sana.id })]);
    await waitForLockWaiters(t.deps.db, 1);
    const removal = Promise.allSettled([
      removeRole(
        t.deps,
        actorOf(acme.tenantId, acme.tenantAdmin.id, ['tenant_admin']),
        sana.id,
        'handler',
      ),
    ]);
    await blockedOrSettled(t.deps.db, 2, removal);
    gcRow.release();
    await gcRow.done;
    const [accepted] = await accepting;
    const [removed] = await removal;

    expect(removed?.status).toBe('fulfilled');
    expect(accepted?.status).toBe('fulfilled');
    expect(await requestRow(id)).toMatchObject({ state: 'open', handler_id: acme.gc.id });
  });
});

describe('acceptRequest, the section stamp (Q3)', () => {
  const stampOf = async (id: string) => (await requestRow(id)).section_id;
  const investigation = async () =>
    (
      await createRequest(t.deps, gc, {
        serviceType: 'investigation',
        priority: 'normal',
        urgentReason: null,
        subject: 'Expense sign-offs in Finance',
        description: 'Several sign-offs look alike.',
        attachmentIds: [],
        onBehalfOf: null,
        acceptNow: null,
      })
    ).id;

  it('stamps the handler section, and leaves a section-less handler and an investigation null', async () => {
    const omar = await addUser(t.deps, acme, 'StampOmar', 'handler');
    const commercial = await seedSection(t.deps, acme.tenantId, 'Stamp commercial', {
      handlerIds: [omar.id],
    });
    const inSection = await submit();
    const sectionless = await submit();
    const probe = await investigation();

    await acceptRequest(t.deps, gc, inSection, { handlerId: omar.id });
    await acceptRequest(t.deps, gc, sectionless, { handlerId: acme.handlerTwo.id });
    await acceptRequest(t.deps, gc, probe, { handlerId: omar.id });

    expect(await stampOf(inSection)).toBe(commercial);
    expect(await stampOf(sectionless)).toBeNull();
    expect(await stampOf(probe)).toBeNull();
  });

  it('keeps the stamp when the handler moves to another section later', async () => {
    const omar = await addUser(t.deps, acme, 'StampMover', 'handler');
    const commercial = await seedSection(t.deps, acme.tenantId, 'Mover commercial', {
      handlerIds: [omar.id],
    });
    const id = await submit();
    await acceptRequest(t.deps, gc, id, { handlerId: omar.id });
    const disputes = await seedSection(t.deps, acme.tenantId, 'Mover disputes', {});

    await t.deps.db
      .updateTable('section_members')
      .set({ section_id: disputes })
      .where('tenant_id', '=', acme.tenantId)
      .where('user_id', '=', omar.id)
      .execute();

    expect(await stampOf(id)).toBe(commercial);
  });

  // Guard: the `FOR KEY SHARE` in `findSectionStampFor` (legal-team/section-membership.ts), called
  // by acceptRequest. The delete holds the section; an accept that read the membership before it
  // must wait, then stamp a section that is gone: never a 500 from the foreign key.
  it('ends with a null stamp, never a 500, when the section is deleted at the same instant', async () => {
    const omar = await addUser(t.deps, acme, 'StampRacer', 'handler');
    const doomed = await seedSection(t.deps, acme.tenantId, 'Doomed stamp', {
      handlerIds: [omar.id],
    });
    const id = await submit();
    const deleting = await deleteSectionHeldOpen(t.deps, acme.tenantId, doomed);

    const accepting = acceptRequest(t.deps, gc, id, { handlerId: omar.id });
    await waitForLockWaiters(t.deps.db, 1);
    deleting.release();
    await deleting.done;
    await accepting;

    expect(await requestRow(id)).toMatchObject({ state: 'open', section_id: null });
  });
});
