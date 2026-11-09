import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMatchesContract } from '../../test/support/contract-response.ts';
import { useTestDeps } from '../../test/support/deps.ts';
import { makeTenant } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let domain: string;

beforeAll(async () => {
  app = buildApp(t.deps);
  ({ domain } = await makeTenant(t.deps, { domain: `routes-${randomUUID()}.sa` }));
});
afterAll(() => app.close());

// Every state-changing call carries the frontend's Origin, as a browser on that page would.
const post = (url: string, payload: object) =>
  app.inject({ method: 'POST', url, payload, headers: { origin: t.deps.config.APP_BASE_URL } });
const signupBody = (email: string, password = 'correct-horse-battery') => ({
  email,
  name: 'Sara',
  password,
  locale: 'ar',
});

describe('POST /auth/signup', () => {
  it('answers 202 with no body for a new address', async () => {
    const res = await post('/auth/signup', signupBody(`new-${randomUUID()}@${domain}`));

    expect(res.statusCode).toBe(202);
    assertMatchesContract('signup', res);
  });

  it('answers the same 202 for an address that already has an account', async () => {
    const email = `twice-${randomUUID()}@${domain}`;
    await post('/auth/signup', signupBody(email));

    const res = await post('/auth/signup', signupBody(email));

    expect(res.statusCode).toBe(202);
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

  it('answers 422 password_too_common on password', async () => {
    const res = await post(
      '/auth/signup',
      signupBody(`p-${randomUUID()}@${domain}`, 'qwerty123456'),
    );

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'password', code: 'password_too_common' }]);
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

    const res = await post('/auth/verify-email', { token });

    expect(res.statusCode).toBe(204);
    assertMatchesContract('verifyEmail', res);
  });

  it('answers 400 token_invalid for an unknown token', async () => {
    const res = await post('/auth/verify-email', { token: 'never-issued' });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('token_invalid');
    assertMatchesContract('verifyEmail', res);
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
