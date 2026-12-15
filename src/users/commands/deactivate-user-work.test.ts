import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import { submitRequest } from '../../../test/support/requests.ts';
import { makeApprovalFixture } from '../../../test/support/section-approval.ts';
import { addUser, makeTenantWithoutSection } from '../../../test/support/tenant.ts';
import { requestPasswordReset } from '../../auth/commands/request-password-reset.ts';
import { resendVerification } from '../../auth/commands/resend-verification.ts';
import { signup } from '../../auth/commands/signup.ts';
import {
  deletePasswordResetOf,
  lockUserStatus,
  replaceInvitation,
  replacePasswordReset,
} from '../../auth/queries.ts';
import { newToken } from '../../auth/verification-token.ts';
import { getOversight } from '../../oversight/get-oversight.ts';
import { acceptRequest } from '../../requests/commands/accept-request.ts';
import { reassignRequest } from '../../requests/commands/reassign-request.ts';
import { clearUserRow, markUserDeactivated } from '../queries.ts';
import { deactivateUser } from './deactivate-user.ts';

const t = useTestDeps();

type Tenant = Awaited<ReturnType<typeof makeTenantWithoutSection>>;
const gcOf = (tn: Tenant) => testActor(tn.tenantId, tn.gc.id, ['gc']);
const itAdminOf = (tn: Tenant) => testActor(tn.tenantId, tn.itAdmin.id, ['it_admin']);

/** Work waiting for a handler: a request of a new requester, accepted by the GC for `handlerId`. */
async function openFor(tn: Tenant, handlerId: string) {
  const { id } = await submitRequest(t.deps, tn, `Req${randomUUID().slice(0, 6)}`);
  await acceptRequest(t.deps, gcOf(tn), id, { handlerId });
  return id;
}

