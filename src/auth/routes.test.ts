import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import { addActiveOperator, operatorFailureCount } from '../../test/support/operators.ts';
import {
  addRequester,
  addUser,
  makeTenant,
  TEST_PASSWORD,
  testPasswordHashOf,
} from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';
import { issueInvitation, prepareRequester } from './commands/prepare-requester.ts';
import { activatePendingUser, insertPendingRequester } from './queries.ts';

// A clock the session tests move; every test starts at the demo instant.
let current = DEMO_INSTANT;
const t = useTestDeps({ now: () => current });
const minutesLater = (minutes: number) => new Date(DEMO_INSTANT.getTime() + minutes * 60_000);
let app: ReturnType<typeof buildApp>;
let tenant: Awaited<ReturnType<typeof makeTenant>>;
let domain: string;
const PASSWORD = TEST_PASSWORD;
let pendingEmail: string;

beforeAll(async () => {
  app = buildApp(t.deps);
  tenant = await makeTenant(t.deps, { domain: `routes-${randomUUID()}.sa` });
  domain = tenant.domain;

  pendingEmail = `pending-${randomUUID()}@${domain}`;
  await t.deps.db
    .insertInto('users')
    .values({
      tenant_id: tenant.tenantId,
      email: pendingEmail,
      name: 'Pending',
      status: 'pending_verification',
      created_at: DEMO_INSTANT,
    })
    .execute();
});
beforeEach(() => {
  current = DEMO_INSTANT;
});
afterAll(() => app.close());

// Every state-changing call carries the frontend's Origin, as a browser on that page would.
const post = (url: string, payload: object) =>
  app.inject({
    method: 'POST',
    url: `/api${url}`,
    payload,
    headers: { origin: t.deps.config.APP_BASE_URL },
  });
const signupBody = (email: string) => ({ email, name: 'Sara', locale: 'ar' });

describe('POST /auth/signup', () => {
  it('answers 202 with no body for a new address', async () => {
    const res = await post('/auth/signup', signupBody(`new-${randomUUID()}@${domain}`));

    expect(res.statusCode).toBe(202);
    assertMatchesContract('signup', res);
  });

  it('answers the same 202 for an address that is still pending, and for one that is active', async () => {
    const email = `twice-${randomUUID()}@${domain}`;
    await post('/auth/signup', signupBody(email));

    const pending = await post('/auth/signup', signupBody(email));
    const active = await post('/auth/signup', signupBody(tenant.gc.email));

    expect(pending.statusCode).toBe(202);
    expect(active.statusCode).toBe(202);
    assertMatchesContract('signup', pending);
    assertMatchesContract('signup', active);
  });

  it('refuses a body that carries a password, since sign-up sets none', async () => {
    const res = await post('/auth/signup', {
      ...signupBody(`pw-${randomUUID()}@${domain}`),
      password: 'correct-horse-battery',
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'password', code: 'unknown_field' }]);
    assertMatchesContract('signup', res);
  });

  it('answers 422 domain_not_registered on email for gmail.com', async () => {
    const res = await post('/auth/signup', signupBody(`sara-${randomUUID()}@gmail.com`));

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      code: 'validation_failed',
      errors: [{ field: 'email', code: 'domain_not_registered' }],
    });
    assertMatchesContract('signup', res);
  });
});

