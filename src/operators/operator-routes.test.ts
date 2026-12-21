import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import {
  addActiveOperator,
  addOperatorWithLink,
  authenticatorCode,
  clearOperators,
  secretOfUri,
} from '../../test/support/operators.ts';
import { makeTenant, TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';
import { loadContract } from '../platform/contract/contract.ts';
import { createFirstOwner } from './commands/create-owner.ts';
import { recordOperatorEvent } from './commands/record-operator-event.ts';
import { OPERATOR_ACCOUNT_FAILURE_LIMIT } from './commands/reserve-operator-attempt.ts';

const t = useTestDeps();
const contract = loadContract('operator');
const NEW_PASSWORD = 'a-brand-new-passphrase';
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.ready();
});
beforeEach(() => clearOperators(t.deps.db));
afterAll(() => app.close());

// The operator host, with the operator web app's origin on every state-changing call.
const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url,
    payload,
    headers: { host: 'ops.localhost', origin: t.deps.config.OPERATOR_APP_BASE_URL, ...headers },
  });
const reply = (res: { body: string }) => JSON.parse(res.body) as Record<string, unknown>;
const counts = async () => ({
  sessions: (await t.deps.db.selectFrom('operator_sessions').selectAll().execute()).length,
  events: (await t.deps.db.selectFrom('operator_events').selectAll().execute()).length,
  audit: (await t.deps.db.selectFrom('audit_events').selectAll().execute()).length,
});

describe('POST /auth/enrol/start', () => {
  it('answers 200 with the purpose, the email, and the URI', async () => {
    const { token, email } = await addOperatorWithLink(t.deps.db, {
      purpose: 'enrol',
      at: DEMO_INSTANT,
    });

    const res = await post('/auth/enrol/start', { token });

    expect(res.statusCode).toBe(200);
    assertMatchesContract('startOperatorEnrolment', res, contract);
    expect(reply(res)).toMatchObject({ purpose: 'enrol', email });
  });

  it('answers 400 token_invalid for an unknown token, and 422 for a body that is not a token', async () => {
    const unknown = await post('/auth/enrol/start', { token: 'nope' });
    expect(unknown.statusCode).toBe(400);
    expect(reply(unknown).code).toBe('token_invalid');
    assertMatchesContract('startOperatorEnrolment', unknown, contract);

    const bad = await post('/auth/enrol/start', {});
    expect(bad.statusCode).toBe(422);
    assertMatchesContract('startOperatorEnrolment', bad, contract);
  });

  it('is 404 on the tenant host, and 403 from the wrong origin', async () => {
    const { token } = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });

    expect((await post('/auth/enrol/start', { token }, { host: 'localhost' })).statusCode).toBe(
      404,
    );
    const wrongOrigin = await post('/auth/enrol/start', { token }, { origin: 'http://evil.test' });
    expect(wrongOrigin.statusCode).toBe(403);
    expect(reply(wrongOrigin).code).toBe('origin_not_allowed');
  });
});

