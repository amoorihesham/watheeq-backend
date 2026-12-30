import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../../test/support/contract-response.ts';
import { testDeps } from '../../../test/support/deps.ts';
import { Refusal } from '../../core/refusal.ts';
import { createHttpApp } from '../http/http-app.ts';
import { loadContract } from './contract.ts';
import { registerOperation } from './register-operation.ts';

// Stand-in routes on the bare HTTP app, so these tests check registerOperation, not a feature.
const apps: ReturnType<typeof createHttpApp>[] = [];
function appWith(operationId: string, seen: unknown[] = []) {
  const app = createHttpApp(testDeps());
  apps.push(app);
  registerOperation(app, operationId, (request, reply) => {
    seen.push({ body: request.body, query: request.query });
    reply.code(202).send();
  });
  return app;
}
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

type FieldError = { field: string; code: string };
/** Ajv reports in schema order; the contract promises a list, not an order. */
function sorted(errors: FieldError[]): FieldError[] {
  return [...errors].sort((a, b) => a.field.localeCompare(b.field) || a.code.localeCompare(b.code));
}

const goodSignup = {
  email: 'sara@acme.sa',
  name: 'Sara',
  locale: 'ar',
};

describe('the operator contract', () => {
  it('validates a stand-in operator route against operator.yaml', async () => {
    const app = createHttpApp(testDeps());
    apps.push(app);
    const operator = loadContract('operator');
    registerOperation(
      app,
      'startOperatorEnrolment',
      (_request, reply) => reply.code(200).send(),
      operator,
    );

    const res = await app.inject({
      method: 'POST',
      url: '/auth/enrol/start',
      payload: { token: 7 },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'validation_failed' });
    assertMatchesContract('startOperatorEnrolment', res, operator);
  });
});