describe('POST /auth/verify-email', () => {
  it('answers 204 with no body for a working link', async () => {
    const email = `verify-${randomUUID()}@${domain}`;
    await post('/auth/signup', signupBody(email));
    const { link_path } = await t.deps.db
      .selectFrom('outbox_emails as e')
      .innerJoin('users as u', (join) =>
        join.onRef('u.tenant_id', '=', 'e.tenant_id').onRef('u.id', '=', 'e.user_id'),
      )
      .select('e.link_path')
      .where('u.email', '=', email)
      .executeTakeFirstOrThrow();
    const token = new URL(link_path ?? '', 'http://x').searchParams.get('token');

    const res = await post('/auth/verify-email', { token, password: PASSWORD });

    expect(res.statusCode).toBe(204);
    assertMatchesContract('verifyEmail', res);
    expect((await logIn(email)).statusCode).toBe(200);
  });

  it('answers 422 password_too_common on password and keeps the link usable', async () => {
    const email = `common-${randomUUID()}@${domain}`;
    await post('/auth/signup', signupBody(email));
    const { link_path } = await t.deps.db
      .selectFrom('outbox_emails as e')
      .innerJoin('users as u', (join) =>
        join.onRef('u.tenant_id', '=', 'e.tenant_id').onRef('u.id', '=', 'e.user_id'),
      )
      .select('e.link_path')
      .where('u.email', '=', email)
      .executeTakeFirstOrThrow();
    const token = new URL(link_path ?? '', 'http://x').searchParams.get('token');

    const res = await post('/auth/verify-email', { token, password: 'qwerty123456' });

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'password', code: 'password_too_common' }]);
    assertMatchesContract('verifyEmail', res);
    expect((await post('/auth/verify-email', { token, password: PASSWORD })).statusCode).toBe(204);
  });

  it('answers 400 token_invalid for an unknown token', async () => {
    const res = await post('/auth/verify-email', { token: 'never-issued', password: PASSWORD });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('token_invalid');
    assertMatchesContract('verifyEmail', res);
  });
});

describe('POST /auth/accept-invite', () => {
  /** A prepared account with its live invitation, as a logging leaves one. */
  async function preparedWithToken() {
    const email = `invitee-${randomUUID()}@${domain}`;
    const token = await t.deps.db.transaction().execute(async (tx) => {
      const userId = await prepareRequester(
        { db: tx, now: t.deps.now },
        {
          tenantId: tenant.tenantId,
          email,
          name: 'Khalid',
        },
      );
      if (!userId) throw new Error('account not prepared');
      return issueInvitation({ db: tx, now: t.deps.now }, { tenantId: tenant.tenantId, userId });
    });
    if (!token) throw new Error('invitation not issued');
    return { email, token };
  }
  const body = (token: string, overrides: object = {}) => ({
    token,
    name: 'Khalid Hassan',
    password: PASSWORD,
    locale: 'en',
    ...overrides,
  });

  it('answers 204 with no body, opens no session, and then the person can log in', async () => {
    const { email, token } = await preparedWithToken();

    const res = await post('/auth/accept-invite', body(token));

    expect(res.statusCode).toBe(204);
    expect(res.headers['set-cookie']).toBeUndefined();
    assertMatchesContract('acceptInvite', res);
    expect((await logIn(email)).statusCode).toBe(200);
  });

  it('answers 400 token_invalid for an unknown token and for a used one', async () => {
    const { token } = await preparedWithToken();
    await post('/auth/accept-invite', body(token));

    for (const bad of ['never-issued', token]) {
      const res = await post('/auth/accept-invite', body(bad));

      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('token_invalid');
      assertMatchesContract('acceptInvite', res);
    }
  });

  it('answers 422 password_too_common on password and keeps the link usable', async () => {
    const { token } = await preparedWithToken();

    const res = await post('/auth/accept-invite', body(token, { password: 'Qwerty123456' }));

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'password', code: 'password_too_common' }]);
    assertMatchesContract('acceptInvite', res);
    expect((await post('/auth/accept-invite', body(token))).statusCode).toBe(204);
  });
});

describe('POST /auth/resend-verification', () => {
  it('answers 202 with no body for an address with no account', async () => {
    const res = await post('/auth/resend-verification', {
      email: `none-${randomUUID()}@${domain}`,
    });

    expect(res.statusCode).toBe(202);
    assertMatchesContract('resendVerification', res);
  });

  it('answers the fourth call within an hour with 429 too_many_attempts and Retry-After', async () => {
    const email = `limited-${randomUUID()}@${domain}`;
    for (let call = 0; call < 3; call++) await post('/auth/resend-verification', { email });

    const res = await post('/auth/resend-verification', { email });

    expect(res.statusCode).toBe(429);
    expect(res.json().code).toBe('too_many_attempts');
    expect(res.headers['retry-after']).toBe('3600');
    assertMatchesContract('resendVerification', res);
  });

  it('answers 422 for a body that is not an email', async () => {
    const res = await post('/auth/resend-verification', { email: 'not-an-email' });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('resendVerification', res);
  });
});

