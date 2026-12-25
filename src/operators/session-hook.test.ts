import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_INSTANT, useTestDeps } from '../../test/support/deps.ts';
import {
  addActiveOperator,
  authenticatorCode,
  clearOperators,
} from '../../test/support/operators.ts';
import { TEST_PASSWORD } from '../../test/support/tenant.ts';
import { buildApp } from '../app.ts';

let current = DEMO_INSTANT;
const t = useTestDeps({ now: () => current });
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp(t.deps);
  await app.ready();
});
beforeEach(async () => {
  current = DEMO_INSTANT;
  await clearOperators(t.ownerUrl);
});
afterAll(() => app.close());

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

async function signIn() {
  const { email, secret } = await addActiveOperator(t.deps, { at: DEMO_INSTANT });
  const res = await app.inject({
    method: 'POST',
    url: '/op/auth/login',
    payload: { email, password: TEST_PASSWORD, code: authenticatorCode(secret, DEMO_INSTANT) },
    headers: { host: 'ops.localhost', origin: t.deps.config.OPERATOR_APP_BASE_URL },
  });
  return { watheeq_ops_session: res.cookies[0]?.value ?? '' };
}
const me = (cookies: Record<string, string>) =>
  app.inject({ method: 'GET', url: '/op/me', headers: { host: 'ops.localhost' }, cookies });
const at = (ms: number) => {
  current = new Date(DEMO_INSTANT.getTime() + ms);
};

describe('the operator session hook', () => {
  it('is 401 after 15 minutes idle, and use inside the limit restarts it', async () => {
    const cookies = await signIn();

    at(14 * MINUTE);
    expect((await me(cookies)).statusCode).toBe(200);
    at(14 * MINUTE + 14 * MINUTE);
    expect((await me(cookies)).statusCode).toBe(200);
    at(28 * MINUTE + 15 * MINUTE);
    expect((await me(cookies)).statusCode).toBe(401);
  });

  it('is 401 at 8 hours in total even when the session was used a minute ago', async () => {
    const cookies = await signIn();
    for (let minute = 14; minute < 8 * 60; minute += 14) {
      at(minute * MINUTE);
      expect((await me(cookies)).statusCode).toBe(200);
    }
    at(8 * HOUR - MINUTE);
    expect((await me(cookies)).statusCode).toBe(200);

    at(8 * HOUR);
    expect((await me(cookies)).statusCode).toBe(401);
  });

  it('touches last_seen_at on each use', async () => {
    const cookies = await signIn();
    at(5 * MINUTE);
    await me(cookies);
    const row = await t.deps.db
      .selectFrom('operator_sessions')
      .select('last_seen_at')
      .executeTakeFirstOrThrow();
    expect(row.last_seen_at).toEqual(current);
  });

  it('never moves last_seen_at back when a slower request carries an earlier clock reading', async () => {
    const cookies = await signIn();
    at(5 * MINUTE);
    await me(cookies);
    const later = current;
    at(2 * MINUTE);
    await me(cookies);
    const row = await t.deps.db
      .selectFrom('operator_sessions')
      .select('last_seen_at')
      .executeTakeFirstOrThrow();
    expect(row.last_seen_at).toEqual(later);
  });
});
