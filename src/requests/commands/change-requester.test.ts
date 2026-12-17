import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../../test/support/deps.ts';
import {
  blockedOrSettled,
  heldOpen,
  waitForLockWaiters,
} from '../../../test/support/lock-waiters.ts';
import { addRequester, addUser, makeTenant } from '../../../test/support/tenant.ts';
import { hashToken } from '../../auth/verification-token.ts';
import type { Actor } from '../../core/actor.ts';
import { permissionsOf, type Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { appointGc } from '../../users/commands/appoint-gc.ts';
import { deactivateUser } from '../../users/commands/deactivate-user.ts';
import { removeRole } from '../../users/commands/remove-role.ts';
import { getRequestHistory } from '../history.ts';
import { insertLookup } from '../queries.ts';
import { getRequestDetail } from '../request-detail.ts';
import { acceptRequest } from './accept-request.ts';
import { changeRequester } from './change-requester.ts';
import { createRequest } from './create-request.ts';
import { reassignRequest } from './reassign-request.ts';
import { rejectRequest } from './reject-request.ts';
import { LOOKUP_LIMIT } from './take-lookup-slot.ts';
import { withdrawRequest } from './withdraw-request.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let acme: Tenant;
let globex: Tenant;
let gc: Actor;
let sara: Actor;
let noura: { id: string; email: string };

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
  noura = await addRequester(t.deps, acme, 'Noura');
});

/** Sara's request, waiting for triage, or open at the first handler. */
async function submit(options: { open?: boolean } = {}) {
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
  if (options.open) await acceptRequest(t.deps, gc, id, { handlerId: acme.handlerOne.id });
  return id;
}

/** The GC's hourly lookup budget, emptied, so a test owns it whole. */
async function emptyBudget(actor: Actor) {
  await t.deps.db.deleteFrom('requester_lookups').where('user_id', '=', actor.userId).execute();
}

const requestRow = (id: string) =>
  t.deps.db.selectFrom('requests').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

/** What a change can write, so a refusal can be shown to leave none (tenant-wide). */
async function rowsOf(tenantId: string) {
  const count = async (
    table: 'audit_events' | 'users' | 'invitations' | 'outbox_emails' | 'notifications',
  ) =>
    Number(
      (
        await t.deps.db
          .selectFrom(table)
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirstOrThrow()
      ).n,
    );
  return {
    auditEvents: await count('audit_events'),
    users: await count('users'),
    invitations: await count('invitations'),
    emails: await count('outbox_emails'),
    notifications: await count('notifications'),
  };
}

/** The call is refused, and the request and every row it could write are as they were. */
async function expectRefused(actor: Actor, id: string, input: { email: string; name?: string }) {
  const before = { rows: await rowsOf(acme.tenantId), request: await requestRow(id) };
  const refusal = await changeRequester(t.deps, actor, id, { name: null, ...input }).then(
    () => expect.unreachable('the change was accepted'),
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Refusal);
  expect(await rowsOf(acme.tenantId)).toEqual(before.rows);
  expect(await requestRow(id)).toEqual(before.request);
  return refusal as Refusal;
}