// The `date` header is the server's wall clock to the second, so two replies a moment apart can
// differ in it without revealing anything. Every other header and the body must still match.
const withoutDate = (res: { headers: Record<string, unknown>; body: string }) => {
  const { date: _date, ...headers } = res.headers;
  return { headers, body: res.body };
};

describe('POST /auth/password-reset/request', () => {
  const resetFor = (email: string) => post('/auth/password-reset/request', { email });

  it('answers a registered and an unknown email identically (FR-8.2)', async () => {
    const registered = await resetFor(tenant.gc.email);
    const unknown = await resetFor(`none-${randomUUID()}@${domain}`);

    expect(registered.statusCode).toBe(202);
    expect(withoutDate(unknown)).toEqual(withoutDate(registered));
    assertMatchesContract('requestPasswordReset', registered);
  });

  it('answers identically when the date header changes between the two replies', async () => {
    const registered = await resetFor(tenant.gc.email);
    await sleep(1100);
    const unknown = await resetFor(`none-${randomUUID()}@${domain}`);

    expect(registered.headers.date).not.toBe(unknown.headers.date);
    expect(withoutDate(unknown)).toEqual(withoutDate(registered));
  });

  it('answers the fourth call within an hour with 429 too_many_attempts and Retry-After', async () => {
    const email = `limited-${randomUUID()}@${domain}`;
    for (let call = 0; call < 3; call++) await resetFor(email);

    const res = await resetFor(email);

    expect(res.statusCode).toBe(429);
    expect(res.json().code).toBe('too_many_attempts');
    expect(res.headers['retry-after']).toBe('3600');
    assertMatchesContract('requestPasswordReset', res);
  });

  it('answers 422 for a body that is not an email', async () => {
    const res = await resetFor('not-an-email');

    expect(res.statusCode).toBe(422);
    assertMatchesContract('requestPasswordReset', res);
  });
});