describe('POST /auth/enrol/finish', () => {
  async function started(purpose: 'enrol' | 'relink') {
    const link = await addOperatorWithLink(t.deps.db, { purpose, at: DEMO_INSTANT });
    const res = await post('/auth/enrol/start', { token: link.token });
    return { ...link, secret: secretOfUri(String(reply(res).otpauthUri)) };
  }

  it('answers 200 with the operator and a host-only, strict session cookie', async () => {
    const { token, secret, operatorId, email } = await started('enrol');

    const res = await post('/auth/enrol/finish', {
      token,
      password: NEW_PASSWORD,
      code: authenticatorCode(secret, DEMO_INSTANT),
    });

    expect(res.statusCode).toBe(200);
    assertMatchesContract('finishOperatorEnrolment', res, contract);
    expect(reply(res)).toEqual({ id: operatorId, email, name: 'Reem', role: 'support' });
    const cookie = res.cookies.find((c) => c.name === 'watheeq_ops_session');
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict', path: '/' });
    expect(cookie?.domain).toBeUndefined();
    expect(cookie?.value).not.toBe('');
    expect((await counts()).sessions).toBe(1);
  });

  it('answers 200 for a relink with the existing password', async () => {
    const { token, secret } = await started('relink');
    const res = await post('/auth/enrol/finish', {
      token,
      password: TEST_PASSWORD,
      code: authenticatorCode(secret, DEMO_INSTANT),
    });
    expect(res.statusCode).toBe(200);
    assertMatchesContract('finishOperatorEnrolment', res, contract);
  });

  it('answers 401 for a wrong code and writes nothing', async () => {
    const { token, secret } = await started('enrol');
    const right = authenticatorCode(secret, DEMO_INSTANT);
    const before = await counts();

    const res = await post('/auth/enrol/finish', {
      token,
      password: NEW_PASSWORD,
      code: right === '000000' ? '000001' : '000000',
    });

    expect(res.statusCode).toBe(401);
    expect(reply(res).code).toBe('invalid_credentials');
    assertMatchesContract('finishOperatorEnrolment', res, contract);
    expect(await counts()).toEqual(before);
  });

  it('answers 400 token_invalid for an unknown token and writes nothing', async () => {
    const before = await counts();
    const res = await post('/auth/enrol/finish', {
      token: 'nope',
      password: NEW_PASSWORD,
      code: '123456',
    });
    expect(res.statusCode).toBe(400);
    expect(reply(res).code).toBe('token_invalid');
    assertMatchesContract('finishOperatorEnrolment', res, contract);
    expect(await counts()).toEqual(before);
  });

  it('answers 422 for a code that is not six digits, and for a common new password', async () => {
    const { token, secret } = await started('enrol');
    const before = await counts();

    const badCode = await post('/auth/enrol/finish', {
      token,
      password: NEW_PASSWORD,
      code: 'abc',
    });
    expect(badCode.statusCode).toBe(422);
    assertMatchesContract('finishOperatorEnrolment', badCode, contract);

    const common = await post('/auth/enrol/finish', {
      token,
      password: 'Qwerty123456',
      code: authenticatorCode(secret, DEMO_INSTANT),
    });
    expect(common.statusCode).toBe(422);
    expect(reply(common).errors).toEqual([{ field: 'password', code: 'password_too_common' }]);
    assertMatchesContract('finishOperatorEnrolment', common, contract);
    expect(await counts()).toEqual(before);
  });

  it('answers 429 with Retry-After after five wrong codes', async () => {
    const { token, secret } = await started('enrol');
    const right = authenticatorCode(secret, DEMO_INSTANT);
    const wrong = right === '000000' ? '000001' : '000000';
    for (let i = 0; i < OPERATOR_ACCOUNT_FAILURE_LIMIT; i++) {
      await post('/auth/enrol/finish', { token, password: NEW_PASSWORD, code: wrong });
    }
    const before = await counts();

    const res = await post('/auth/enrol/finish', { token, password: NEW_PASSWORD, code: right });

    expect(res.statusCode).toBe(429);
    expect(reply(res).code).toBe('too_many_attempts');
    expect(res.headers['retry-after']).toBe('900');
    assertMatchesContract('finishOperatorEnrolment', res, contract);
    expect(await counts()).toEqual(before);
  });
});