describe('changeRequester', () => {
  it.each([
    ['waiting for triage', false],
    ['open', true],
  ])(
    'moves a request %s to Noura: she reads it, Sara gets 404, the history shows both (FR-8.8)',
    async (_state, open) => {
      const id = await submit({ open });
      const before = await requestRow(id);

      await changeRequester(t.deps, gc, id, { email: noura.email, name: null });

      const row = await requestRow(id);
      expect(row).toEqual({ ...before, requester_id: noura.id });
      const asNoura = actorOf(acme.tenantId, noura.id, ['requester']);
      expect(await getRequestDetail(t.deps, asNoura, id)).toMatchObject({
        id,
        requester: { id: noura.id },
      });
      await expect(getRequestDetail(t.deps, sara, id)).rejects.toMatchObject({ kind: 'not_found' });
      const history = await getRequestHistory(t.deps, gc, id, {});
      const event = history.items.find((item) => item.action === 'request.requester_changed');
      expect(event).toMatchObject({
        actor: { id: gc.userId },
        targetType: 'request',
        targetId: id,
        data: {
          fromRequester: { id: sara.userId, name: 'Sara', erased: false },
          toRequester: { id: noura.id, name: 'Noura', erased: false },
        },
      });
    },
  );

  it('tells Noura once, in-app and by one email to the request page, and tells Sara nothing', async () => {
    const id = await submit();

    await changeRequester(t.deps, gc, id, { email: noura.email, name: null });

    const notices = await t.deps.db
      .selectFrom('notifications')
      .select(['user_id', 'kind'])
      .where('request_id', '=', id)
      .where('kind', '=', 'requester_changed')
      .execute();
    expect(notices).toEqual([{ user_id: noura.id, kind: 'requester_changed' }]);
    const emails = await t.deps.db
      .selectFrom('outbox_emails')
      .select(['user_id', 'template', 'link_path', 'request_id'])
      .where('request_id', '=', id)
      .where('template', '=', 'requester_changed')
      .execute();
    expect(emails).toEqual([
      {
        user_id: noura.id,
        template: 'requester_changed',
        link_path: `/requests/${id}`,
        request_id: id,
      },
    ]);
  });

  it('gives a new address on a registered domain a prepared account and an invite email', async () => {
    const id = await submit();
    const email = `New-${randomUUID()}@${acme.domain.toUpperCase()}`;

    await changeRequester(t.deps, gc, id, { email, name: 'Reem Al-Qahtani' });

    const user = await t.deps.db
      .selectFrom('users')
      .select(['id', 'status', 'name', 'password_hash'])
      .where('email', '=', email.toLowerCase())
      .executeTakeFirstOrThrow();
    expect(user).toMatchObject({
      status: 'prepared',
      name: 'Reem Al-Qahtani',
      password_hash: null,
    });
    expect((await requestRow(id)).requester_id).toBe(user.id);
    const mail = await t.deps.db
      .selectFrom('outbox_emails')
      .select(['user_id', 'template', 'link_path'])
      .where('request_id', '=', id)
      .where('template', '=', 'requester_changed')
      .executeTakeFirstOrThrow();
    expect(mail.user_id).toBe(user.id);
    const token = mail.link_path?.match(/^\/accept-invite\?token=([\w-]{43})$/)?.[1];
    expect(token).toBeDefined();
    const invite = await t.deps.db
      .selectFrom('invitations')
      .select('token_hash')
      .where('user_id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(invite.token_hash.equals(hashToken(token ?? ''))).toBe(true);
  });

  it('refuses a new address without a name (required), an unregistered domain, and an address another tenant holds', async () => {
    const id = await submit();

    expect(
      (await expectRefused(gc, id, { email: `new-${randomUUID()}@${acme.domain}` })).errors,
    ).toEqual([{ field: 'name', code: 'required' }]);
    expect(
      (await expectRefused(gc, id, { email: `x@unregistered-${randomUUID()}.sa` })).errors,
    ).toEqual([{ field: 'email', code: 'domain_not_registered' }]);
    expect((await expectRefused(gc, id, { email: globex.gc.email })).errors).toEqual([
      { field: 'email', code: 'domain_not_registered' },
    ]);
  });

  it('refuses the handler as the new requester with 422 requester_not_eligible', async () => {
    const id = await submit({ open: true });

    const refusal = await expectRefused(gc, id, { email: acme.handlerOne.email });

    expect(refusal).toMatchObject({ kind: 'invalid', code: 'validation_failed' });
    expect(refusal.errors).toEqual([{ field: 'email', code: 'requester_not_eligible' }]);
  });

  it('refuses the current requester with 422 invalid_value, and a deactivated account', async () => {
    const id = await submit();
    const gone = await addRequester(t.deps, acme, `Gone${randomUUID().slice(0, 6)}`);
    await t.deps.db
      .updateTable('users')
      .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
      .where('id', '=', gone.id)
      .execute();

    expect((await expectRefused(gc, id, { email: `sara@${acme.domain}` })).errors).toEqual([
      { field: 'email', code: 'invalid_value' },
    ]);
    expect((await expectRefused(gc, id, { email: gone.email })).errors).toEqual([
      { field: 'email', code: 'requester_not_eligible' },
    ]);
  });

  it('is 409 invalid_transition on a closed or rejected request', async () => {
    const closed = await submit();
    await withdrawRequest(t.deps, sara, closed);
    const rejected = await submit();
    await rejectRequest(t.deps, gc, rejected, { reason: 'Out of scope.' });

    for (const id of [closed, rejected]) {
      const refusal = await expectRefused(gc, id, { email: noura.email });
      expect(refusal).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
    }
  });

  it('is 403 for the handler and the requester, and 404 for a stranger', async () => {
    const id = await submit({ open: true });
    const handler = actorOf(acme.tenantId, acme.handlerOne.id, ['handler']);
    const stranger = actorOf(acme.tenantId, noura.id, ['requester']);

    for (const actor of [handler, sara]) {
      expect(await expectRefused(actor, id, { email: noura.email })).toMatchObject({
        kind: 'forbidden',
      });
    }
    expect(await expectRefused(stranger, id, { email: noura.email })).toMatchObject({
      kind: 'not_found',
    });
    const otherGc = actorOf(globex.tenantId, globex.gc.id, ['gc']);
    await expect(
      changeRequester(t.deps, otherGc, id, { email: globex.gc.email, name: null }),
    ).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('counts each call that passes 404, 409, and 403 against the lookup budget, and the 61st is 429', async () => {
    const caller = gc;
    await emptyBudget(caller);
    const id = await submit();
    for (let call = 0; call < LOOKUP_LIMIT - 1; call++) {
      await insertLookup(t.deps.db, acme.tenantId, caller.userId, DEMO_INSTANT);
    }
    const count = async () =>
      (
        await t.deps.db
          .selectFrom('requester_lookups')
          .select('id')
          .where('user_id', '=', caller.userId)
          .execute()
      ).length;

    // The 60th call is judged and refused with 422, and still counted.
    await expectRefused(caller, id, { email: `x@unregistered-${randomUUID()}.sa` });
    expect(await count()).toBe(LOOKUP_LIMIT);

    const refusal = await expectRefused(caller, id, { email: noura.email });

    expect(refusal).toMatchObject({
      kind: 'rate_limited',
      code: 'too_many_attempts',
      retryAfterSeconds: 3600,
    });
    expect(await count()).toBe(LOOKUP_LIMIT);
  });

  it('spends no budget on a request the caller cannot see', async () => {
    const foreign = actorOf(globex.tenantId, globex.gc.id, ['gc']);
    const id = await submit();
    await emptyBudget(foreign);
    await emptyBudget(sara);

    await expect(
      changeRequester(t.deps, foreign, id, { email: globex.gc.email, name: null }),
    ).rejects.toMatchObject({ kind: 'not_found' });
    const rows = await t.deps.db
      .selectFrom('requester_lookups')
      .select('id')
      .where('user_id', 'in', [foreign.userId, sara.userId])
      .execute();
    expect(rows).toEqual([]);
  });
});

describe('changeRequester racing reassignRequest', () => {
  beforeEach(() => emptyBudget(gc));

  /**
   * A handler Noura, and the request's row held, so both calls read Noura's user row (`FOR SHARE`,
   * no wait between them) and then queue on the request in the order they start.
   */
  async function requestHeld(id: string) {
    const row = await addUser(t.deps, acme, `Racer${randomUUID().slice(0, 6)}`, 'handler');
    const gate = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from requests where id = ${id} for no key update`.execute(tx),
    );
    return { row, gate };
  }

  const invariant = async (id: string) => {
    const row = await requestRow(id);
    expect(row.requester_id).not.toBe(row.handler_id);
    return row;
  };

  it('ends with one refused when the reassign makes Noura the handler first (the request lock at this caller)', async () => {
    const id = await submit({ open: true });
    const { row, gate } = await requestHeld(id);

    // The reassign reads Noura's row and queues on the request first; the change queues behind it.
    const reassigning = Promise.allSettled([
      reassignRequest(t.deps, gc, id, { handlerId: row.id }),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    const changing = Promise.allSettled([
      changeRequester(t.deps, gc, id, { email: row.email, name: null }),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    const [reassigned] = await reassigning;
    const [changed] = await changing;

    expect(reassigned?.status).toBe('fulfilled');
    expect(changed?.status === 'rejected' && changed.reason).toMatchObject({
      kind: 'invalid',
      errors: [{ field: 'email', code: 'requester_not_eligible' }],
    });
    expect(await invariant(id)).toMatchObject({ handler_id: row.id, requester_id: sara.userId });
  });

  it('ends with one refused when the change makes Noura the requester first', async () => {
    const id = await submit({ open: true });
    const { row, gate } = await requestHeld(id);

    // The change reads Noura's row and queues on the request first; the reassign queues behind it.
    const changing = Promise.allSettled([
      changeRequester(t.deps, gc, id, { email: row.email, name: null }),
    ]);
    await waitForLockWaiters(t.deps.db, 1);
    const reassigning = Promise.allSettled([
      reassignRequest(t.deps, gc, id, { handlerId: row.id }),
    ]);
    await waitForLockWaiters(t.deps.db, 2);
    gate.release();
    await gate.done;
    const [changed] = await changing;
    const [reassigned] = await reassigning;

    expect(changed).toEqual({ status: 'fulfilled', value: undefined });
    expect(reassigned?.status === 'rejected' && reassigned.reason).toMatchObject({
      kind: 'invalid',
      errors: [{ field: 'handlerId', code: 'handler_not_eligible' }],
    });
    expect(await invariant(id)).toMatchObject({
      requester_id: row.id,
      handler_id: acme.handlerOne.id,
    });
  });
});

describe('changeRequester naming the request own handler while that handler is being removed', () => {
  beforeEach(() => emptyBudget(gc));

  const tenantAdminActor = () => actorOf(acme.tenantId, acme.tenantAdmin.id, ['tenant_admin']);

  /** An open request held by a fresh handler. */
  async function openAtNewHandler() {
    const hana = await addUser(t.deps, acme, `Hana${randomUUID().slice(0, 6)}`, 'handler');
    const id = await submit();
    await acceptRequest(t.deps, gc, id, { handlerId: hana.id });
    return { hana, id };
  }

  const expectRefusedEarly = async (
    changing: Promise<PromiseSettledResult<void>[]>,
    first: 'blocked' | 'settled',
  ) => {
    expect(first).toBe('settled');
    const [changed] = await changing;
    expect(changed?.status === 'rejected' && changed.reason).toMatchObject({
      kind: 'invalid',
      code: 'validation_failed',
      errors: [{ field: 'email', code: 'requester_not_eligible' }],
    });
  };

  // Guard: the early refusal before `findOrPrepareRequester` in change-requester.ts, which reads
  // the user row `FOR SHARE` while this call holds the request.
  it('refuses before reading the user row, so a held removeRole never deadlocks', async () => {
    const { hana, id } = await openAtNewHandler();
    // Hana's handler grant, held, so the real removal holds her user row and waits at the grant.
    const grantRow = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('role_grants')
        .select('user_id')
        .where('tenant_id', '=', acme.tenantId)
        .where('user_id', '=', hana.id)
        .where('role', '=', 'handler')
        .forUpdate()
        .execute(),
    );
    const removal = Promise.allSettled([
      removeRole(t.deps, tenantAdminActor(), hana.id, 'handler'),
    ]);
    await waitForLockWaiters(t.deps.db, 1);

    const changing = Promise.allSettled([
      changeRequester(t.deps, gc, id, { email: hana.email.toUpperCase(), name: null }),
    ]);
    const first = await blockedOrSettled(t.deps.db, 2, changing);
    grantRow.release();
    await grantRow.done;
    const [removed] = await removal;

    await expectRefusedEarly(changing, first);
    expect(removed?.status).toBe('fulfilled');
    expect((await requestRow(id)).requester_id).toBe(sara.userId);
  });

  it('refuses before reading the user row, so a held deactivateUser never deadlocks', async () => {
    const { hana, id } = await openAtNewHandler();
    // The GC grant, held: the deactivation holds Hana's row and waits for it, before her requests.
    const gcGrant = await heldOpen(t.deps.db, (tx) =>
      tx
        .selectFrom('role_grants')
        .select('user_id')
        .where('tenant_id', '=', acme.tenantId)
        .where('role', '=', 'gc')
        .forUpdate()
        .execute(),
    );
    const deactivation = Promise.allSettled([deactivateUser(t.deps, tenantAdminActor(), hana.id)]);
    await waitForLockWaiters(t.deps.db, 1);

    const changing = Promise.allSettled([
      changeRequester(t.deps, gc, id, { email: hana.email, name: null }),
    ]);
    const first = await blockedOrSettled(t.deps.db, 2, changing);
    gcGrant.release();
    await gcGrant.done;
    const [deactivated] = await deactivation;

    await expectRefusedEarly(changing, first);
    expect(deactivated?.status).toBe('fulfilled');
  });
});

describe('changeRequester racing the GC handover (users, then requests)', () => {
  /**
   * A tenant of its own, so the real handover touches nobody else's rows. Huda (the GC) handles
   * Layan's open request; an earlier outgoing GC's grant row is held, so the real `appointGc` of
   * Khalid holds both user rows (Huda's, Khalid's) and waits at the grant, before it reaches the
   * requests.
   */
  async function handoverHeldAtTheGrant() {
    const tenant = await makeTenant(t.deps);
    const huda = actorOf(tenant.tenantId, tenant.gc.id, ['gc']);
    const admin = actorOf(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
    const layanRow = await addRequester(t.deps, tenant, 'Layan');
    const layan = actorOf(tenant.tenantId, layanRow.id, ['requester']);
    const khalid = await addRequester(t.deps, tenant, 'Khalid');
    const earlier = await addRequester(t.deps, tenant, 'Zed');
    expect(tenant.gc.id < earlier.id).toBe(true);
    await t.deps.db
      .insertInto('role_grants')
      .values({
        tenant_id: tenant.tenantId,
        user_id: earlier.id,
        role: 'outgoing_gc',
        granted_at: DEMO_INSTANT,
        ends_at: new Date('2026-12-08T07:00:00Z'),
      })
      .execute();
    const { id } = await createRequest(t.deps, layan, {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Lease renewal',
      description: 'The landlord called with revised terms.',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    });
    await acceptRequest(t.deps, huda, id, { handlerId: huda.userId });
    const grant = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from role_grants where user_id = ${earlier.id} and role = 'outgoing_gc' for update`.execute(
        tx,
      ),
    );
    const handover = appointGc(t.deps, admin, khalid.id).then(
      () => null,
      (error: unknown) => error,
    );
    await waitForLockWaiters(t.deps.db, 1);
    return { tenant, huda, layan, khalid, id, grant, handover };
  }

  const requestOf = (id: string) =>
    t.deps.db.selectFrom('requests').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

  // Guard: users before requests in change-requester.ts. The handover holds Khalid's row and
  // waits for Huda's open request; a change that locked the request before reading Khalid's row
  // waits on the handover while the handover waits on it, a circle ending in 40P01.
  it('moves the request of the outgoing GC to the appointee without 40P01: the handover wins, the change is refused', async () => {
    const { huda, khalid, id, grant, handover, layan } = await handoverHeldAtTheGrant();

    const changing = changeRequester(t.deps, huda, id, { email: khalid.email, name: null }).then(
      () => null,
      (error: unknown) => error,
    );
    // The change waits on Khalid's user row, which the handover holds.
    await waitForLockWaiters(t.deps.db, 2);
    grant.release();
    await grant.done;

    const outcome = await changing;
    expect(await handover).toBeNull();
    expect(outcome).not.toMatchObject({ code: '40P01' });
    // The handover gave Khalid the request, so he cannot also be its requester.
    expect(outcome).toMatchObject({
      kind: 'invalid',
      errors: [{ field: 'email', code: 'requester_not_eligible' }],
    });
    expect(await requestOf(id)).toMatchObject({
      requester_id: layan.userId,
      handler_id: khalid.id,
    });
  });
});

describe('changeRequester waiting on the new requester user row', () => {
  beforeEach(() => emptyBudget(gc));

  // Guard: the request lock is taken after the user row (change-requester.ts), so a command that
  // closes the request is not held up by the waiting change, and the change then judges the
  // locked row and answers 409.
  it('answers 409 and writes nothing when the request was rejected while the change waited', async () => {
    const id = await submit();
    const row = await addRequester(t.deps, acme, `Racer${randomUUID().slice(0, 6)}`);
    const gate = await heldOpen(t.deps.db, (tx) =>
      sql`select 1 from users where id = ${row.id} for update`.execute(tx),
    );
    let outcome: unknown;
    let rejecting: Promise<unknown> | undefined;
    let first: 'blocked' | 'settled' | undefined;
    try {
      const changing = changeRequester(t.deps, gc, id, { email: row.email, name: null }).then(
        () => null,
        (error: unknown) => error,
      );
      await waitForLockWaiters(t.deps.db, 1);
      rejecting = rejectRequest(t.deps, gc, id, { reason: 'Out of scope.' });
      first = await blockedOrSettled(t.deps.db, 2, rejecting);
      gate.release();
      await gate.done;
      await rejecting;
      outcome = await changing;
    } finally {
      gate.release();
    }
    expect(first).toBe('settled');
    expect(outcome).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
    expect(await requestRow(id)).toMatchObject({ state: 'rejected', requester_id: sara.userId });
    const events = await t.deps.db
      .selectFrom('audit_events')
      .select('action')
      .where('target_id', '=', id)
      .execute();
    expect(events.map((event) => event.action)).not.toContain('request.requester_changed');
  });
});