describe('POST /auth/password-reset/confirm', () => {
  /** A new active user who asked for a reset, with the token from their email. */
  async function askedForReset() {
    const user = await addRequester(t.deps, tenant, `R${randomUUID().slice(0, 8)}`);
    await post('/auth/password-reset/request', { email: user.email });
    const { link_path } = await t.deps.db
      .selectFrom('outbox_emails')
      .select('link_path')
      .where('user_id', '=', user.id)
      .where('template', '=', 'reset_password')
      .executeTakeFirstOrThrow();
    const token = new URL(link_path ?? '', 'http://x').searchParams.get('token');
    return { ...user, token };
  }
  const NEW_PASSWORD = 'another-long-passphrase';

  it('answers 204 with no body, and a session opened before the reset is 401 after it', async () => {
    const user = await askedForReset();
    const cookie = sessionCookieOf(await logIn(user.email));
    expect((await getMe(cookie)).statusCode).toBe(200);

    const res = await post('/auth/password-reset/confirm', {
      token: user.token,
      password: NEW_PASSWORD,
    });

    expect(res.statusCode).toBe(204);
    assertMatchesContract('confirmPasswordReset', res);
    expect((await getMe(cookie)).statusCode).toBe(401);
    expect((await logIn(user.email, NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('answers 400 token_invalid the second time', async () => {
    const user = await askedForReset();
    await post('/auth/password-reset/confirm', { token: user.token, password: NEW_PASSWORD });

    const res = await post('/auth/password-reset/confirm', {
      token: user.token,
      password: NEW_PASSWORD,
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('token_invalid');
    assertMatchesContract('confirmPasswordReset', res);
  });

  it('answers 422 password_too_common and keeps the link usable', async () => {
    const user = await askedForReset();

    const res = await post('/auth/password-reset/confirm', {
      token: user.token,
      password: 'qwerty123456',
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'password', code: 'password_too_common' }]);
    assertMatchesContract('confirmPasswordReset', res);
    const retry = await post('/auth/password-reset/confirm', {
      token: user.token,
      password: NEW_PASSWORD,
    });
    expect(retry.statusCode).toBe(204);
  });

  it('answers 422 for a password shorter than 12 characters', async () => {
    const user = await askedForReset();

    const res = await post('/auth/password-reset/confirm', {
      token: user.token,
      password: 'short',
    });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('confirmPasswordReset', res);
  });
});

/** The session cookie a response set, as `name=value` ready to send back. */
function sessionCookieOf(res: { cookies: { name: string; value: string }[] }) {
  const cookie = res.cookies.find((c) => c.name === 'watheeq_session');
  if (!cookie) throw new Error('No session cookie was set');
  return `watheeq_session=${cookie.value}`;
}
const logIn = async (email: string, password = PASSWORD) =>
  post('/auth/login', { email, password });
const getMe = (cookie?: string) =>
  app.inject({ method: 'GET', url: '/api/me', headers: cookie ? { cookie } : {} });

describe('POST /auth/login', () => {
  it("answers 200 with the GC's Me and sets the session cookie", async () => {
    const res = await logIn(tenant.gc.email);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      user: { id: tenant.gc.id, email: tenant.gc.email },
      tenant: { id: tenant.tenantId },
      roles: ['gc'],
    });
    assertMatchesContract('login', res);
    expect(res.cookies).toEqual([
      expect.objectContaining({
        name: 'watheeq_session',
        path: '/api',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        maxAge: 12 * 60 * 60,
      }),
    ]);
  });

  it('answers 401 invalid_credentials for a wrong password, and sets no cookie', async () => {
    const res = await logIn(tenant.gc.email, 'wrong-password-here');

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'invalid_credentials' });
    expect(res.cookies).toEqual([]);
    assertMatchesContract('login', res);
  });

  it('answers 401 invalid_credentials for an unverified account, which has no password', async () => {
    const res = await logIn(pendingEmail);

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'invalid_credentials' });
    expect(res.cookies).toEqual([]);
    assertMatchesContract('login', res);
  });

  it("refuses an operator's email and password exactly as an unknown account", async () => {
    const operator = await addActiveOperator(t.deps, {
      at: DEMO_INSTANT,
      email: `operator-${randomUUID()}@${domain}`,
    });
    const countSessions = async () =>
      Number(
        (
          await t.deps.db
            .selectFrom('sessions')
            .select((eb) => eb.fn.countAll().as('n'))
            .executeTakeFirstOrThrow()
        ).n,
      );
    const sessionsBefore = await countSessions();
    const operatorFailuresBefore = await operatorFailureCount(t.deps.db);

    const asOperator = await logIn(operator.email);
    const asUnknown = await logIn(`nobody-${randomUUID()}@${domain}`);

    expect(asOperator.statusCode).toBe(401);
    expect(asOperator.statusCode).toBe(asUnknown.statusCode);
    expect(asOperator.json()).toEqual(asUnknown.json());
    expect(asOperator.json()).toMatchObject({ code: 'invalid_credentials' });
    expect(asOperator.cookies).toEqual([]);
    assertMatchesContract('login', asOperator);
    expect(await countSessions()).toBe(sessionsBefore);
    expect(await operatorFailureCount(t.deps.db)).toBe(operatorFailuresBefore);
    const failures = await t.deps.db
      .selectFrom('login_failures')
      .select('email')
      .where('email', '=', operator.email)
      .execute();
    expect(failures).toHaveLength(1);
  });

  it('answers 422 validation_failed for a body without a password', async () => {
    const res = await post('/auth/login', { email: tenant.gc.email });

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      code: 'validation_failed',
      errors: [{ field: 'password', code: 'required' }],
    });
    assertMatchesContract('login', res);
  });
});

