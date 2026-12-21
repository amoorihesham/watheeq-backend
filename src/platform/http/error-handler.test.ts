import { afterEach, describe, expect, it } from 'vitest';
import { testDeps } from '../../../test/support/deps.ts';
import { Refusal } from '../../core/refusal.ts';
import { constrainRoutesToHost } from './hosts.ts';
import { createHttpApp } from './http-app.ts';

const apps: ReturnType<typeof createHttpApp>[] = [];
function app() {
  const instance = createHttpApp(testDeps());
  constrainRoutesToHost(instance, testDeps().config.API_HOST);
  apps.push(instance);
  return instance;
}
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function answerTo(refusal: Refusal) {
  const a = app();
  a.post('/refuse', () => {
    throw refusal;
  });
  return a.inject({ method: 'POST', url: '/refuse' });
}

describe('refusals', () => {
  it.each([
    [new Refusal('bad_request', 'token_invalid'), 400, 'Bad Request'],
    [new Refusal('unauthenticated', 'invalid_credentials'), 401, 'Unauthorized'],
    [new Refusal('forbidden', 'origin_not_allowed'), 403, 'Forbidden'],
    [new Refusal('not_found', 'not_found'), 404, 'Not Found'],
    [new Refusal('conflict', 'invalid_transition'), 409, 'Conflict'],
    [new Refusal('too_large', 'file_too_large'), 413, 'Payload Too Large'],
    [new Refusal('invalid', 'validation_failed'), 422, 'Unprocessable Entity'],
  ])('answers a %s refusal with status %i and its own code', async (refusal, status, title) => {
    const res = await answerTo(refusal);

    expect(res.statusCode).toBe(status);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.json()).toEqual({
      type: 'about:blank',
      title,
      status,
      detail: null,
      code: refusal.code,
      errors: [],
    });
  });

  it('answers an invalid refusal with its field errors', async () => {
    const res = await answerTo(
      new Refusal('invalid', 'validation_failed', {
        errors: [{ field: 'email', code: 'domain_not_registered' }],
      }),
    );

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      code: 'validation_failed',
      errors: [{ field: 'email', code: 'domain_not_registered' }],
    });
  });

  it('answers a rate_limited refusal with 429 and the wait in Retry-After', async () => {
    const res = await answerTo(
      new Refusal('rate_limited', 'too_many_attempts', { retryAfterSeconds: 840 }),
    );

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('840');
    expect(res.json()).toMatchObject({
      title: 'Too Many Requests',
      code: 'too_many_attempts',
      errors: [],
    });
  });
});

describe('everything that is not a refusal', () => {
  it('answers an unknown route with a 404 not_found problem', async () => {
    const res = await app().inject({ method: 'GET', url: '/no-such-route' });

    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.json()).toEqual({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      detail: null,
      code: 'not_found',
      errors: [],
    });
  });

  it('answers any other thrown error with a 500 internal_error that hides the message', async () => {
    const a = app();
    a.get('/crash', () => {
      throw new Error('secret database detail');
    });

    const res = await a.inject({ method: 'GET', url: '/crash' });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ status: 500, code: 'internal_error', detail: null });
    expect(res.body).not.toContain('secret');
  });

  it('keeps the 400 status of a malformed JSON body', async () => {
    const a = app();
    a.post('/echo', () => ({ ok: true }));

    const res = await a.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ status: 400, code: 'bad_request' });
  });
});