describe('POST /auth/login', () => {
  const login = (email: string, password: string, code: string) =>
    post('/auth/login', { email, password, code });

  it('answers 200 with the operator and a host-only, strict session cookie', async () => {
    const { operatorId, email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });

    const res = await login(email, TEST_PASSWORD, authenticatorCode(secret, DEMO_INSTANT));

    expect(res.statusCode).toBe(200);
    assertMatchesContract('operatorLogin', res, contract);
    expect(reply(res)).toEqual({ id: operatorId, email, name: 'Reem', role: 'support' });
    const cookie = res.cookies.find((c) => c.name === 'watheeq_ops_session');
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict', path: '/' });
    expect(cookie?.domain).toBeUndefined();
    expect((await counts()).sessions).toBe(1);
  });

  it('answers 401 invalid_credentials for a wrong code, a reused code, and a wrong password, writing no session or event', async () => {
    const { email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const right = authenticatorCode(secret, DEMO_INSTANT);
    expect((await login(email, TEST_PASSWORD, right)).statusCode).toBe(200);
    const before = await counts();
    const wrong = right === '000000' ? '000001' : '000000';

    for (const attempt of [
      login(email, TEST_PASSWORD, wrong),
      login(email, TEST_PASSWORD, right),
      login(email, 'not-the-password-at-all', authenticatorCode(secret, DEMO_INSTANT, 1)),
    ]) {
      const res = await attempt;
      expect(res.statusCode).toBe(401);
      expect(reply(res).code).toBe('invalid_credentials');
      assertMatchesContract('operatorLogin', res, contract);
      expect(res.cookies).toEqual([]);
    }
    expect(await counts()).toEqual(before);
  });

  it('answers 422 for a body with no code field', async () => {
    const res = await post('/auth/login', { email: 'a@watheeq.sa', password: TEST_PASSWORD });
    expect(res.statusCode).toBe(422);
    assertMatchesContract('operatorLogin', res, contract);
  });

  it('answers 429 with Retry-After on the sixth failure for one email', async () => {
    const { email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    for (let i = 0; i < OPERATOR_ACCOUNT_FAILURE_LIMIT; i++) {
      await login(email, 'not-the-password-at-all', '000000');
    }
    const before = await counts();

    const res = await login(email, TEST_PASSWORD, authenticatorCode(secret, DEMO_INSTANT));

    expect(res.statusCode).toBe(429);
    expect(reply(res).code).toBe('too_many_attempts');
    expect(res.headers['retry-after']).toBe('900');
    assertMatchesContract('operatorLogin', res, contract);
    expect(await counts()).toEqual(before);
  });

  it('refuses a tenant user here, and an operator at the tenant API (FR-O0.1)', async () => {
    const tenant = await makeTenant(t.deps);
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
    const before = await counts();

    const tenantAtOperator = await login(tenant.gc.email, TEST_PASSWORD, '123456');
    const operatorAtTenant = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: operator.email, password: TEST_PASSWORD },
      headers: { host: 'localhost', origin: t.deps.config.APP_BASE_URL },
    });

    expect(tenantAtOperator.statusCode).toBe(401);
    expect(reply(tenantAtOperator).code).toBe('invalid_credentials');
    expect(operatorAtTenant.statusCode).toBe(401);
    expect(reply(operatorAtTenant).code).toBe('invalid_credentials');
    expect(await counts()).toEqual(before);
  });
});

describe('GET /me and POST /auth/logout', () => {
  async function signedIn() {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'owner' });
    const res = await post('/auth/login', {
      email: operator.email,
      password: TEST_PASSWORD,
      code: authenticatorCode(operator.secret, DEMO_INSTANT),
    });
    const cookie = res.cookies.find((c) => c.name === 'watheeq_ops_session')?.value ?? '';
    return { ...operator, cookies: { watheeq_ops_session: cookie } };
  }
  const get = (cookies: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url: '/me', headers: { host: 'ops.localhost' }, cookies });

  it('answers /me with the signed-in operator', async () => {
    const { operatorId, email, cookies } = await signedIn();

    const res = await get(cookies);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('getOperatorMe', res, contract);
    expect(reply(res)).toEqual({ id: operatorId, email, name: 'Reem', role: 'owner' });
  });

  it('answers /me 401 with no cookie, an unknown cookie, and a tenant cookie', async () => {
    await signedIn();
    for (const cookies of [undefined, { watheeq_ops_session: 'nope' }, { watheeq_session: 'x' }]) {
      const res = await get(cookies);
      expect(res.statusCode).toBe(401);
      expect(reply(res).code).toBe('unauthenticated');
      assertMatchesContract('getOperatorMe', res, contract);
    }
  });

  it('is 401 for a deactivated operator whose session row is still there', async () => {
    const { operatorId, cookies } = await signedIn();
    await t.deps.db
      .updateTable('operators')
      .set({ status: 'deactivated', deactivated_at: DEMO_INSTANT })
      .where('id', '=', operatorId)
      .execute();
    expect((await get(cookies)).statusCode).toBe(401);
  });

  it('does not take the operator cookie on the tenant host', async () => {
    const { cookies } = await signedIn();
    const res = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { host: 'localhost' },
      cookies,
    });
    expect(res.statusCode).toBe(401);
    expect(reply(res).code).toBe('unauthenticated');
  });

  it('logs out: 204, the cookie cleared, the session row gone, the next call 401', async () => {
    const { cookies } = await signedIn();

    const res = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { host: 'ops.localhost', origin: t.deps.config.OPERATOR_APP_BASE_URL },
      cookies,
    });

    expect(res.statusCode).toBe(204);
    assertMatchesContract('operatorLogout', res, contract);
    expect(res.cookies.find((c) => c.name === 'watheeq_ops_session')?.value).toBe('');
    expect((await counts()).sessions).toBe(0);
    expect((await get(cookies)).statusCode).toBe(401);
    const actions = await t.deps.db
      .selectFrom('operator_events')
      .select('action')
      .orderBy('at')
      .orderBy('id')
      .execute();
    expect(actions.map((e) => e.action)).toEqual(['operator.signed_in', 'operator.signed_out']);

    // A second logout with the same cookie is refused by the session hook and records nothing.
    const again = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { host: 'ops.localhost', origin: t.deps.config.OPERATOR_APP_BASE_URL },
      cookies,
    });
    expect(again.statusCode).toBe(401);
    expect((await counts()).events).toBe(2);
  });

  it('answers logout 401 with no session', async () => {
    const res = await post('/auth/logout', {});
    expect(res.statusCode).toBe(401);
    assertMatchesContract('operatorLogout', res, contract);
  });
});