describe('POST /auth/login lockout', () => {
  it('answers 429 with Retry-After on the sixth attempt, even with the right password', async () => {
    // A user of its own, so the lockout touches no other test; an email nobody holds would have
    // no right password, and would run the full-cost dummy hash on each attempt.
    const { email } = await addUser(t.deps, tenant, `locked-${randomUUID()}`, 'handler');
    for (let n = 0; n < 5; n++) await logIn(email, 'wrong-password-here');

    const res = await logIn(email);

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('900');
    expect(res.json()).toMatchObject({ code: 'too_many_attempts' });
    assertMatchesContract('login', res);
  });
});

describe('GET /me', () => {
  it.each([
    ['the GC', () => tenant.gc, ['gc']],
    ['a handler', () => tenant.handlerOne, ['handler']],
  ])('answers 200 with the Me of %s', async (_, user, roles) => {
    const cookie = sessionCookieOf(await logIn(user().email));

    const res = await getMe(cookie);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ user: { id: user().id }, roles });
    assertMatchesContract('getMe', res);
  });

  it('answers 401 unauthenticated with no cookie', async () => {
    const res = await getMe();

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'unauthenticated' });
    assertMatchesContract('getMe', res);
  });

  it('answers 401 at minute 31 idle', async () => {
    const cookie = sessionCookieOf(await logIn(tenant.gc.email));
    current = minutesLater(31);

    const res = await getMe(cookie);

    expect(res.statusCode).toBe(401);
    assertMatchesContract('getMe', res);
  });

  it('stays logged in while used, past 30 minutes from login', async () => {
    const cookie = sessionCookieOf(await logIn(tenant.gc.email));

    current = minutesLater(29);
    expect((await getMe(cookie)).statusCode).toBe(200);
    current = minutesLater(58);
    expect((await getMe(cookie)).statusCode).toBe(200);
  });
});