const requestRow = (id: string) =>
  t.deps.db
    .selectFrom('requests')
    .select(['handler_id', 'section_id', 'accepted_at', 'sla_minutes', 'notice_minutes'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const openWorkOf = async (userId: string) =>
  (
    await t.deps.db
      .selectFrom('requests')
      .select('id')
      .where('handler_id', '=', userId)
      .where('state', '=', 'open')
      .execute()
  ).map((r) => r.id);

const noticesOf = (userId: string, kind: 'work_reassigned_to_gc' | 'approval_requested') =>
  t.deps.db
    .selectFrom('notifications')
    .select(['request_id'])
    .where('user_id', '=', userId)
    .where('kind', '=', kind)
    .execute();

const emailsOf = (
  userId: string,
  template: 'work_reassigned_to_gc' | 'reset_password' | 'verify_email',
) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .select(['template', 'link_path'])
    .where('user_id', '=', userId)
    .where('template', '=', template)
    .execute();

const countOf = async (
  table: 'invitations' | 'password_resets' | 'email_verifications',
  id: string,
) =>
  (
    await t.deps.db
      .selectFrom(table)
      .select(sql<number>`count(*)::int`.as('n'))
      .where('user_id', '=', id)
      .executeTakeFirstOrThrow()
  ).n;

const failureOf = (r: PromiseSettledResult<unknown>) =>
  r.status === 'rejected' ? ((r.reason as { code?: string }).code ?? String(r.reason)) : null;

describe('deactivateUser: work, section, and links of a user who finished sign-up', () => {
  it('moves two open requests to the GC with the notice, the email, and the SLA unchanged', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const sara = await addUser(t.deps, tn, 'Sara', 'handler');
    const first = await openFor(tn, sara.id);
    const second = await openFor(tn, sara.id);
    const before = [await requestRow(first), await requestRow(second)];

    await deactivateUser(t.deps, itAdminOf(tn), sara.id);

    const after = [await requestRow(first), await requestRow(second)];
    expect(after).toEqual(before.map((row) => ({ ...row, handler_id: tn.gc.id })));
    expect(before.every((row) => row.handler_id === sara.id && row.sla_minutes !== null)).toBe(
      true,
    );
    expect(await openWorkOf(sara.id)).toEqual([]);
    expect(await noticesOf(tn.gc.id, 'work_reassigned_to_gc')).toEqual([{ request_id: null }]);
    expect(await emailsOf(tn.gc.id, 'work_reassigned_to_gc')).toEqual([
      { template: 'work_reassigned_to_gc', link_path: '/requests' },
    ]);
  });

  it('removes her workload row from the oversight', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const sara = await addUser(t.deps, tn, 'Sara', 'handler');
    await openFor(tn, sara.id);
    const rows = async () =>
      (await getOversight(t.deps, gcOf(tn))).workload.map((row) => row.handler.id);
    expect(await rows()).toEqual([sara.id]);

    await deactivateUser(t.deps, itAdminOf(tn), sara.id);

    expect(await rows()).toEqual([tn.gc.id]);
  });

  it('leaves a section manager out of her section and tells the GC of each waiting approval', async () => {
    const f = await makeApprovalFixture(t.deps);
    const waiting = await f.openAt('contract_review', 'approval', f.omar);
    const other = await f.openAt('contract_review', 'approval', f.omar);

    await deactivateUser(t.deps, f.admin, f.mona.userId);

    const membership = await t.deps.db
      .selectFrom('section_members')
      .select('user_id')
      .where('user_id', '=', f.mona.userId)
      .execute();
    expect(membership).toEqual([]);
    const managers = await t.deps.db
      .selectFrom('section_members')
      .select('user_id')
      .where('section_id', '=', (await f.requestRow(waiting)).section_id)
      .where('is_manager', '=', true)
      .execute();
    expect(managers).toEqual([]);
    expect(
      (await noticesOf(f.gc.userId, 'approval_requested')).map((n) => n.request_id).sort(),
    ).toEqual([waiting, other].sort());
  });

  it('deletes her live invitation and reset link, keeping nothing that opens the account', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const sara = await addUser(t.deps, tn, 'Sara', 'requester');
    const at = t.deps.now();
    const link = () => ({
      tenantId: tn.tenantId,
      userId: sara.id,
      tokenHash: newToken().hash,
      expiresAt: new Date(at.getTime() + 3600_000),
      at,
    });
    await replaceInvitation(t.deps.db, link());
    await replacePasswordReset(t.deps.db, link());
    expect([
      await countOf('invitations', sara.id),
      await countOf('password_resets', sara.id),
    ]).toEqual([1, 1]);

    await deactivateUser(t.deps, itAdminOf(tn), sara.id);

    expect([
      await countOf('invitations', sara.id),
      await countOf('password_resets', sara.id),
    ]).toEqual([0, 0]);
  });
});