describe('input validation from the contract', () => {
  it('turns a bad SignupInput into validation_failed with one contract code per field', async () => {
    const res = await appWith('signup').inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: 'not-an-email', name: '', locale: 'fr', extra: 1 },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'validation_failed', detail: null });
    expect(sorted(res.json().errors)).toEqual([
      { field: 'email', code: 'invalid_format' },
      { field: 'extra', code: 'unknown_field' },
      { field: 'locale', code: 'invalid_value' },
      { field: 'name', code: 'too_short' },
    ]);
    assertMatchesContract('signup', res);
  });

  it('reports every missing field as required, and a wrong type only as invalid_type', async () => {
    const app = appWith('signup');
    const missing = await app.inject({ method: 'POST', url: '/auth/signup', payload: {} });
    const wrongTypes = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { ...goodSignup, name: 42, locale: 7 },
    });

    expect(sorted(missing.json().errors)).toEqual(
      ['email', 'locale', 'name'].map((field) => ({ field, code: 'required' })),
    );
    expect(sorted(wrongTypes.json().errors)).toEqual([
      { field: 'locale', code: 'invalid_type' },
      { field: 'name', code: 'invalid_type' },
    ]);
  });

  it('only ever sends codes listed in the contract FieldErrorCode', async () => {
    const res = await appWith('signup').inject({
      method: 'POST',
      url: '/auth/signup',
      payload: { email: 5, name: 'x'.repeat(201), locale: null, a: 1 },
    });

    const codes: string[] = res.json().errors.map((e: { code: string }) => e.code);
    expect(codes.length).toBeGreaterThan(0);
    for (const code of codes) expect(loadContract().fieldErrorCodes).toContain(code);
  });

  it('reports the password length rules of verify-email with contract codes', async () => {
    const app = appWith('verifyEmail');
    const short = await app.inject({
      method: 'POST',
      url: '/auth/verify-email',
      payload: { token: 't', password: 'short' },
    });
    const long = await app.inject({
      method: 'POST',
      url: '/auth/verify-email',
      payload: { token: 't', password: 'x'.repeat(129) },
    });
    const missing = await app.inject({
      method: 'POST',
      url: '/auth/verify-email',
      payload: { token: 't' },
    });

    expect(short.json().errors).toEqual([{ field: 'password', code: 'too_short' }]);
    expect(long.json().errors).toEqual([{ field: 'password', code: 'too_long' }]);
    expect(missing.json().errors).toEqual([{ field: 'password', code: 'required' }]);
    assertMatchesContract('verifyEmail', short);
  });

  it('passes a valid body to the handler unchanged', async () => {
    const seen: unknown[] = [];
    const res = await appWith('signup', seen).inject({
      method: 'POST',
      url: '/auth/signup',
      payload: goodSignup,
    });

    expect(res.statusCode).toBe(202);
    expect(seen).toEqual([{ body: goodSignup, query: {} }]);
    assertMatchesContract('signup', res);
  });

  it('reads nested fields through allOf and "null or object" without oneOf noise', async () => {
    const app = appWith('createRequest');
    const base = {
      serviceType: 'legal_opinion',
      priority: 'normal',
      urgentReason: null,
      subject: 'Lease',
      description: 'Review the lease',
      attachmentIds: [],
      onBehalfOf: null,
      acceptNow: null,
    };

    const ok = await app.inject({ method: 'POST', url: '/requests', payload: base });
    const bad = await app.inject({
      method: 'POST',
      url: '/requests',
      payload: { ...base, onBehalfOf: { email: 'nope', extra: true }, attachmentIds: ['x'], z: 1 },
    });

    expect(ok.statusCode).toBe(202);
    expect(sorted(bad.json().errors)).toEqual([
      { field: 'attachmentIds.0', code: 'invalid_format' },
      { field: 'onBehalfOf.channel', code: 'required' },
      { field: 'onBehalfOf.email', code: 'invalid_format' },
      { field: 'onBehalfOf.extra', code: 'unknown_field' },
      { field: 'onBehalfOf.name', code: 'required' },
      { field: 'z', code: 'unknown_field' },
    ]);
  });

  it('reports an error about the body as a whole on the field ""', async () => {
    const res = await appWith('signup').inject({
      method: 'POST',
      url: '/auth/signup',
      payload: [goodSignup],
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: '', code: 'invalid_type' }]);
    assertMatchesContract('signup', res);
  });

  it('converts declared query numbers, applies defaults, and refuses bad or unknown query keys', async () => {
    const seen: { query: unknown }[] = [];
    const app = appWith('listRequests', seen);

    await app.inject({ method: 'GET', url: '/requests?limit=5' });
    await app.inject({ method: 'GET', url: '/requests' });
    const notNumber = await app.inject({ method: 'GET', url: '/requests?limit=abc' });
    const tooLarge = await app.inject({ method: 'GET', url: '/requests?limit=500' });
    const unknown = await app.inject({ method: 'GET', url: '/requests?page=2' });

    expect(seen.map((s) => s.query)).toEqual([{ limit: 5 }, { limit: 25 }]);
    expect(notNumber.json().errors).toEqual([{ field: 'limit', code: 'invalid_type' }]);
    expect(tooLarge.json().errors).toEqual([{ field: 'limit', code: 'too_large' }]);
    expect(unknown.json().errors).toEqual([{ field: 'page', code: 'unknown_field' }]);
  });

  it('takes method and path parameters from the contract', async () => {
    const res = await appWith('getRequest').inject({
      method: 'GET',
      url: '/requests/01933b6e-0000-7000-8000-00000000a001',
    });

    expect(res.statusCode).toBe(202);
  });

  it('answers a malformed path parameter with 404 not_found, as for any unseen resource', async () => {
    const res = await appWith('approveRequest').inject({
      method: 'POST',
      url: '/requests/not-a-uuid/approve',
      payload: { unknown: 1 },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found', errors: [] });
    assertMatchesContract('approveRequest', res);
  });

  it('converts a whole number in a path, and answers any other value with 404 not_found', async () => {
    const seen: unknown[] = [];
    const app = createHttpApp(testDeps());
    apps.push(app);
    registerOperation(app, 'resetCalendarDayYear', (request, reply) => {
      seen.push(request.params);
      reply.code(204).send();
    });
    const id = '01933b6e-0000-7000-8000-00000000a001';
    const reset = (year: string) =>
      app.inject({ method: 'DELETE', url: `/calendar/days/${id}/years/${year}` });

    const ok = await reset('1448');

    expect(ok.statusCode).toBe(204);
    expect(seen).toEqual([{ id, repeatYear: 1448 }]);
    for (const year of ['abc', '1448.5', '1e3', '+1448', '1388', '2201']) {
      const res = await reset(year);
      expect(res.statusCode, year).toBe(404);
      expect(res.json()).toMatchObject({ code: 'not_found', errors: [] });
      assertMatchesContract('resetCalendarDayYear', res);
    }
    expect(seen).toHaveLength(1);
  });

  it('answers a malformed JSON body with 400 bad_request, as the contract declares', async () => {
    const res = await appWith('signup').inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'bad_request', errors: [] });
    assertMatchesContract('signup', res);
  });
});