describe('PATCH /me', () => {
  const patch = (cookie: string, payload: object) =>
    app.inject({
      method: 'PATCH',
      url: '/api/me',
      payload,
      headers: { origin: t.deps.config.APP_BASE_URL, cookie },
    });
  const nameOf = async (id: string) =>
    await t.deps.db
      .selectFrom('users')
      .select(['name', 'locale'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

  async function activeRequester() {
    const email = `req-${randomUUID()}@${domain}`;
    const id = await insertPendingRequester(
      t.deps.db,
      tenant.tenantId,
      { email, name: 'Req', locale: 'ar' },
      DEMO_INSTANT,
    );
    if (!id) throw new Error('requester not created');
    await activatePendingUser(t.deps.db, tenant.tenantId, id, await testPasswordHashOf());
    return { id, email };
  }

  it('changes the requester own name and locale, and answers with their Me', async () => {
    const requester = await activeRequester();
    const bystander = await activeRequester();
    const cookie = sessionCookieOf(await logIn(requester.email));

    const res = await patch(cookie, { name: 'Sara Al-Qahtani', locale: 'en' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      user: { id: requester.id, name: 'Sara Al-Qahtani', locale: 'en' },
      roles: ['requester'],
    });
    assertMatchesContract('updateMe', res);
    expect(await nameOf(requester.id)).toEqual({ name: 'Sara Al-Qahtani', locale: 'en' });
    expect(await nameOf(bystander.id)).toEqual({ name: 'Req', locale: 'ar' });
    const again = await getMe(cookie);
    expect(again.json().user.name).toBe('Sara Al-Qahtani');
    assertMatchesContract('getMe', again);
  });

  const rowOf = async (id: string) =>
    await t.deps.db
      .selectFrom('users')
      .select(['name', 'locale', 'time_zone'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

  it('saves the zone, and every Me answer shows it', async () => {
    const requester = await activeRequester();
    const bystander = await activeRequester();
    const cookie = sessionCookieOf(await logIn(requester.email));

    const res = await patch(cookie, {
      name: 'Sara Al-Qahtani',
      locale: 'en',
      timezone: 'Asia/Dubai',
    });

    const user = {
      id: requester.id,
      name: 'Sara Al-Qahtani',
      email: requester.email,
      locale: 'en',
      timezone: 'Asia/Dubai',
    };
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toEqual(user);
    assertMatchesContract('updateMe', res);
    const again = await getMe(cookie);
    expect(again.json().user).toEqual(user);
    assertMatchesContract('getMe', again);
    const signedInAgain = await logIn(requester.email);
    expect(signedInAgain.json().user).toEqual(user);
    assertMatchesContract('login', signedInAgain);
    expect((await rowOf(bystander.id)).time_zone).toBe('Asia/Riyadh');
  });

  it('keeps the saved zone when it is left out', async () => {
    const requester = await activeRequester();
    const cookie = sessionCookieOf(await logIn(requester.email));
    const saved = await patch(cookie, { name: 'Sara', locale: 'en', timezone: 'Asia/Dubai' });
    expect(saved.statusCode).toBe(200);

    const res = await patch(cookie, { name: 'Sara Two', locale: 'ar' });

    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({
      name: 'Sara Two',
      locale: 'ar',
      timezone: 'Asia/Dubai',
    });
  });

  // The `invalid_value` rows prove `isTimeZone` (src/core/calendar/time-zone.ts) in `updateMe`.
  it.each([
    ['an unknown name', 'Mars/Olympus', 'invalid_value'],
    ['an empty string', '', 'invalid_value'],
    ['a bare offset', '+03:00', 'invalid_value'],
    ['an offset with a Unicode minus', '\u221203:00', 'invalid_value'],
    ['65 characters', 'a'.repeat(65), 'too_long'],
    ['a control character', 'Asia/Dubai\u0000', 'invalid_format'],
    ['null', null, 'invalid_type'],
  ])('refuses %s as the zone and changes nothing', async (_, timezone, code) => {
    const requester = await activeRequester();
    const cookie = sessionCookieOf(await logIn(requester.email));
    const saved = await patch(cookie, { name: 'Before', locale: 'ar', timezone: 'Asia/Dubai' });
    expect(saved.statusCode).toBe(200);

    const res = await patch(cookie, { name: 'After', locale: 'en', timezone });

    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('validation_failed');
    expect(res.json().errors).toEqual([{ field: 'timezone', code }]);
    assertMatchesContract('updateMe', res);
    expect(await rowOf(requester.id)).toEqual({
      name: 'Before',
      locale: 'ar',
      time_zone: 'Asia/Dubai',
    });
  });

  it('answers the GC with their Me', async () => {
    const cookie = sessionCookieOf(await logIn(tenant.gc.email));

    const res = await patch(cookie, { name: 'GC Renamed', locale: 'ar' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      user: { id: tenant.gc.id, name: 'GC Renamed' },
      roles: ['gc'],
    });
    assertMatchesContract('updateMe', res);
  });

  it('answers 422 for an empty name', async () => {
    const cookie = sessionCookieOf(await logIn(tenant.gc.email));

    const res = await patch(cookie, { name: '', locale: 'en' });

    expect(res.statusCode).toBe(422);
    assertMatchesContract('updateMe', res);
  });

  it('answers 401 with no session', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/me',
      payload: { name: 'X', locale: 'en' },
      headers: { origin: t.deps.config.APP_BASE_URL },
    });

    expect(res.statusCode).toBe(401);
    assertMatchesContract('updateMe', res);
  });
});

describe('POST /auth/logout', () => {
  it('answers 204, clears the cookie, and the old cookie then gets 401', async () => {
    const cookie = sessionCookieOf(await logIn(tenant.gc.email));

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { origin: t.deps.config.APP_BASE_URL, cookie },
    });

    expect(res.statusCode).toBe(204);
    assertMatchesContract('logout', res);
    expect(res.cookies).toEqual([
      // A clear carries the path of the set, or the browser keeps the cookie.
      expect.objectContaining({
        name: 'watheeq_session',
        value: '',
        path: '/api',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        maxAge: 0,
      }),
    ]);
    // Sent by hand, as someone holding a copy would: the server ended it, not the browser.
    expect((await getMe(cookie)).statusCode).toBe(401);
  });

  it('answers 401 unauthenticated with no session', async () => {
    const res = await post('/auth/logout', {});

    expect(res.statusCode).toBe(401);
    assertMatchesContract('logout', res);
  });
});
