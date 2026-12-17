import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import { addRequester, addUser, makeTenant } from '../../../test/support/tenant.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { getRequestDetail } from '../request-detail.ts';
import { acceptRequest } from './accept-request.ts';
import { createRequest } from './create-request.ts';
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

const REASON = 'This is an HR policy question; please contact HR directly.';

beforeAll(async () => {
  acme = await makeTenant(t.deps);
  globex = await makeTenant(t.deps);
  gc = actorOf(acme.tenantId, acme.gc.id, ['gc']);
  const saraRow = await addRequester(t.deps, acme, 'Sara');
  sara = actorOf(acme.tenantId, saraRow.id, ['requester']);
});

/** Sara's normal legal_opinion, waiting for triage. */
const submit = () =>
  createRequest(t.deps, sara, {
    serviceType: 'legal_opinion',
    priority: 'normal',
    urgentReason: null,
    subject: 'Leave policy question',
    description: 'How many days of annual leave do I have left?',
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
    .select(['user_id', 'kind'])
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

const everythingAbout = async (id: string) => ({
  request: await requestRow(id),
  events: await eventsOf(id),
  notifications: await notificationsOf(id),
  emails: await emailsOf(id),
});

/** Runs a reject expected to be refused, and checks that nothing it writes has changed. */
async function expectRefusedWithNoChange(actor: Actor, id: string, reason = REASON) {
  const before = await everythingAbout(id);
  const refusal = await rejectRequest(t.deps, actor, id, { reason }).then(
    () => expect.unreachable('the reject went through'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(await everythingAbout(id)).toEqual(before);
  return refusal as Refusal;
}

describe('rejectRequest', () => {
  it('rejects with the trimmed reason, records the event, and emails the requester', async () => {
    const id = await submit();
    const before = await requestRow(id);

    await rejectRequest(t.deps, gc, id, { reason: `  ${REASON}\n` });

    expect(await requestRow(id)).toEqual({
      ...before,
      state: 'rejected',
      rejection_reason: REASON,
      rejected_at: DEMO_INSTANT,
    });
    // No reason in the record of changes: it never holds free text (ADR 0005).
    expect(await eventsOf(id)).toEqual([
      expect.objectContaining({ action: 'request.submitted' }),
      { actor_id: gc.userId, action: 'request.rejected', data: {}, at: DEMO_INSTANT },
    ]);
    expect(await notificationsOf(id)).toEqual([]);
    expect(await emailsOf(id)).toEqual([
      {
        user_id: sara.userId,
        template: 'request_rejected',
        link_path: `/requests/${id}`,
        created_at: DEMO_INSTANT,
      },
    ]);
  });

  it('shows the requester the reason, with no handler, acceptance, or clock', async () => {
    const id = await submit();
    await rejectRequest(t.deps, gc, id, { reason: REASON });

    for (const actor of [sara, gc]) {
      expect(await getRequestDetail(t.deps, actor, id)).toMatchObject({
        state: 'rejected',
        rejectionReason: REASON,
        handler: null,
        acceptedAt: null,
        closedAt: null,
        outcome: null,
        clock: null,
        // Only the GC may delete a rejected request.
        allowedActions: actor === gc ? ['delete'] : [],
      });
    }
  });

  it('refuses a reason of only spaces with 422 required, leaving no change', async () => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(gc, id, ' \n\t ');

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'reason', code: 'required' }]);
  });

  it('refuses to reject an accepted request with 409 not_in_triage, leaving no change', async () => {
    const id = await submit();
    await acceptRequest(t.deps, gc, id, { handlerId: acme.handlerOne.id });

    const refusal = await expectRefusedWithNoChange(gc, id);

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'not_in_triage' });
  });

  it('refuses to accept a rejected request with 409 not_in_triage', async () => {
    const id = await submit();
    await rejectRequest(t.deps, gc, id, { reason: REASON });
    const before = await everythingAbout(id);

    await expect(
      acceptRequest(t.deps, gc, id, { handlerId: acme.handlerOne.id }),
    ).rejects.toMatchObject({ kind: 'conflict', code: 'not_in_triage' });
    expect(await everythingAbout(id)).toEqual(before);
  });

  it('refuses a second reject with 409 not_in_triage, keeping the first reason', async () => {
    const id = await submit();
    await rejectRequest(t.deps, gc, id, { reason: REASON });

    const refusal = await expectRefusedWithNoChange(gc, id, 'Another reason.');

    expect(refusal).toMatchObject({ kind: 'conflict', code: 'not_in_triage' });
  });

  it('refuses the requester of the request with 403, leaving no change', async () => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(sara, id);

    expect(refusal).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
  });

  it.each<[string, () => Actor | Promise<Actor>]>([
    ['a handler', () => actorOf(acme.tenantId, acme.handlerOne.id, ['handler'])],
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
    ['a Tenant-Admin', () => actorOf(acme.tenantId, acme.tenantAdmin.id, ['tenant_admin'])],
    ["another tenant's GC", () => actorOf(globex.tenantId, globex.gc.id, ['gc'])],
  ])('answers %s 404, since a triage request is invisible to them', async (_who, actorFor) => {
    const id = await submit();

    const refusal = await expectRefusedWithNoChange(await actorFor(), id);

    expect(refusal).toMatchObject({ kind: 'not_found', code: 'not_found' });
  });

  it('answers an unknown request ID 404', async () => {
    await expect(
      rejectRequest(t.deps, gc, '01933b6e-0000-7000-8000-000000000000', { reason: REASON }),
    ).rejects.toMatchObject({ kind: 'not_found', code: 'not_found' });
  });
});
