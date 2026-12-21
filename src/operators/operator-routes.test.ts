import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import {
  addOperatorWithLink,
  authenticatorCode,
  clearOperators,
  secretOfUri,
} from '../../test/support/operators.ts';
import { TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';
import { loadContract } from '../platform/contract/contract.ts';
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