describe('requests the server cannot read or route', () => {
  function expectProblem(
    operationId: string,
    res: { statusCode: number; headers: Record<string, unknown>; body: string },
    status: number,
    code: string,
  ) {
    expect(res.statusCode).toBe(status);
    expect(JSON.parse(res.body)).toMatchObject({ status, code, errors: [] });
    assertMatchesContract(operationId, res);
  }

  it('answers a JSON body over the size limit with 400 bad_request', async () => {
    const res = await appWith('signup').inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ ...goodSignup, name: 'x'.repeat(2_000_000) }),
    });

    expectProblem('signup', res, 400, 'bad_request');
  });

  it('answers a text body on a JSON operation with 400 bad_request', async () => {
    const res = await appWith('signup').inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { 'content-type': 'text/plain' },
      payload: 'hello',
    });

    expectProblem('signup', res, 400, 'bad_request');
  });

  it('answers a content-length that does not match the body with 400 bad_request', async () => {
    const res = await appWith('signup').inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { 'content-type': 'application/json', 'content-length': '3' },
      payload: JSON.stringify(goodSignup),
    });

    expectProblem('signup', res, 400, 'bad_request');
  });

  it('answers a URL that cannot be decoded with 404 not_found', async () => {
    const res = await appWith('getRequest').inject({ method: 'GET', url: '/requests/%zz' });

    expectProblem('getRequest', res, 404, 'not_found');
  });

  it('answers a path parameter past the length cap with 404 not_found', async () => {
    const res = await appWith('getRequest').inject({
      method: 'GET',
      url: `/requests/${'a'.repeat(101)}`,
    });

    expectProblem('getRequest', res, 404, 'not_found');
  });

  it('answers bytes that are not HTTP with a raw 400 bad_request problem', async () => {
    const app = appWith('signup');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');

    const raw = await new Promise<string>((resolve, reject) => {
      let data = '';
      const socket = connect(address.port, '127.0.0.1', () => socket.write('NOT HTTP\r\n\r\n'));
      socket.on('data', (chunk) => {
        data += String(chunk);
      });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    const [head = '', body = ''] = raw.split('\r\n\r\n');
    const [statusLine = '', ...headerLines] = head.split('\r\n');
    const headers = Object.fromEntries(
      headerLines.map((line) => {
        const at = line.indexOf(':');
        return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()];
      }),
    );

    expectProblem(
      'signup',
      { statusCode: Number(statusLine.split(' ')[1]), headers, body },
      400,
      'bad_request',
    );
  });

  it('keeps a 413 a route throws itself, as the upload size cap will', async () => {
    const app = createHttpApp(testDeps());
    apps.push(app);
    registerOperation(app, 'uploadAttachment', () => {
      throw new Refusal('too_large', 'file_too_large');
    });

    // No multipart parser yet (T17), so the request carries no body.
    const res = await app.inject({ method: 'POST', url: '/attachments' });

    expectProblem('uploadAttachment', res, 413, 'file_too_large');
  });
});
