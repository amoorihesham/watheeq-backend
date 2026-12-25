import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { createSweep } from '../src/sweep/sweep.ts';
import { useTestDeps } from './support/deps.ts';
import { mailTo } from './support/mailpit.ts';
import { makeTenant } from './support/tenant.ts';

/**
 * FR-2.1 and FR-2.3 as a new requester lives them: sign up over HTTP, let the sweep send the
 * email, read it from Mailpit, and follow the link it holds, twice.
 */
const t = useTestDeps();
let app: ReturnType<typeof buildApp>;
let domain: string;
const silent = { info: () => {}, warn: () => {}, error: () => {} };

beforeAll(async () => {
  app = buildApp(t.deps);
  ({ domain } = await makeTenant(t.deps, { domain: `e2e-${randomUUID()}.sa` }));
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

const logIn = (email: string, password: string) => post('/auth/login', { email, password });
const tokenIn = (text = '') =>
  new URL(text.match(/https?:\/\/\S+/)?.[0] ?? '').searchParams.get('token');

describe('pre-account hijacking (T25)', () => {
  it("gives the account to whoever proves the inbox: B verifies with B's password, A has nothing to log in with", async () => {
    const email = `victim-${randomUUID()}@${domain}`;
    const passwordA = 'attacker-chosen-phrase';
    const passwordB = 'owner-chosen-passphrase';

    // A signs up first with the owner's address; there is no password to leave on it.
    expect((await post('/auth/signup', { email, name: 'Attacker', locale: 'en' })).statusCode).toBe(
      202,
    );
    await createSweep(t.deps, { log: silent }).tick();
    const tokenA = tokenIn((await mailTo(email))[0]?.text);

    // B, the real owner, signs up on the same address; the email goes to B's inbox.
    const signupB = await post('/auth/signup', { email, name: 'Owner', locale: 'en' });
    expect(signupB.statusCode).toBe(202);
    await createSweep(t.deps, { log: silent }).tick();
    const tokenB = (await mailTo(email)).map((m) => tokenIn(m.text)).find((x) => x !== tokenA);

    const killed = await post('/auth/verify-email', { token: tokenA, password: passwordA });
    expect(killed.statusCode).toBe(400);
    const verified = await post('/auth/verify-email', { token: tokenB, password: passwordB });
    expect(verified.statusCode).toBe(204);

    expect((await logIn(email, passwordB)).statusCode).toBe(200);
    expect((await logIn(email, passwordA)).statusCode).toBe(401);
  });
});

describe('sign-up and email verification, end to end', () => {
  it('emails a link that verifies the account once and is refused the second time', async () => {
    const email = `sara-${randomUUID()}@${domain}`;

    const signup = await post('/auth/signup', {
      email,
      name: 'Sara Al-Qahtani',
      locale: 'en',
    });
    expect(signup.statusCode).toBe(202);

    await createSweep(t.deps, { log: silent }).tick();

    const [message, ...others] = await mailTo(email);
    expect(others).toEqual([]);
    expect(message?.subject).toBe('Verify your email address - Watheeq');
    const link = new URL(message?.text.match(/https?:\/\/\S+/)?.[0] ?? '');
    expect(`${link.origin}${link.pathname}`).toBe(`${t.deps.config.APP_BASE_URL}/verify-email`);
    const token = link.searchParams.get('token');

    const first = await post('/auth/verify-email', { token, password: 'correct-horse-battery' });
    expect(first.statusCode).toBe(204);

    const second = await post('/auth/verify-email', { token, password: 'correct-horse-battery' });
    expect(second.statusCode).toBe(400);
    expect(second.json().code).toBe('token_invalid');
  });

  it('after a resend, the first emailed link is refused and the second one works', async () => {
    const email = `omar-${randomUUID()}@${domain}`;
    const linkIn = (text = '') =>
      new URL(text.match(/https?:\/\/\S+/)?.[0] ?? '').searchParams.get('token');

    await post('/auth/signup', {
      email,
      name: 'Omar Haddad',
      locale: 'en',
    });
    await createSweep(t.deps, { log: silent }).tick();
    const [first] = await mailTo(email);

    const resend = await post('/auth/resend-verification', { email });
    expect(resend.statusCode).toBe(202);
    await createSweep(t.deps, { log: silent }).tick();
    const second = (await mailTo(email)).find((message) => message.text !== first?.text);

    const oldLink = await post('/auth/verify-email', {
      token: linkIn(first?.text),
      password: 'correct-horse-battery',
    });
    expect(oldLink.statusCode).toBe(400);
    expect(oldLink.json().code).toBe('token_invalid');

    const newLink = await post('/auth/verify-email', {
      token: linkIn(second?.text),
      password: 'correct-horse-battery',
    });
    expect(newLink.statusCode).toBe(204);
  });

  it('refuses a gmail.com address with domain_not_registered and emails nobody', async () => {
    const email = `sara-${randomUUID()}@gmail.com`;

    const res = await post('/auth/signup', {
      email,
      name: 'Sara',
      locale: 'ar',
    });
    await createSweep(t.deps, { log: silent }).tick();

    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([{ field: 'email', code: 'domain_not_registered' }]);
    expect(await mailTo(email)).toEqual([]);
  });
});