describe('GET /operator-events', () => {
  const TENANT_A = '11111111-1111-4111-8111-111111111111';
  const TENANT_B = '22222222-2222-4222-8222-222222222222';
  const minute = (n: number) => new Date(DEMO_INSTANT.getTime() + n * 60_000);

  async function signedIn(role: 'owner' | 'support' | 'billing') {
    const operator = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role });
    const res = await post('/auth/login', {
      email: operator.email,
      password: TEST_PASSWORD,
      code: authenticatorCode(operator.secret, DEMO_INSTANT),
    });
    const cookie = res.cookies.find((c) => c.name === 'watheeq_ops_session')?.value ?? '';
    return { ...operator, cookies: { watheeq_ops_session: cookie } };
  }
  const list = (query: string, cookies: Record<string, string> = {}) =>
    app.inject({
      method: 'GET',
      url: `/operator-events${query}`,
      headers: { host: 'ops.localhost' },
      cookies,
    });
  const record = (
    operatorId: string | null,
    action: string,
    at: Date,
    tenantId: string | null = null,
  ) =>
    t.deps.db.transaction().execute((tx) =>
      recordOperatorEvent(
        { db: tx, now: () => at },
        {
          operatorId,
          action,
          tenantId,
          targetType: tenantId ? 'tenant' : 'operator',
          targetId: tenantId ?? operatorId ?? TENANT_A,
        },
      ),
    );
  const items = (res: { body: string }) =>
    (reply(res).items as { action: string; operator: { id: string } | null }[]).map(
      (e) => e.action,
    );

  it('lists what the script, enrolment, relink, sign-in, and sign-out wrote, newest first, for an Owner', async () => {
    const created = await createFirstOwner(t.deps, { email: 'first@watheeq.sa', name: 'First' });
    expect(created).toMatchObject({ created: true });
    const { token } = await addOperatorWithLink(t.deps.db, { purpose: 'enrol', at: DEMO_INSTANT });
    const started = await post('/auth/enrol/start', { token });
    const done = await post('/auth/enrol/finish', {
      token,
      password: NEW_PASSWORD,
      code: authenticatorCode(secretOfUri(String(reply(started).otpauthUri)), DEMO_INSTANT),
    });
    expect(done.statusCode).toBe(200);
    const relink = await addOperatorWithLink(t.deps.db, { purpose: 'relink', at: DEMO_INSTANT });
    const relinkStarted = await post('/auth/enrol/start', { token: relink.token });
    const relinked = await post('/auth/enrol/finish', {
      token: relink.token,
      password: TEST_PASSWORD,
      code: authenticatorCode(secretOfUri(String(reply(relinkStarted).otpauthUri)), DEMO_INSTANT),
    });
    expect(relinked.statusCode).toBe(200);
    const owner = await signedIn('owner');
    const again = await signedIn('owner');
    const loggedOut = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { host: 'ops.localhost', origin: t.deps.config.OPERATOR_APP_BASE_URL },
      cookies: again.cookies,
    });
    expect(loggedOut.statusCode).toBe(204);

    const res = await list('', owner.cookies);

    expect(res.statusCode).toBe(200);
    assertMatchesContract('listOperatorEvents', res, contract);
    expect(items(res).toSorted()).toEqual(
      [
        'operator.created',
        'operator.enrolled',
        'operator.relinked',
        'operator.signed_in',
        'operator.signed_in',
        'operator.signed_out',
      ].toSorted(),
    );
    const listed = reply(res).items as { action: string; operator: unknown }[];
    expect(listed[0]).toMatchObject({
      action: 'operator.signed_out',
      operator: { id: again.operatorId, name: 'Reem' },
    });
    expect(listed.find((e) => e.action === 'operator.created')?.operator).toBeNull();
    expect(owner.operatorId).not.toBe(again.operatorId);
  });

  it('pages events recorded at one instant once each, newest id first', async () => {
    const owner = await signedIn('owner');
    for (const action of ['b.one', 'b.two', 'b.three']) {
      await record(owner.operatorId, action, minute(90));
    }
    const ids = (
      await t.deps.db
        .selectFrom('operator_events')
        .select('id')
        .where('at', '=', minute(90))
        .orderBy('id', 'desc')
        .execute()
    ).map((e) => e.id);
    expect(ids).toHaveLength(3);

    const first = await list('?limit=2', owner.cookies);
    const second = await list(`?limit=2&cursor=${String(reply(first).nextCursor)}`, owner.cookies);

    const idsOf = (res: { body: string }) =>
      (reply(res).items as { id: string }[]).map((e) => e.id);
    expect(idsOf(first)).toEqual(ids.slice(0, 2));
    expect(idsOf(second)[0]).toBe(ids[2]);
  });

  it('orders newest first and pages by a cursor without a repeat or a gap', async () => {
    const owner = await signedIn('owner');
    for (const [n, action] of ['a.one', 'a.two', 'a.three', 'a.four', 'a.five'].entries()) {
      await record(owner.operatorId, action, minute(60 + n));
    }

    const first = await list('?limit=2', owner.cookies);
    expect(first.statusCode).toBe(200);
    assertMatchesContract('listOperatorEvents', first, contract);
    expect(items(first)).toEqual(['a.five', 'a.four']);
    const second = await list(`?limit=2&cursor=${String(reply(first).nextCursor)}`, owner.cookies);
    expect(items(second)).toEqual(['a.three', 'a.two']);
    const third = await list(`?limit=2&cursor=${String(reply(second).nextCursor)}`, owner.cookies);
    expect(items(third)).toEqual(['a.one', 'operator.signed_in']);
    expect(reply(third).nextCursor).toBeNull();
  });

  it('filters by operator and by tenant', async () => {
    const owner = await signedIn('owner');
    const other = await addActiveOperator(t.deps, { at: DEMO_INSTANT, role: 'support' });
    await record(owner.operatorId, 'tenant.created', minute(10), TENANT_A);
    await record(other.operatorId, 'tenant.renamed', minute(11), TENANT_A);
    await record(other.operatorId, 'tenant.created', minute(12), TENANT_B);

    const byOperator = await list(`?operatorId=${other.operatorId}`, owner.cookies);
    expect(items(byOperator)).toEqual(['tenant.created', 'tenant.renamed']);
    const byTenant = await list(`?tenantId=${TENANT_A}`, owner.cookies);
    expect(items(byTenant)).toEqual(['tenant.renamed', 'tenant.created']);
    const both = await list(`?tenantId=${TENANT_A}&operatorId=${owner.operatorId}`, owner.cookies);
    expect(items(both)).toEqual(['tenant.created']);
    assertMatchesContract('listOperatorEvents', both, contract);
  });

  it('answers 403 to Support and Billing and writes nothing', async () => {
    for (const role of ['support', 'billing'] as const) {
      const { cookies } = await signedIn(role);
      const before = await counts();
      const res = await list('', cookies);
      expect(res.statusCode).toBe(403);
      expect(reply(res).code).toBe('forbidden');
      assertMatchesContract('listOperatorEvents', res, contract);
      expect(await counts()).toEqual(before);
    }
  });

  it('answers 401 with no session, and 422 for a bad cursor or a stray key', async () => {
    const unauthenticated = await list('');
    expect(unauthenticated.statusCode).toBe(401);
    assertMatchesContract('listOperatorEvents', unauthenticated, contract);

    const { cookies } = await signedIn('owner');
    const badCursor = await list('?cursor=nope', cookies);
    expect(badCursor.statusCode).toBe(422);
    assertMatchesContract('listOperatorEvents', badCursor, contract);
    expect((await list('?colour=red', cookies)).statusCode).toBe(422);
    expect((await list('?tenantId=not-a-uuid', cookies)).statusCode).toBe(422);
  });
});