describe('deactivateUser racing a reassign to the user (requests are claimed after the user lock, deactivate-user.ts)', () => {
  it('lists the request that landed on her while the deactivation waited for her row', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const hana = await addUser(t.deps, tn, 'Hana', 'handler');
    const carol = await addUser(t.deps, tn, 'Carol', 'handler');
    const hers = await openFor(tn, hana.id);
    const moving = await openFor(tn, carol.id);
    // A stand-in for a reassign of Carol's request to Hana, copying the lock order of
    // `reassign-request.ts`: the request, then Hana's row `FOR SHARE` (eligibility), then the new
    // handler, uncommitted. It does not call that command, so a change to its order is not seen here.
    const reassign = await heldOpen(t.deps.db, async (tx) => {
      await tx
        .selectFrom('requests')
        .select('id')
        .where('id', '=', moving)
        .forNoKeyUpdate()
        .execute();
      await tx.selectFrom('users').select('id').where('id', '=', hana.id).forShare().execute();
      await tx
        .updateTable('requests')
        .set({ handler_id: hana.id })
        .where('id', '=', moving)
        .execute();
    });
    const racing = Promise.allSettled([deactivateUser(t.deps, itAdminOf(tn), hana.id)]);
    const where = await blockedOrSettled(t.deps.db, 1, racing);
    reassign.release();
    await reassign.done;
    const [result] = await racing;

    expect(where).toBe('blocked');
    expect(failureOf(result as PromiseSettledResult<unknown>)).toBeNull();
    // The reassign committed first, so the deactivation read Hana's requests after it and moved both.
    expect(await openWorkOf(hana.id)).toEqual([]);
    expect((await requestRow(hers)).handler_id).toBe(tn.gc.id);
    expect((await requestRow(moving)).handler_id).toBe(tn.gc.id);
  });

  it('smoke: ends without 40P01 and without work left when the GC reassigns to her at the same time (free-running, cannot fail for a missing lock; the held-open test above is the proof)', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const hana = await addUser(t.deps, tn, 'Hana', 'handler');
    const carol = await addUser(t.deps, tn, 'Carol', 'handler');
    await openFor(tn, hana.id);
    const moving = await openFor(tn, carol.id);

    const results = await Promise.allSettled([
      deactivateUser(t.deps, itAdminOf(tn), hana.id),
      reassignRequest(t.deps, gcOf(tn), moving, { handlerId: hana.id }),
    ]);

    expect(failureOf(results[0] as PromiseSettledResult<unknown>)).toBeNull();
    expect(failureOf(results[1] as PromiseSettledResult<unknown>)).not.toBe('40P01');
    expect(await openWorkOf(hana.id)).toEqual([]);
  });
});

describe('links asked for while a deactivation or clearing holds the user row', () => {
  it('requestPasswordReset leaves no reset link for a user deactivated meanwhile (request-password-reset.ts lockUserStatus)', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const lama = await addUser(t.deps, tn, 'Lama', 'requester');
    // A deactivation as it runs: the user row, the status, the links gone, not yet committed.
    const held = await heldOpen(t.deps.db, async (tx) => {
      await lockUserStatus(tx, tn.tenantId, lama.id);
      await markUserDeactivated(tx, tn.tenantId, lama.id, t.deps.now());
      await deletePasswordResetOf(tx, tn.tenantId, lama.id);
    });
    const racing = requestPasswordReset(t.deps, { email: lama.email });
    const where = await blockedOrSettled(
      t.deps.db,
      1,
      racing.catch(() => null),
    );
    held.release();
    await held.done;
    await racing;

    expect(where).toBe('blocked');
    expect(await countOf('password_resets', lama.id)).toBe(0);
    expect(await emailsOf(lama.id, 'reset_password')).toEqual([]);
  });

  it('resendVerification leaves no link and no email for a pending user cleared meanwhile (resend-verification.ts lockUserStatus)', async () => {
    const tn = await makeTenantWithoutSection(t.deps);
    const email = `pending-${randomUUID()}@${tn.domain}`;
    await signup(t.deps, { email, name: 'Noura Pending', locale: 'en' });
    const noura = await t.deps.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    expect(await emailsOf(noura.id, 'verify_email')).toHaveLength(1);
    // A clearing as it runs: the user row, the link gone, the row cleared, not yet committed.
    const held = await heldOpen(t.deps.db, async (tx) => {
      await lockUserStatus(tx, tn.tenantId, noura.id);
      await tx.deleteFrom('email_verifications').where('user_id', '=', noura.id).execute();
      await clearUserRow(tx, tn.tenantId, noura.id, t.deps.now());
    });
    const racing = resendVerification(t.deps, { email });
    const where = await blockedOrSettled(
      t.deps.db,
      1,
      racing.catch(() => null),
    );
    held.release();
    await held.done;
    await racing;

    expect(where).toBe('blocked');
    expect(await countOf('email_verifications', noura.id)).toBe(0);
    expect(await emailsOf(noura.id, 'verify_email')).toHaveLength(1);
  });
});
