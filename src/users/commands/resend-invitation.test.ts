import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { testActor } from '../../../test/support/actors.ts';
import { useTestDeps } from '../../../test/support/deps.ts';
import { blockedOrSettled, heldOpen } from '../../../test/support/lock-waiters.ts';
import { makeTenant } from '../../../test/support/tenant.ts';
import { ACCEPT_PASSWORD, newestInviteToken } from '../../../test/support/tenant-admin-invite.ts';
import { acceptInvite } from '../../auth/commands/accept-invite.ts';
import { login } from '../../auth/commands/login.ts';
import { signup } from '../../auth/commands/signup.ts';
import { hashToken } from '../../auth/verification-token.ts';
import type { Role } from '../../core/permissions.ts';
import { Refusal } from '../../core/refusal.ts';
import { fixedNow } from '../../platform/time/now.ts';
import { createRequest } from '../../requests/commands/create-request.ts';
import { deactivateUser } from './deactivate-user.ts';
import { grantRole } from './grant-role.ts';
import { inviteUser } from './invite-user.ts';
import { resendInvitation } from './resend-invitation.ts';

const t = useTestDeps();
let tenant: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  tenant = await makeTenant(t.deps);
});

const gc = () => testActor(tenant.tenantId, tenant.gc.id, ['gc']);
const itAdmin = () => testActor(tenant.tenantId, tenant.itAdmin.id, ['it_admin']);
const tenantAdmin = () => testActor(tenant.tenantId, tenant.tenantAdmin.id, ['tenant_admin']);
const CALLERS = { gc, it_admin: itAdmin, tenant_admin: tenantAdmin };

const UNKNOWN_ID = '00000000-0000-7000-8000-000000000000';

/** A person the Tenant-Admin invites through `inviteUser`, on or off the tenant's domain. */
async function invite(roles: Role[] = [], { outside = false } = {}) {
  const email = `person-${randomUUID()}@${outside ? `outside-${randomUUID()}.com` : tenant.domain}`;
  const name = `Omar ${randomUUID()}`;
  const id = await inviteUser(t.deps, tenantAdmin(), { email, name, roles });
  return { id, email, name };
}

const tokenOf = (userId: string) => newestInviteToken(t.deps.db, userId);

const accept = (token: string, deps = t.deps) =>
  acceptInvite(deps, { token, name: 'Omar', password: ACCEPT_PASSWORD, locale: 'en' });

/** The refusal a run ends in; null when it succeeds. */
const outcome = (run: Promise<unknown>) =>
  run.then(
    () => null,
    (e: unknown) => e,
  );

async function refusal(run: Promise<unknown>) {
  const error = await outcome(run);
  expect(error).toBeInstanceOf(Refusal);
  return error as Refusal;
}

const invitationsOf = async (userId: string) =>
  (
    await t.deps.db
      .selectFrom('invitations')
      .select(['token_hash', 'expires_at'])
      .where('user_id', '=', userId)
      .execute()
  ).map((row) => ({ hash: row.token_hash.toString('hex'), expiresAt: row.expires_at }));

const emailsOf = (userId: string) =>
  t.deps.db
    .selectFrom('outbox_emails')
    .selectAll()
    .where('user_id', '=', userId)
    .orderBy('id')
    .execute();

const pendingInvitesOf = async (userId: string) =>
  (await emailsOf(userId)).filter((e) => e.template === 'user_invited' && e.status === 'pending');

const eventsOf = (userId: string) =>
  t.deps.db
    .selectFrom('audit_events')
    .selectAll()
    .where('target_id', '=', userId)
    .orderBy('id')
    .execute();

const invitedEventsOf = async (userId: string) =>
  (await eventsOf(userId)).filter((e) => e.action === 'user.invited');

/** Everything a resend may write about a person. */
const writtenOf = async (userId: string) => ({
  invitations: await invitationsOf(userId),
  emails: await emailsOf(userId),
  events: await eventsOf(userId),
});

