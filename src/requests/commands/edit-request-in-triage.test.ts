import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { addRequester, addUser, makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { createRequest } from './create-request.ts';
import { editRequestInTriage, type TriageEditInput } from './edit-request-in-triage.ts';
import { rejectRequest } from './reject-request.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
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
  acme = await makeTenant(t.deps);
  globex = await makeTenant(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
});

/** Sara's urgent legal_opinion, waiting for triage. */
const submit = () =>
  createRequest(t.deps, sara, {
    serviceType: 'legal_opinion',
    priority: 'urgent',
    urgentReason: 'The board meets on Monday.',
    subject: 'Overtime policy for Ramadan',
    description: 'Does the new overtime policy comply with the labour law?',
    attachmentIds: [],
    onBehalfOf: null,
    acceptNow: null,
  }).then(({ id }) => id);

/** The GC's downgrade of Sara's request to normal, with a sharper subject. */
const downgrade = (overrides: Partial<TriageEditInput> = {}): TriageEditInput => ({
  serviceType: 'legal_opinion',
  priority: 'normal',
  urgentReason: null,
  subject: 'Ramadan overtime: labour law check',
  description: 'Does the new overtime policy comply with the labour law?',
  ...overrides,
});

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

/** Runs an edit expected to be refused, and checks the request and its events did not change. */
async function expectRefusedWithNoChange(actor: Actor, id: string, body = downgrade()) {
  const before = { request: await requestRow(id), events: await eventsOf(id) };
  const refusal = await editRequestInTriage(t.deps, actor, id, body).then(
    () => expect.unreachable('the edit was accepted'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect({ request: await requestRow(id), events: await eventsOf(id) }).toEqual(before);
  return refusal as Refusal;
}

describe('editRequestInTriage', () => {
  it('confirms the downgrade, keeps the requested values and the notice, and records the event', async () => {
    const id = await submit();
    const before = await requestRow(id);

    await editRequestInTriage(t.deps, gc, id, downgrade());

    const after = await requestRow(id);
    expect(after).toEqual({
      ...before,
      confirmed_priority: 'normal',
      confirmed_urgent_reason: null,
      confirmed_subject: 'Ramadan overtime: labour law check',
    });
    expect(after).toMatchObject({
      requested_priority: 'urgent',
      requested_urgent_reason: 'The board meets on Monday.',
      requested_subject: 'Overtime policy for Ramadan',
      // FR-4.7: the urgent notice of 2 working hours stays, though the request is now normal.
      notice_minutes: 120,
    });
    expect((await eventsOf(id)).at(-1)).toEqual({
      actor_id: gc.userId,
      action: 'request.edited',
      data: {
        serviceType: 'legal_opinion',
        priority: 'normal',
        changedFields: ['priority', 'urgentReason', 'subject'],
      },
      at: DEMO_INSTANT,
    });
  });

  it('moves a request given a new type to that type at its first stage', async () => {
    const id = await submit();

    // No attachment is asked for, though contract_review needs one at submission.
    await editRequestInTriage(t.deps, gc, id, downgrade({ serviceType: 'contract_review' }));

    expect(await requestRow(id)).toMatchObject({
      service_type: 'contract_review',
      definition_version: 1,
      stage_key: 'new',
      requested_service_type: 'legal_opinion',
      notice_minutes: 120,
    });
  });

  it('refuses the field rules together, leaving no change', async () => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(
      gc,
      id,
      downgrade({ priority: 'urgent', urgentReason: '  ', subject: ' ', description: '  ' }),
    );

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([
      { field: 'subject', code: 'required' },
      { field: 'description', code: 'required' },
      { field: 'urgentReason', code: 'required_when_urgent' },
    ]);
  });

  it('refuses a reason on a normal request, leaving no change', async () => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(gc, id, downgrade({ urgentReason: 'Still.' }));

    expect(refusal.errors).toEqual([{ field: 'urgentReason', code: 'invalid_value' }]);
  });

  it("refuses turning Sara's request into an investigation, with the other field errors, leaving no change", async () => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(
      gc,
      id,
      downgrade({ serviceType: 'investigation', subject: ' ' }),
    );

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([
      { field: 'serviceType', code: 'invalid_value' },
      { field: 'subject', code: 'required' },
    ]);
  });

  it('lets the GC correct an investigation they logged, which keeps its type', async () => {
    const { id } = await createRequest(t.deps, gc, {
      serviceType: 'investigation',
      priority: 'normal',
      urgentReason: null,
      subject: 'Expense approvals in Finance',
      description: 'Reported concerns about expense sign-offs.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });

    await editRequestInTriage(
      t.deps,
      gc,
      id,
      downgrade({ serviceType: 'investigation', subject: 'Expense sign-offs in Finance' }),
    );

    expect(await requestRow(id)).toMatchObject({
      service_type: 'investigation',
      confirmed_subject: 'Expense sign-offs in Finance',
    });
  });

  it('refuses a request that left triage with 409 not_in_triage, leaving no change', async () => {
    const id = await submit();
    await rejectRequest(t.deps, gc, id, { reason: 'This is an HR question.' });

    const refusal = await expectRefusedWithNoChange(gc, id);

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'not_in_triage' });
  });

  it('refuses the requester of the request with 403, leaving no change', async () => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(sara, id);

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
        const user = await addUser(t.deps, acme, 'Omar', 'it_admin');
        return actorOf(acme.tenantId, user.id, ['it_admin']);
      },
    ],
    ['a Tenant-Admin', async () => actorOf(acme.tenantId, acme.tenantAdmin.id, ['tenant_admin'])],
    ["another tenant's GC", async () => actorOf(globex.tenantId, globex.gc.id, ['gc'])],
  ])('answers %s 404, leaving no change', async (_who, actorFor) => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(await actorFor(), id);

    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
  });
});