const rowOf = async (userId: string) => ({
  user: await t.deps.db
    .selectFrom('users')
    .selectAll()
    .where('id', '=', userId)
    .executeTakeFirstOrThrow(),
  grants: await t.deps.db
    .selectFrom('role_grants')
    .select(['role', 'granted_by', 'granted_at'])
    .where('user_id', '=', userId)
    .orderBy('role')
    .execute(),
});

describe('resendInvitation', () => {
  it('gives an expired invitation a new link, which completes the account (issue #113)', async () => {
    const person = await invite([], { outside: true });
    const first = await tokenOf(person.id);
    const later = { ...t.deps, now: fixedNow(new Date('2026-11-17T07:00:00Z')) };
    expect(await refusal(accept(first, later))).toMatchObject({ code: 'token_invalid' });
    expect(
      await refusal(inviteUser(later, itAdmin(), { email: person.email, name: 'Omar', roles: [] })),
    ).toMatchObject({ code: 'email_taken' });

    await resendInvitation(later, itAdmin(), person.id);

    const invitations = await invitationsOf(person.id);
    expect(invitations.map((i) => i.expiresAt)).toEqual([new Date('2026-11-24T07:00:00.000Z')]);
    expect(await refusal(accept(first, later))).toMatchObject({ code: 'token_invalid' });
    await accept(await tokenOf(person.id), later);
    const session = await login(later, {
      email: person.email,
      password: ACCEPT_PASSWORD,
      ip: '203.0.113.7',
    });
    expect(session.userId).toBe(person.id);
  });

  it('queues one email and writes user.invited again, leaving the account as it was', async () => {
    const person = await invite([], { outside: true });
    const before = await rowOf(person.id);
    expect(before.grants).toHaveLength(1);

    await resendInvitation(t.deps, itAdmin(), person.id);

    expect(await pendingInvitesOf(person.id)).toHaveLength(1);
    const events = await invitedEventsOf(person.id);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      actor_id: tenant.itAdmin.id,
      target_type: 'user',
      target_id: person.id,
      at: new Date('2026-11-08T07:00:00Z'),
    });
    expect(events[1]?.data).toStrictEqual({
      userId: person.id,
      roles: ['requester'],
      outsideDomains: true,
    });
    expect(await rowOf(person.id)).toEqual(before);
    const written = JSON.stringify([await emailsOf(person.id), events]);
    expect(written).not.toContain(person.email);
    expect(written).not.toContain(person.name);
  });

  it.each([
    ['gc', ['requester'], false, 'sent'],
    ['gc', ['handler'], false, 'sent'],
    ['gc', ['requester'], true, 'forbidden'],
    ['gc', ['it_admin'], false, 'forbidden'],
    ['gc', ['handler', 'it_admin'], false, 'forbidden'],
    ['it_admin', ['requester'], false, 'sent'],
    ['it_admin', ['requester'], true, 'sent'],
    ['it_admin', ['handler'], false, 'forbidden'],
    ['tenant_admin', ['it_admin'], false, 'sent'],
    ['tenant_admin', ['handler'], true, 'sent'],
  ] as const)(
    '%s for a person holding %j, outside domains %s: %s (guard: canInvite in resend-invitation.ts)',
    async (caller, roles, outside, result) => {
      const person = await invite([...roles], { outside });
      const before = await writtenOf(person.id);

      const error = await outcome(resendInvitation(t.deps, CALLERS[caller](), person.id));

      if (result === 'sent') {
        expect(error).toBeNull();
        expect((await invitationsOf(person.id))[0]?.hash).not.toBe(before.invitations[0]?.hash);
        expect(await invitedEventsOf(person.id)).toHaveLength(2);
      } else {
        expect(error).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
        expect(await writtenOf(person.id)).toEqual(before);
      }
    },
  );

  it.each(['requester', 'handler', 'section_manager', 'outgoing_gc'] as const)(
    'is 403 for %s, who may invite nobody, whether or not the user exists (guard: canInviteSomeone in resend-invitation.ts)',
    async (role) => {
      const person = await invite();
      const before = await writtenOf(person.id);
      const caller = testActor(tenant.tenantId, tenant.handlerOne.id, [role]);

      const invited = await refusal(resendInvitation(t.deps, caller, person.id));
      const unknown = await refusal(resendInvitation(t.deps, caller, UNKNOWN_ID));

      expect(invited).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
      expect(unknown).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
      expect(await writtenOf(person.id)).toEqual(before);
    },
  );

  it("is 404 for an unknown ID and for another tenant's person, whose link still works", async () => {
    const other = await makeTenant(t.deps);
    const theirs = await inviteUser(
      t.deps,
      testActor(other.tenantId, other.tenantAdmin.id, ['tenant_admin']),
      { email: `theirs-${randomUUID()}@${other.domain}`, name: 'Nada', roles: [] },
    );
    const before = await writtenOf(theirs);

    const unknown = await refusal(resendInvitation(t.deps, tenantAdmin(), UNKNOWN_ID));
    const foreign = await refusal(resendInvitation(t.deps, tenantAdmin(), theirs));

    expect(unknown).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect(foreign).toMatchObject({ kind: 'not_found', code: 'not_found' });
    expect(await writtenOf(theirs)).toEqual(before);
    await accept(await tokenOf(theirs));
  });

  /** One way, through real commands, to each state that is not `invited`. */
  const notInvited: [string, string, () => Promise<string>][] = [
    [
      'who accepted the link',
      'active',
      async () => {
        const person = await invite();
        await accept(await tokenOf(person.id));
        return person.id;
      },
    ],
    [
      'made by a request logged for them',
      'prepared',
      async () => {
        const email = `prepared-${randomUUID()}@${tenant.domain}`;
        await createRequest(t.deps, gc(), {
          serviceType: 'legal_opinion',
          priority: 'normal',
          urgentReason: null,
          subject: 'Logged by phone',
          description: 'A request logged for a person with no account.',
          attachmentIds: [],
          onBehalfOf: { email, name: 'Prepared Person', channel: 'call' },
          acceptNow: null,
        });
        const user = await t.deps.db
          .selectFrom('users')
          .select('id')
          .where('email', '=', email)
          .executeTakeFirstOrThrow();
        return user.id;
      },
    ],
    [
      'who signed up instead',
      'pending_verification',
      async () => {
        const person = await invite();
        await signup(t.deps, { email: person.email, name: 'Signed Up', locale: 'en' });
        return person.id;
      },
    ],
    [
      'deactivated after accepting',
      'deactivated',
      async () => {
        const person = await invite();
        await accept(await tokenOf(person.id));
        await deactivateUser(t.deps, itAdmin(), person.id);
        return person.id;
      },
    ],
    [
      'cleared by a deactivation while invited',
      'deactivated',
      async () => {
        const person = await invite();
        await deactivateUser(t.deps, itAdmin(), person.id);
        return person.id;
      },
    ],
  ];

  it.each(notInvited)(
    'is 409 invalid_transition for a person %s, writing nothing (guard: the invited check in resend-invitation.ts)',
    async (_name, status, make) => {
      const userId = await make();
      expect((await rowOf(userId)).user.status).toBe(status);
      const before = await writtenOf(userId);

      const refused = await refusal(resendInvitation(t.deps, tenantAdmin(), userId));

      expect(refused).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
      expect(await writtenOf(userId)).toEqual(before);
    },
  );

  it('is 409 before the second 403: the IT-Admin on an active handler', async () => {
    const person = await invite(['handler']);
    await accept(await tokenOf(person.id));

    const refused = await refusal(resendInvitation(t.deps, itAdmin(), person.id));

    expect(refused).toMatchObject({ kind: 'conflict', code: 'invalid_transition' });
  });

  it('is judged by the roles the person holds now, not by those invited with', async () => {
    const person = await invite();
    await grantRole(t.deps, tenantAdmin(), person.id, 'handler');
    const before = await writtenOf(person.id);

    const refused = await refusal(resendInvitation(t.deps, itAdmin(), person.id));
    expect(refused).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
    expect(await writtenOf(person.id)).toEqual(before);

    await resendInvitation(t.deps, tenantAdmin(), person.id);

    expect((await invitedEventsOf(person.id))[1]?.data).toStrictEqual({
      userId: person.id,
      roles: ['requester', 'handler'],
      outsideDomains: false,
    });
  });

  it('tells the GC nothing, since no role is given', async () => {
    const heard = async () =>
      [
        (
          await t.deps.db
            .selectFrom('notifications')
            .select('id')
            .where('user_id', '=', tenant.gc.id)
            .where('kind', '=', 'role_granted_by_other')
            .execute()
        ).length,
        (await emailsOf(tenant.gc.id)).filter((e) => e.template === 'role_granted_by_other').length,
      ] as const;
    const person = await invite(['handler']);
    const before = await heard();
    expect(before[0]).toBeGreaterThan(0);
    expect(before[1]).toBeGreaterThan(0);

    await resendInvitation(t.deps, tenantAdmin(), person.id);

    expect(await heard()).toEqual(before);
  });

  describe('at the same moment as another command', () => {
    /** Holds the person's invitation row, so the first side waits on it holding the user row. */
    const holdInvitation = (userId: string) =>
      heldOpen(t.deps.db, (tx) =>
        tx
          .selectFrom('invitations')
          .select('user_id')
          .where('user_id', '=', userId)
          .forUpdate()
          .execute(),
      );

    /** Starts both, each seen waiting before the next step, then lets the first one through. */
    async function race(
      holder: Awaited<ReturnType<typeof heldOpen>>,
      first: () => Promise<unknown>,
      second: () => Promise<unknown>,
    ) {
      const one = outcome(first());
      expect(await blockedOrSettled(t.deps.db, 1, one)).toBe('blocked');
      const two = outcome(second());
      expect(await blockedOrSettled(t.deps.db, 2, two)).toBe('blocked');
      holder.release();
      await holder.done;
      return [await one, await two];
    }

    it('accept first: the accept succeeds and the resend is 409 (guard: lockInvitedAccount in resend-invitation.ts)', async () => {
      const person = await invite();
      const token = await tokenOf(person.id);

      const [accepted, resent] = await race(
        await holdInvitation(person.id),
        () => accept(token),
        () => resendInvitation(t.deps, itAdmin(), person.id),
      );

      expect(accepted).toBeNull();
      expect(resent).toMatchObject({ code: 'invalid_transition' });
      expect(await invitationsOf(person.id)).toEqual([]);
      expect(await invitedEventsOf(person.id)).toHaveLength(1);
    });

    it('resend first: the accept of the old link is token_invalid and the new link works', async () => {
      const person = await invite();
      const token = await tokenOf(person.id);

      const [resent, accepted] = await race(
        await holdInvitation(person.id),
        () => resendInvitation(t.deps, itAdmin(), person.id),
        () => accept(token),
      );

      expect(resent).toBeNull();
      expect(accepted).toMatchObject({ code: 'token_invalid' });
      await accept(await tokenOf(person.id));
    });

    it('deactivate first: the resend is 409 and the erased account gets no link and no email (guard: lockInvitedAccount in resend-invitation.ts)', async () => {
      const person = await invite();

      const [deactivated, resent] = await race(
        await holdInvitation(person.id),
        () => deactivateUser(t.deps, itAdmin(), person.id),
        () => resendInvitation(t.deps, itAdmin(), person.id),
      );

      expect(deactivated).toBeNull();
      expect(resent).toMatchObject({ code: 'invalid_transition' });
      expect(await invitationsOf(person.id)).toEqual([]);
      expect(await emailsOf(person.id)).toEqual([]);
      expect(await invitedEventsOf(person.id)).toHaveLength(1);
    });

    it('resend first: the deactivation clears the new link and the new email too', async () => {
      const person = await invite();
      // The deactivation deletes the resend's email and link before the test can read them, so
      // the owner adds triggers that keep the queued link and the hash of the deleted one.
      await sql`create table queued_links (link_path text)`.execute(t.ownerDb);
      await sql`
        create function keep_queued_link() returns trigger language plpgsql as
        $$ begin insert into queued_links values (new.link_path); return new; end $$`.execute(
        t.ownerDb,
      );
      await sql`
        create trigger keep_queued_link after insert on outbox_emails for each row
        when (new.user_id = ${sql.lit(person.id)}) execute function keep_queued_link()`.execute(
        t.ownerDb,
      );

      await sql`create table killed_links (token_hash bytea)`.execute(t.ownerDb);
      await sql`
        create function keep_killed_link() returns trigger language plpgsql as
        $$ begin insert into killed_links values (old.token_hash); return old; end $$`.execute(
        t.ownerDb,
      );
      await sql`
        create trigger keep_killed_link after delete on invitations for each row
        when (old.user_id = ${sql.lit(person.id)}) execute function keep_killed_link()`.execute(
        t.ownerDb,
      );

      const results = await race(
        await holdInvitation(person.id),
        () => resendInvitation(t.deps, itAdmin(), person.id),
        () => deactivateUser(t.deps, itAdmin(), person.id),
      );

      expect(results).toEqual([null, null]);
      expect((await rowOf(person.id)).user.erased_at).not.toBeNull();
      expect(await invitationsOf(person.id)).toEqual([]);
      expect(await pendingInvitesOf(person.id)).toEqual([]);
      const { rows } = await sql<{ link_path: string }>`select link_path from queued_links`.execute(
        t.ownerDb,
      );
      expect(rows).toHaveLength(1);
      const token = new URL(rows[0]?.link_path ?? '', 'http://x').searchParams.get('token') ?? '';
      expect(await refusal(accept(token))).toMatchObject({ code: 'token_invalid' });
      // The link the deactivation killed is the one the resend made.
      const killed = await sql<{ token_hash: Buffer }>`select token_hash from killed_links`.execute(
        t.ownerDb,
      );
      expect(killed.rows.map((row) => row.token_hash.toString('hex'))).toEqual([
        hashToken(token).toString('hex'),
      ]);
    });

    it('two resends: both succeed, and one link and one email are left (guard: cancelPendingInviteEmails in resend-invitation.ts)', async () => {
      const person = await invite();

      const results = await race(
        await holdInvitation(person.id),
        () => resendInvitation(t.deps, itAdmin(), person.id),
        () => resendInvitation(t.deps, tenantAdmin(), person.id),
      );

      expect(results).toEqual([null, null]);
      expect(await invitationsOf(person.id)).toHaveLength(1);
      expect(await pendingInvitesOf(person.id)).toHaveLength(1);
      expect(await invitedEventsOf(person.id)).toHaveLength(3);
      await accept(await tokenOf(person.id));
    });

    it('a role granted while the GC resends is seen, and the old link still works (guard: the roles read after the lock in resend-invitation.ts)', async () => {
      const person = await invite();
      const token = await tokenOf(person.id);
      // Holding the Tenant-Admin's row makes the grant wait on its `granted_by` key while it
      // holds the invited person's row.
      const holder = await heldOpen(t.deps.db, (tx) =>
        tx
          .selectFrom('users')
          .select('id')
          .where('id', '=', tenant.tenantAdmin.id)
          .forUpdate()
          .execute(),
      );

      const [granted, resent] = await race(
        holder,
        () => grantRole(t.deps, tenantAdmin(), person.id, 'it_admin'),
        () => resendInvitation(t.deps, gc(), person.id),
      );

      expect(granted).toBeNull();
      expect(resent).toMatchObject({ kind: 'forbidden', code: 'forbidden' });
      await accept(token);
    });
  });
});
